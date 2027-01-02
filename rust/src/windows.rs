//! Pin Windows paths and publish through verified handles without replacing existing files.
use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::mem::offset_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_RENAME_INFO, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, FileDispositionInfo,
    FileRenameInfo, GetFileInformationByHandle, SetFileInformationByHandle,
};

const UNSAFE_PATH: &str = "Expected a plain local application path.";

pub fn plain(metadata: &Metadata) -> bool {
    metadata.file_attributes() & (FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT) == 0
}

fn unsafe_path() -> io::Error {
    io::Error::other(UNSAFE_PATH)
}

// Call only with all ancestors already pinned.
pub fn pin_child(dir: &Path) -> io::Result<File> {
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

/// Hold a plain directory across a non-replacing rename. All ancestors must
/// already be pinned, and callers must check identity for an existing tree.
pub fn movable_directory(path: &Path) -> io::Result<File> {
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_READ_ATTRIBUTES};
    let file = File::options()
        .access_mode(FILE_READ_ATTRIBUTES | FILE_TRAVERSE | DELETE)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_dir() || !plain(&meta) {
        return Err(unsafe_path());
    }
    Ok(file)
}

// Walk from the root, never through an unverified ancestor. Keeping these
// handles without FILE_SHARE_DELETE prevents replacement during maintenance.
pub fn pin_directory(path: &Path, create: bool) -> io::Result<Vec<File>> {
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
pub fn open_file(path: &Path, options: &mut OpenOptions) -> io::Result<File> {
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

pub fn rename_new(file: &File, destination: &Path) -> io::Result<()> {
    let name: Vec<_> = destination.as_os_str().encode_wide().collect();
    let name_bytes = size_of_val(name.as_slice());
    let len = size_of::<FILE_RENAME_INFO>() + name_bytes;
    let buffer_len = u32::try_from(len).map_err(|_| io::ErrorKind::InvalidInput)?;
    // Pointer-aligned, zeroed storage leaves ReplaceIfExists false and
    // RootDirectory null. FileName is the variable-length final member.
    let mut storage = vec![0usize; len.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: storage covers the header, UTF-16 bytes and a trailing zero.
    // Its alignment matches FILE_RENAME_INFO. The file owns the exclusive
    // handle, and both buffers stay live through the synchronous call.
    let ok = unsafe {
        (*info).FileNameLength = name_bytes as u32;
        let path = info
            .byte_add(offset_of!(FILE_RENAME_INFO, FileName))
            .cast::<u16>();
        std::ptr::copy_nonoverlapping(name.as_ptr(), path, name.len());
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            info.cast(),
            buffer_len,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn delete_on_close(file: &File, delete: bool) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: delete };
    // SAFETY: file owns the handle for the call and info is the structure
    // required by FileDispositionInfo, with its exact byte size.
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
