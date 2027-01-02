use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_FILES, GetLastError, INVALID_HANDLE_VALUE},
    Globalization::{CSTR_EQUAL, CompareStringOrdinal, lstrlenW},
    System::{
        Com::CoTaskMemFree,
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
    },
    UI::Shell::{
        FOLDERID_LocalAppData, FOLDERID_RoamingAppData, KF_FLAG_DONT_VERIFY, SHGetKnownFolderPath,
    },
};
use windows_sys::core::GUID;

pub(super) fn user_folders() -> Option<(PathBuf, PathBuf)> {
    Some((
        known_folder(&FOLDERID_LocalAppData)?,
        known_folder(&FOLDERID_RoamingAppData)?,
    ))
}

fn known_folder(id: &GUID) -> Option<PathBuf> {
    let mut buffer = null_mut();
    // SAFETY: the shell accepts the current user token and returns a task-allocated
    // UTF-16 string on success. Its output must also be freed on failure.
    unsafe {
        let hr = SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY as u32, null_mut(), &mut buffer);
        let path = (hr >= 0 && !buffer.is_null()).then(|| {
            let wide = std::slice::from_raw_parts(buffer, lstrlenW(buffer) as usize);
            PathBuf::from(OsString::from_wide(wide))
        });
        CoTaskMemFree(buffer.cast());
        path.filter(|path| path.is_absolute())
    }
}

pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    fn units(path: &Path) -> Vec<u16> {
        use std::path::{Component, Prefix};
        let mut wide: Vec<_> = path
            .as_os_str()
            .encode_wide()
            .map(|unit| {
                if unit == u16::from(b'/') {
                    u16::from(b'\\')
                } else {
                    unit
                }
            })
            .collect();
        // GetModuleFileName can preserve the extended prefix supplied by a
        // launcher even when the shell returns the ordinary known-folder path.
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            match prefix.kind() {
                Prefix::VerbatimDisk(_) => {
                    wide.drain(..4);
                }
                Prefix::VerbatimUNC(..) => {
                    wide.drain(2..8);
                }
                _ => {}
            }
        }
        wide
    }
    let a = units(left);
    let b = units(right);
    // SAFETY: the slices are live and bounded by Windows' maximum path length.
    a.len() == b.len()
        && unsafe {
            CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1)
                == CSTR_EQUAL
        }
}

// Older desktops did not record their storage mode. If enumeration fails,
// conservatively defer the migration to the next startup.
pub(super) fn desktop_running() -> bool {
    // SAFETY: the process snapshot is owned until enumeration finishes, and
    // PROCESSENTRY32W is initialized with its required size before the first call.
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if raw == INVALID_HANDLE_VALUE {
            return true;
        }
        let snapshot = OwnedHandle::from_raw_handle(raw);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
        while found != 0 {
            if entry.th32ProcessID != std::process::id()
                && let Some(end) = entry.szExeFile.iter().position(|&n| n == 0)
                && String::from_utf16_lossy(&entry.szExeFile[..end])
                    .eq_ignore_ascii_case("Deifinu.exe")
            {
                return true;
            }
            found = Process32NextW(snapshot.as_raw_handle(), &mut entry);
        }
        GetLastError() != ERROR_NO_MORE_FILES
    }
}
