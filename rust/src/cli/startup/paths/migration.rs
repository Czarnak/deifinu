use super::super::workspaces::paths::pin_directory;
use super::{PREFERENCE, Paths, attributes, decode, plain, read_handle};
use std::fs;
use std::io::{self, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;

const MAX_BYTES: u64 = 256 * 1024;

impl Paths {
    pub(super) fn migrate_if_idle(
        &self,
        mut desktop_running: impl FnMut() -> bool,
    ) -> io::Result<()> {
        let Some(legacy) = &self.legacy_root else {
            return Ok(());
        };
        let source = legacy.join(PREFERENCE);
        let destination = self.settings_root.join(PREFERENCE);
        if attributes(&destination)?.is_some()
            || !attributes(&source)?.is_some_and(|m| m.is_file() && plain(&m))
        {
            return Ok(());
        }
        let _source_pins = pin_directory(legacy, false)?;
        let mut busy = || desktop_running() || profile_locked(legacy);
        if busy() {
            return Ok(());
        }

        let preference = read_handle(&source)?;
        let mut bytes = Vec::new();
        (&preference).take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() > MAX_BYTES as usize
            || !decode(&bytes)
                .and_then(|text| serde_json::from_str::<String>(&text).ok())
                .is_some_and(|registry| Path::new(&registry).is_absolute())
        {
            return Ok(());
        }

        let _destination_pins = pin_directory(&self.settings_root, true)?;
        let mut stage = tempfile::Builder::new()
            .prefix(".registry-migration-")
            .suffix(".tmp")
            .make_in(&self.settings_root, |path| {
                fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .share_mode(0)
                    .open(path)
            })?;
        // Close the exclusive Windows handle before TempPath attempts cleanup,
        // including a failed write or flush.
        let written = stage
            .write_all(&bytes)
            .and_then(|()| stage.as_file().sync_all());
        let staged = stage.into_temp_path();
        written?;
        // A competing startup or the desktop preference picker may have won.
        // A failed publish drops only our unique staging file.
        if !busy()
            && let Err(error) = staged.persist_noclobber(destination)
            && error.error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(error.error);
        }
        Ok(())
    }
}

fn profile_locked(legacy: &Path) -> bool {
    // A WebView2 writer can outlive its desktop process. Treat unsafe or
    // inaccessible paths as busy and leave the profile completely untouched.
    ["WebView2/EBWebView", "WebView2"].iter().any(|layout| {
        let directory = legacy.join(layout);
        let _pins = match pin_directory(&directory, false) {
            Ok(pins) => pins,
            Err(error) => return error.kind() != io::ErrorKind::NotFound,
        };
        read_handle(&directory.join("lockfile")).is_err_and(|e| e.kind() != io::ErrorKind::NotFound)
    })
}
