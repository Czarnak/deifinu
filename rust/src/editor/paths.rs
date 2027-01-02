use super::*;
use std::fs::{self, File};
use std::io::{self, Read, Seek};
use std::path::Component;

#[cfg(test)]
mod tests;

pub(super) fn check_metadata(meta: &fs::Metadata) -> Result<()> {
    ensure!(
        meta.is_file() || meta.is_dir(),
        "Project paths must not use links or special files."
    );
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        ensure!(
            meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "Project paths must not use reparse points."
        );
    }
    Ok(())
}

fn check(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => check_metadata(&meta),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub(super) fn absolute(path: &Path) -> Result<PathBuf> {
    let mut result = PathBuf::new();
    for part in std::path::absolute(path)?.components() {
        if part == Component::ParentDir {
            result.pop();
        } else {
            result.push(part);
            // A Windows drive prefix by itself (C:) is drive-relative.
            if !matches!(part, Component::Prefix(_)) {
                check(&result)?;
            }
        }
    }
    Ok(result)
}

pub(super) fn validate(relative: &str) -> Result<()> {
    crate::vci::validate_path(relative)?;
    ensure!(
        !relative
            .split('/')
            .any(|part| part.ends_with(char::is_whitespace)),
        "Invalid project path '{relative}'."
    );
    Ok(())
}

pub(super) fn resolve(root: &Path, relative: &str) -> Result<PathBuf> {
    validate(relative)?;
    check(root)?;
    let mut path = root.to_path_buf();
    for part in relative.split('/') {
        path.push(part);
        check(&path)?;
    }
    Ok(path)
}

pub(super) fn hash(bytes: &[u8]) -> String {
    crate::hash::sha256_hex_upper(bytes)
}
pub(super) fn is_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn version(path: &Path) -> Result<Option<Version>> {
    let mut source = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let (size, digest) = crate::hash::sha256_reader(&mut source)?;
    Ok(Some(Version {
        version: crate::hash::hex_upper(&digest),
        size,
    }))
}

/// Verify through the same handle the transaction holds until it commits.
pub(super) fn open_version(
    path: &Path,
    expected: &str,
    relative: &str,
    allow_delete: bool,
) -> Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
        };
        let delete = if allow_delete { FILE_SHARE_DELETE } else { 0 };
        options
            .share_mode(FILE_SHARE_READ | delete)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(windows))]
    let _ = allow_delete;
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    let mut file = match options.open(absolute(path)?) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(changed_externally(relative).into());
        }
        Err(e) => return Err(e.into()),
    };
    let metadata = file.metadata()?;
    check_metadata(&metadata)?;
    let limit = if relative.eq_ignore_ascii_case(HISTORY) {
        MAX_HISTORY
    } else {
        MAX_FILE
    } as u64;
    ensure!(
        metadata.is_file() && metadata.len() <= limit,
        changed_externally(relative)
    );
    let (size, digest) = crate::hash::sha256_reader(&mut (&file).take(limit + 1))?;
    ensure!(
        size == metadata.len() && crate::hash::hex_upper(&digest).eq_ignore_ascii_case(expected),
        changed_externally(relative)
    );
    file.rewind()?;
    Ok(file)
}

pub(super) fn binary(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        Problem(
            "editor_file_too_large",
            format!("File exceeds the {} MiB limit.", limit / 1024 / 1024)
        )
    );
    Ok(bytes)
}

/// Move a complete stage on the same filesystem without replacing a destination.
pub fn move_new(source: &Path, target: &Path) -> Result<()> {
    if source.is_dir() {
        return crate::vci::move_directory(source, target);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let source = wide(&absolute(source)?)?;
        let target = wide(&absolute(target)?)?;
        // SAFETY: both UTF-16 paths are terminated and live through the call.
        // No REPLACE_EXISTING or COPY_ALLOWED, even if a destination raced us.
        if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, source, CWD, target, RenameFlags::NOREPLACE)?;
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        fs::hard_link(source, target)?;
        fs::remove_file(source)?;
    }
    Ok(())
}

/// Publish a transaction stage, retaining the displaced file for recovery.
/// On error the journal needs every surviving name, including a partial backup.
pub(super) fn replace_with_backup(staged: &Path, target: &Path, backup: &Path) -> Result<()> {
    let staged = absolute(staged)?;
    let target = absolute(target)?;
    let backup = absolute(backup)?;
    ensure!(
        staged != target
            && fs::symlink_metadata(&staged)?.is_file()
            && fs::symlink_metadata(&target)?.is_file(),
        "Expected distinct staged and original files."
    );
    ensure!(
        !backup.try_exists()?,
        "The transaction backup already exists."
    );
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
        let staged = wide(&staged)?;
        let target = wide(&target)?;
        let backup = wide(&backup)?;
        // SAFETY: all three terminated path buffers live through the call.
        // Both reserved arguments must be null.
        let replaced = unsafe {
            ReplaceFileW(
                target.as_ptr(),
                staged.as_ptr(),
                backup.as_ptr(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if replaced == 0 {
            return Err(io::Error::last_os_error().into());
        }
    }
    #[cfg(not(windows))]
    {
        move_new(&target, &backup)?;
        move_new(&staged, &target)?;
    }
    Ok(())
}

/// Win32 file APIs require verbatim absolute paths beyond MAX_PATH.
#[cfg(windows)]
fn wide(path: &Path) -> Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Prefix;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        bail!("Expected an absolute project path.");
    };
    let (head, skip) = match prefix.kind() {
        Prefix::Disk(_) => (r"\\?\", 0),
        Prefix::UNC(..) => (r"\\?\UNC\", 2),
        Prefix::VerbatimDisk(_) | Prefix::VerbatimUNC(..) => ("", 0),
        _ => bail!("Unsupported project path prefix."),
    };
    let mut units: Vec<_> = head
        .encode_utf16()
        .chain(path.as_os_str().encode_wide().skip(skip))
        .collect();
    ensure!(
        path.is_absolute() && !units.contains(&0),
        "Invalid project path."
    );
    units.push(0);
    Ok(units)
}
