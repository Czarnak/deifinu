use super::*;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Component;

fn check(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.is_file() || meta.is_dir(),
                "Project paths must not use links or special files."
            );
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                ensure!(
                    meta.file_attributes() & 0x400 == 0,
                    "Project paths must not use reparse points."
                );
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    Ok(())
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
    format!("{:X}", Sha256::digest(bytes))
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
    let mut digest = Sha256::new();
    let size = io::copy(&mut source, &mut digest)?;
    Ok(Some(Version {
        version: format!("{:X}", digest.finalize()),
        size,
    }))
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
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, source, CWD, target, RenameFlags::NOREPLACE)?;
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        fs::hard_link(source, target)?;
        fs::remove_file(source)?;
    }
    Ok(())
}
