use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_TRAVERSE, GetFileInformationByHandle,
};

const UNSAFE_PATH: &str = "Expected a plain local application path.";

pub(crate) fn plain(metadata: &Metadata) -> bool {
    metadata.file_attributes() & (FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT) == 0
}

fn unsafe_path() -> io::Error {
    io::Error::other(UNSAFE_PATH)
}

// Call only with all ancestors already pinned.
pub(crate) fn pin_child(dir: &Path) -> io::Result<File> {
    // Metadata-only handles do not deny renames. Request traversal on each
    // movable component without requiring directory listing rights on ancestors.
    let access = if dir.parent().is_none() {
        0
    } else {
        FILE_TRAVERSE
    };
    let handle = File::options()
        .access_mode(access)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)?;
    let metadata = handle.metadata()?;
    if !metadata.is_dir() || !plain(&metadata) {
        return Err(io::Error::new(io::ErrorKind::NotADirectory, UNSAFE_PATH));
    }
    Ok(handle)
}

// Walk from the root, never through an unverified ancestor. Keeping these
// handles without FILE_SHARE_DELETE prevents replacement during maintenance.
pub(crate) fn pin_directory(path: &Path, create: bool) -> io::Result<Vec<File>> {
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(unsafe_path());
    }
    let mut pins = Vec::new();
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let handle = match pin_child(dir) {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                match fs::create_dir(dir) {
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                    result => result?,
                }
                pin_child(dir)?
            }
            result => result?,
        };
        pins.push(handle);
    }
    Ok(pins)
}

// Never truncate on open. Check the actual handle before touching any bytes,
// including hard links to files outside the application data directory.
pub(crate) fn open_file(path: &Path, options: &mut OpenOptions) -> io::Result<File> {
    let file = options
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || !plain(&metadata) {
        return Err(unsafe_path());
    }
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns this handle until after the call and info is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.nNumberOfLinks != 1 {
        return Err(unsafe_path());
    }
    Ok(file)
}
