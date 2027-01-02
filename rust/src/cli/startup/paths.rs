//! Resolve the same development, installed and portable roots as ApplicationPaths.
mod manifest;
mod migration;
#[cfg(test)]
mod tests;
mod windows;

pub(super) fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
    windows::same_path(a, b)
}

use super::workspaces::paths::plain;
use std::fs;
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};

const PACKAGE: &str = "DeifinuDesktop";
const PREFERENCE: &str = "default-faceplate-registry.json";
const PORTABLE_ERROR: &str = "Deifinu cannot write in this portable folder. Extract or move the complete portable distribution to a writable folder and try again.";
const PATH_ERROR: &str = "Deifinu could not determine the application storage folders.";

pub(super) struct Paths {
    pub(super) data_root: PathBuf,
    pub(super) settings_root: PathBuf,
    pub(super) coordination_root: Option<PathBuf>,
    pub(super) portable_root: Option<PathBuf>,
    legacy_root: Option<PathBuf>,
}

impl Paths {
    pub(super) fn resolve() -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|_| PATH_ERROR)?;
        let (local, roaming) = windows::user_folders().ok_or(PATH_ERROR)?;
        Self::for_directory(exe.parent().ok_or(PATH_ERROR)?, &local, &roaming)
    }

    fn for_directory(app: &Path, local: &Path, roaming: &Path) -> Result<Self, String> {
        let current_parent = app.parent().filter(|_| {
            app.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("current"))
        });
        for root in current_parent.into_iter().chain([app]) {
            // An inaccessible marker is ambiguous. Never fall back to user storage.
            if attributes(&root.join(".portable"))
                .map_err(|_| PORTABLE_ERROR)?
                .is_some()
            {
                let data_root = root.join("data");
                probe(root)
                    .and_then(|()| fs::create_dir_all(&data_root))
                    .and_then(|()| probe(&data_root))
                    .map_err(|_| PORTABLE_ERROR)?;
                return Ok(Self {
                    settings_root: data_root.clone(),
                    coordination_root: Some(data_root.clone()),
                    portable_root: Some(root.into()),
                    legacy_root: None,
                    data_root,
                });
            }
        }

        let installed = local.join(PACKAGE);
        if current_parent.is_some_and(|parent| windows::same_path(parent, &installed))
            && manifest::verified(&installed, app)
        {
            return Ok(Self {
                data_root: installed.clone(),
                settings_root: roaming.join("Deifinu"),
                coordination_root: Some(installed),
                portable_root: None,
                legacy_root: None,
            });
        }

        // The updater can temporarily remove sq.version or rename current.
        // Even development storage must then take the installation's lease.
        let inside = app
            .ancestors()
            .skip(1)
            .any(|p| windows::same_path(p, &installed));
        let data_root = local.join("Deifinu.Dev");
        Ok(Self {
            settings_root: data_root.clone(),
            coordination_root: inside.then_some(installed),
            portable_root: None,
            legacy_root: Some(local.join("Deifinu")),
            data_root,
        })
    }

    pub(super) fn migrate_settings(&self) {
        // An unavailable or locked legacy preference can be retried on a later launch.
        let _ = self.migrate_if_idle(windows::desktop_running);
    }
}

fn probe(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || !plain(&metadata) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // On Windows this opens exclusively with FILE_FLAG_DELETE_ON_CLOSE.
    tempfile::tempfile_in(path).map(drop)
}

fn attributes(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn read_handle(path: &Path) -> io::Result<fs::File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || !plain(&metadata) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

// The managed readers accept Unicode byte-order marks. Preference migration
// uses decoded text solely for validation and copies the original bytes.
fn decode(bytes: &[u8]) -> Option<String> {
    match bytes {
        [0xff, 0xfe, 0, 0, rest @ ..] | [0, 0, 0xfe, 0xff, rest @ ..] => {
            let read = if bytes[0] == 0xff {
                u32::from_le_bytes
            } else {
                u32::from_be_bytes
            };
            rest.chunks(4)
                .map(|part| char::from_u32(read(part.try_into().ok()?)))
                .collect()
        }
        [0xff, 0xfe, rest @ ..] | [0xfe, 0xff, rest @ ..] => {
            let read = if bytes[0] == 0xff {
                u16::from_le_bytes
            } else {
                u16::from_be_bytes
            };
            let units: Option<Vec<_>> = rest
                .chunks(2)
                .map(|part| part.try_into().ok().map(read))
                .collect();
            String::from_utf16(&units?).ok()
        }
        _ => std::str::from_utf8(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .ok()
            .map(str::to_owned),
    }
}
