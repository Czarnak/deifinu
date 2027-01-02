//! Unsaved draft bytes live separately from the publication journal. The caller
//! owns the format and decides whether a draft matches the project revision.
use super::*;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use tempfile::NamedTempFile;

const DRAFT: &str = ".editor/native-draft.json";
const LIMIT: &str = "The recovery copy exceeds the 16 MiB limit.";

fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "Expected a regular recovery file.");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(metadata.nlink() == 1, "The recovery file cannot be linked.");
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            metadata.file_attributes() & 0x400 == 0,
            "The recovery file cannot be linked."
        );
    }
    ensure!(metadata.len() <= MAX_JSON as u64, LIMIT);
    let mut bytes = Vec::new();
    file.take(MAX_JSON as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MAX_JSON, LIMIT);
    Ok(Some(bytes))
}

pub(super) fn verify(root: &Path, expected: Option<&[u8]>) -> Result<()> {
    ensure!(
        read(&resolve(root, DRAFT)?)?.as_deref() == expected,
        Problem(
            "draft_conflict",
            "The recovery copy changed. Reopen this project before continuing.".into()
        )
    );
    Ok(())
}

impl Project {
    /// Require the recovery copy last seen by this window, even if it was absent.
    /// Cleanup is a separate conditional update after a successful publication.
    pub fn save_reviewed(
        &self,
        changes: Changes,
        expected_recovery: Option<&[u8]>,
    ) -> Result<Self> {
        let root = absolute(self.root())?;
        let _lock = journal::lock(&root)?;
        verify(&root, expected_recovery)?;
        self.commit(changes, None)
    }

    /// Capture the current saved revision for an explicit conflict review.
    /// Refuse a stale recovery state. Leave both copies untouched.
    pub fn review_snapshot(root: &Path, expected: Option<&[u8]>) -> Result<Project> {
        let root = absolute(root)?;
        let _lock = journal::review_lock(&root)?;
        verify(&root, expected)?;
        Self::capture(&root)
    }

    /// Before closing, check that the draft and the saved revision it needs
    /// are both still available. No files are created, updated or removed.
    pub fn verify_recovery(&self, expected: &[u8]) -> Result<()> {
        self.verify_draft(Some(expected))
    }

    /// Check the exact recovery state (including absence) and disk revision
    /// under a shared review lock. No recovery or disk edits are performed.
    pub fn verify_draft(&self, expected: Option<&[u8]>) -> Result<()> {
        let root = absolute(self.root())?;
        let _lock = journal::review_lock(&root)?;
        verify(&root, expected)?;
        self.verify_saved()?;
        Ok(())
    }

    pub fn read_recovery(&self) -> Result<Option<Vec<u8>>> {
        let root = absolute(self.root())?;
        let _lock = journal::lock(&root)?;
        read(&resolve(&root, DRAFT)?)
    }

    /// Compare and replace while holding the same lock as project saves. A
    /// stale window may neither overwrite nor clear another window's draft.
    pub fn update_recovery(
        &self,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<()> {
        self.write_recovery(expected, replacement, false)
    }

    /// Replacing the recovery copy after reapplying a draft requires both
    /// the reviewed disk revision and the previous recovery bytes.
    pub fn replace_reviewed_recovery(&self, expected: &[u8], replacement: &[u8]) -> Result<()> {
        self.write_recovery(Some(expected), Some(replacement), true)
    }

    /// Drop only the exact recovery record reviewed against this saved revision.
    pub fn clear_reviewed_recovery(&self, expected: &[u8]) -> Result<()> {
        self.write_recovery(Some(expected), None, true)
    }

    fn write_recovery(
        &self,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
        reviewed: bool,
    ) -> Result<()> {
        ensure!(replacement.is_none_or(|b| b.len() <= MAX_JSON), LIMIT);
        let root = absolute(self.root())?;
        let _lock = journal::lock(&root)?;
        let path = resolve(&root, DRAFT)?;
        let staged = if let Some(bytes) = replacement {
            let mut file = NamedTempFile::new_in(path.parent().unwrap())?;
            file.write_all(bytes)?;
            file.as_file().sync_all()?;
            Some(file)
        } else {
            None
        };
        verify(&root, expected)?;
        if reviewed {
            self.verify_saved()?;
        }
        match (staged, expected) {
            (Some(file), Some(_)) => {
                file.persist(&path)?;
            }
            (Some(file), None) => {
                file.persist_noclobber(&path)?;
            }
            (None, Some(_)) => fs::remove_file(path)?,
            (None, None) => (),
        }
        Ok(())
    }
}
