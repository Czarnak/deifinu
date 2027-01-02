//! The desktop and CLI share both the cache gate and the executable identity
//! registered with Openness. Recheck the bundled files even on cache hits.
use super::{EXE, Runtime, cancelled, files::Inventory, maintenance};
use crate::startup::{same_path, workspaces::paths};
use anyhow::{Context, Result, bail, ensure};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};
use uuid::Uuid;

const PINNED: Duration = Duration::from_secs(946_684_800); // 2000-01-01 UTC
const GATE_TIMEOUT: Duration = Duration::from_secs(15);

struct Pinned {
    _files: Inventory,
    _directories: Vec<File>,
}

pub(super) struct Prepared {
    executable: PathBuf,
    root: PathBuf,
    _cached: Pinned,
    _gate: File,
}

impl Prepared {
    pub(super) fn executable(&self) -> &Path {
        &self.executable
    }

    // Called only after spawning succeeds, while the cache gate is still held.
    pub(super) fn record_use(&self) {
        if let Some(folder) = self.executable.parent() {
            maintenance::record_use(&self.root, folder);
        }
    }
}

#[cfg(test)]
fn prepare(runtime: &Runtime<'_>) -> Result<Prepared> {
    prepare_until(runtime, || false)
}

pub(super) fn prepare_until(runtime: &Runtime<'_>, expired: impl Fn() -> bool) -> Result<Prepared> {
    prepare_with(runtime, maintenance::active, || cancelled() || expired())
}

fn prepare_with(
    runtime: &Runtime<'_>,
    active: impl FnOnce(&Path) -> bool,
    stop: impl Fn() -> bool,
) -> Result<Prepared> {
    check(&stop)?;
    let source = runtime.app.join("worker");
    let root = runtime.data_root.join("worker");
    require_separate(&source, &root)?;
    let _source_pins = match paths::pin_directory(&source, false) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            bail!(
                "The bundled worker directory '{}' does not exist.",
                source.display()
            );
        }
        pins => pins?,
    };
    let _root_pins = paths::pin_directory(&root, true)?;
    require_separate(&source.canonicalize()?, &root.canonicalize()?)?;
    let gate = acquire(&root, &stop)?;
    let expected = Inventory::read(&source, false)?;
    if runtime.packaged {
        expected.verify_lock(&runtime.app.join("worker.lock"))?;
    }
    check(&stop)?;
    maintenance::recover(&root);
    let folder = root.join(&expected.key);
    let cached = match verified(&folder, &expected)? {
        Some(cached) => cached,
        None => {
            publish(&root, &folder, &expected, active, &stop)?;
            // Staging handles must be closed for the move. Pin and verify the
            // final path again before entrusting it to CreateProcess.
            let pinned = verified(&folder, &expected)?
                .context("The published worker copy does not match the bundled worker.")?;
            // Claim a new cache entry only after a successful no-replace
            // move and verification. A losing writer never owns the winner.
            maintenance::pin_owner(&root, &folder, true)?;
            pinned
        }
    };
    check(&stop)?;
    Ok(Prepared {
        executable: folder.join(EXE),
        root,
        _cached: cached,
        _gate: gate,
    })
}

fn require_separate(source: &Path, root: &Path) -> Result<()> {
    ensure!(
        !root.ancestors().any(|dir| same_path(dir, source))
            && !source.ancestors().any(|dir| same_path(dir, root)),
        "The bundled worker and worker cache directories overlap."
    );
    Ok(())
}

fn check(stop: &dyn Fn() -> bool) -> Result<()> {
    if stop() {
        return Err(
            io::Error::new(io::ErrorKind::Interrupted, "The operation was canceled.").into(),
        );
    }
    Ok(())
}

fn acquire(root: &Path, stop: &dyn Fn() -> bool) -> Result<File> {
    let path = root.join(".worker-cache.lock");
    let mut options = File::options();
    options
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0);
    let start = Instant::now();
    loop {
        check(stop)?;
        match paths::open_file(&path, &mut options) {
            Err(error)
                if matches!(error.raw_os_error(), Some(32 | 33))
                    && start.elapsed() < GATE_TIMEOUT =>
            {
                std::thread::sleep(Duration::from_millis(30));
            }
            result => return Ok(result?),
        }
    }
}

fn existing(path: &Path) -> Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            ensure!(paths::plain(&metadata), "The worker cache path is linked.");
            Ok(Some(metadata))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn verified(folder: &Path, expected: &Inventory) -> Result<Option<Pinned>> {
    if !existing(folder)?.is_some_and(|meta| meta.is_dir()) {
        return Ok(None);
    }
    let pins = paths::pin_directory(folder, false)?;
    let files = match Inventory::read(folder, true) {
        Ok(files) => files,
        // A bad file set is repairable. A read or sharing failure is not
        // evidence of corruption and must leave the entire copy in place.
        Err(error) if error.is::<io::Error>() => return Err(error),
        Err(_) => return Ok(None),
    };
    if !files.matches(expected)
        || fs::metadata(folder.join(EXE))?.modified()? != UNIX_EPOCH + PINNED
    {
        return Ok(None);
    }
    Ok(Some(Pinned {
        _files: files,
        _directories: pins,
    }))
}

fn publish(
    root: &Path,
    folder: &Path,
    expected: &Inventory,
    active: impl FnOnce(&Path) -> bool,
    stop: &dyn Fn() -> bool,
) -> Result<()> {
    check(stop)?;
    let stage = Stage::create(root)?;
    let stage_pins = paths::pin_directory(&stage.folder, false)?;
    copy_files(&stage.folder, expected, stop)?;
    let staged = verified(&stage.folder, expected)?
        .context("The staged worker copy does not match the bundled worker.")?;
    let old = existing(folder)?;
    if old.is_some() && active(folder) {
        bail!("The cached worker is in use and cannot be repaired yet.");
    }
    check(stop)?;
    // A matching directory name alone is not evidence that we own its
    // contents. Hold the validated marker across repair and publication.
    let _owner = old
        .as_ref()
        .map(|_| maintenance::pin_owner(root, folder, false))
        .transpose()?;
    if let Some(meta) = old {
        if meta.is_dir() {
            maintenance::delete_regular_tree(folder)?;
        } else {
            maintenance::delete_regular_file(folder)?;
        }
    }
    drop(staged);
    drop(stage_pins);
    deifinu::editor::move_new(&stage.folder, folder)
}

fn copy_files(folder: &Path, expected: &Inventory, stop: &dyn Fn() -> bool) -> Result<()> {
    let mut buffer = vec![0_u8; 64 * 1024];
    for entry in &expected.entries {
        check(stop)?;
        let path = folder.join(&entry.path);
        let _pins = paths::pin_directory(path.parent().context("Missing worker folder.")?, true)?;
        let mut output = paths::open_file(
            &path,
            File::options().write(true).create_new(true).share_mode(0),
        )?;
        // Copy from the exact handle verified against the manifest.
        let mut input = &entry.file;
        loop {
            check(stop)?;
            let count = input.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            output.write_all(&buffer[..count])?;
        }
        if entry.path == EXE {
            output.set_modified(UNIX_EPOCH + PINNED)?;
        }
    }
    Ok(())
}

struct Stage {
    folder: PathBuf,
    marker: PathBuf,
}

impl Stage {
    fn create(root: &Path) -> Result<Self> {
        let name = format!(".stage-{}", Uuid::new_v4().simple());
        let folder = root.join(&name);
        let marker = root.join(format!("{name}.owned"));
        let mut file = paths::open_file(
            &marker,
            File::options().write(true).create_new(true).share_mode(0),
        )?;
        // Only a directory we created may receive a valid ownership marker.
        if let Err(error) = fs::create_dir(&folder) {
            drop(file);
            let _ = maintenance::delete_regular_file(&marker);
            return Err(error.into());
        }
        file.write_all(maintenance::STAGE_MARKER)?;
        Ok(Self { folder, marker })
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        maintenance::recover_stage(&self.marker);
    }
}

#[cfg(test)]
mod tests;
