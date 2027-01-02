//! CLI side of Deifinu.Core.Hosting.InstallationActivityGate. The desktop
//! discovers active clients by trying to open each cli-<GUID>.lease exclusively.

use serde::Deserialize;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::time::{Duration, Instant};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_INVALID_PARAMETER, ERROR_LOCK_VIOLATION, ERROR_NO_MORE_FILES,
        ERROR_SHARING_VIOLATION, FILETIME, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Globalization::{CSTR_EQUAL, CompareStringOrdinal},
    Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            QueryFullProcessImageNameW, WaitForSingleObject,
        },
    },
};

#[cfg(test)]
mod tests;

const COORDINATION_ERROR: &str = "Deifinu could not coordinate access to this installation.";
const UPDATING: &str = "A Deifinu update is in progress. Try again after it completes.";
const UNKNOWN_LAUNCH: &str = "The last Deifinu update's launch status is unknown.";
const MAX_STATE_LENGTH: u64 = 4096;

#[derive(Debug)]
pub(super) struct Lease {
    handle: Option<File>,
    path: PathBuf,
}

impl Drop for Lease {
    fn drop(&mut self) {
        drop(self.handle.take());
        // A racing desktop may already have removed the abandoned lease.
        let _ = fs::remove_file(&self.path);
    }
}

pub(super) fn enter(coordination_root: &Path, installation_root: &Path) -> Result<Lease, String> {
    enter_with(coordination_root, installation_root, |image| {
        // An inaccessible updater might be the elevated process for this install.
        running_image(image).unwrap_or(true)
    })
}

fn enter_with(
    coordination_root: &Path,
    installation_root: &Path,
    updater_active: impl FnOnce(&Path) -> bool,
) -> Result<Lease, String> {
    if !coordination_root.is_absolute() || !installation_root.is_absolute() {
        return Err(COORDINATION_ERROR.into());
    }
    let dir = coordination_root.join("installation-activity");
    let _admission = acquire_admission(&dir).map_err(|_| COORDINATION_ERROR)?;
    let marker = dir.join("handoff.json");
    if let Some(state) = read_state(&marker).map_err(|_| COORDINATION_ERROR)? {
        state.check(|| updater_active(&installation_root.join("Update.exe")))?;
        fs::remove_file(&marker).map_err(|_| COORDINATION_ERROR)?;
    }
    let path = dir.join(format!("cli-{}.lease", Uuid::new_v4().simple()));
    let handle = File::options()
        .read(true)
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(&path)
        .map_err(|_| COORDINATION_ERROR)?;
    Ok(Lease {
        handle: Some(handle),
        path,
    })
}

fn check_type(metadata: fs::Metadata, directory: bool) -> io::Result<()> {
    if metadata.is_dir() != directory
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

fn acquire_admission(dir: &Path) -> io::Result<File> {
    match fs::symlink_metadata(dir) {
        Ok(metadata) => check_type(metadata, true)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => fs::create_dir_all(dir)?,
        Err(e) => return Err(e),
    }
    check_type(fs::symlink_metadata(dir)?, true)?;
    let path = dir.join("admission.lock");
    let start = Instant::now();
    loop {
        let attempt = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path);
        match attempt {
            Ok(file) => {
                check_type(file.metadata()?, false)?;
                return Ok(file);
            }
            Err(error)
                if matches!(
                    error.raw_os_error().map(|code| code as u32),
                    Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
                ) && start.elapsed() < Duration::from_secs(2) =>
            {
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(error) => return Err(error),
        }
    }
}

fn read_state(path: &Path) -> io::Result<Option<Handoff>> {
    let file = match File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => return Ok(None),
        Err(error) => return Err(error),
    };
    check_type(file.metadata()?, false)?;
    let mut bytes = Vec::new();
    file.take(MAX_STATE_LENGTH + 1).read_to_end(&mut bytes)?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_STATE_LENGTH {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let json = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    // Serde also accepts positional arrays for structs. The desktop requires
    // named JSON objects, including for every process identity.
    let fields: serde_json::Map<String, serde_json::Value> = serde_json::from_slice(json)?;
    if ["Owner", "Helper", "Updater"].iter().any(|field| {
        fields
            .get(*field)
            .is_some_and(|id| !id.is_null() && !id.is_object())
    }) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // Decode the original bytes so duplicate fields cannot hide earlier invalid values.
    Ok(Some(serde_json::from_slice(json)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Handoff {
    version: i32,
    nonce: String,
    owner: Identity,
    phase: i32,
    helper: Option<Identity>,
    updater: Option<Identity>,
}

impl Handoff {
    fn check(self, updater_active: impl FnOnce() -> bool) -> Result<(), &'static str> {
        if self.version != 1
            || self.nonce.len() != 36
            || !Uuid::parse_str(&self.nonce).is_ok_and(|id| !id.is_nil())
            || !self.owner.valid()
            || self
                .helper
                .is_some_and(|id| !id.valid() || id == self.owner)
            || self
                .updater
                .is_some_and(|id| !id.valid() || id == self.owner || Some(id) == self.helper)
        {
            return Err(COORDINATION_ERROR);
        }
        // Phase numbers are serialized by the desktop's HandoffPhase enum.
        let finished = match (self.phase, self.helper, self.updater) {
            (1 | 2, None, None) => self.owner.definitely_exited(),
            (3, Some(helper), None) => helper.definitely_exited(),
            // The helper may have launched Update.exe without recording its PID.
            (4, Some(helper), None) if helper.definitely_exited() => return Err(UNKNOWN_LAUNCH),
            (4, Some(_), None) => false,
            (5, Some(helper), Some(updater)) => {
                helper.definitely_exited() && updater.definitely_exited() && !updater_active()
            }
            _ => return Err(COORDINATION_ERROR),
        };
        if finished { Ok(()) } else { Err(UPDATING) }
    }
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "PascalCase")]
struct Identity {
    process_id: i32,
    start_time_utc_ticks: i64,
}

impl Identity {
    fn valid(self) -> bool {
        self.process_id > 0 && (1..=3_155_378_975_999_999_999).contains(&self.start_time_utc_ticks)
    }

    fn definitely_exited(self) -> bool {
        let process = match open_process(self.process_id as u32) {
            Ok(process) => process,
            Err(e) => return e.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32),
        };
        match exited(&process) {
            Ok(true) => true,
            Ok(false) => {
                creation_ticks(&process).is_ok_and(|ticks| ticks != self.start_time_utc_ticks)
            }
            Err(_) => false,
        }
    }
}

fn open_process(pid: u32) -> io::Result<OwnedHandle> {
    // SAFETY: OpenProcess takes scalar arguments and returns a new, non-inheritable handle.
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: process is a valid, newly owned handle released with CloseHandle.
    Ok(unsafe { OwnedHandle::from_raw_handle(process) })
}

fn exited(process: &OwnedHandle) -> io::Result<bool> {
    // SAFETY: process remains open for the duration of this non-blocking wait.
    match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error()),
    }
}

fn creation_ticks(process: &OwnedHandle) -> io::Result<i64> {
    let mut created = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: the handle is live and the four FILETIME outputs are distinct and writable.
    if unsafe {
        GetProcessTimes(
            process.as_raw_handle(),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // Windows FILETIME and DateTime.UtcTicks both count 100 ns units, from 1601 and 0001 respectively.
    const FILETIME_EPOCH: i64 = 504_911_232_000_000_000;
    let ticks = (i64::from(created.dwHighDateTime) << 32) | i64::from(created.dwLowDateTime);
    Ok(ticks + FILETIME_EPOCH)
}

pub(crate) fn running_image(image: &Path) -> io::Result<bool> {
    // SAFETY: TH32CS_SNAPPROCESS requests a system-wide snapshot, with no pointer inputs.
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the successful call returned a fresh snapshot closed by CloseHandle.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let executable: Vec<_> = image
        .file_name()
        .ok_or(io::ErrorKind::InvalidInput)?
        .encode_wide()
        .collect();
    // SAFETY: snapshot is valid, and entry is a correctly sized writable structure.
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        let name = entry
            .szExeFile
            .split(|&ch| ch == 0)
            .next()
            .unwrap_or_default();
        if name.len() == executable.len() && ordinal_equal(name, &executable)? {
            let process = open_process(entry.th32ProcessID)?;
            if !exited(&process)? && same_image(&process, image)? {
                return Ok(true);
            }
        }
        // SAFETY: the same snapshot and entry remain valid across iterations.
        found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
        Ok(false)
    } else {
        Err(error)
    }
}

fn same_image(process: &OwnedHandle, image: &Path) -> io::Result<bool> {
    let mut actual = vec![0u16; 32_768];
    let mut len = actual.len() as u32;
    // SAFETY: len is the writable buffer capacity in UTF-16 code units, and the handle is live.
    if unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, actual.as_mut_ptr(), &mut len)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let path = PathBuf::from(OsString::from_wide(&actual[..len as usize]));
    ordinal_equal(&image_units(&path), &image_units(image))
}

// Win32 image names can omit the verbatim prefix present on a portable root.
// Compare the supplied paths without requiring the image to still be on disk.
fn image_units(path: &Path) -> Vec<u16> {
    let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            Prefix::VerbatimDisk(_) => {
                units.drain(..4);
            }
            Prefix::VerbatimUNC(..) => {
                units.drain(2..8);
            }
            _ => {}
        }
    }
    units
}

fn ordinal_equal(a: &[u16], b: &[u16]) -> io::Result<bool> {
    // SAFETY: both slices are bounded Windows names, with lengths given in UTF-16 units.
    match unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) }
    {
        0 => Err(io::Error::last_os_error()),
        result => Ok(result == CSTR_EQUAL),
    }
}
