//! Compatible with WorkerFileSet.Hash and VerifiedWorkerCache in the Windows host.
//! The lock is compiled into the binary. Never trust a sidecar to choose an executable.
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(super) const EXE: &str = "Deifinu.Worker.exe";
const LOCK: &str = include_str!("../../../worker.lock");
const PINNED: Duration = Duration::from_secs(946_684_800); // 2000-01-01 UTC

#[derive(Deserialize)]
struct Manifest {
    #[serde(rename = "workerVersion")]
    version: String,
    files: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    path: String,
    sha256: String,
}

struct Expected {
    version: String,
    hashes: BTreeMap<String, String>,
}

impl Expected {
    fn parse() -> Result<Self> {
        let manifest: Manifest = serde_json::from_str(LOCK)?;
        let mut hashes = BTreeMap::new();
        for entry in manifest.files {
            crate::vci::validate_path(&entry.path)?;
            ensure!(
                !entry.path.contains('/') && hashes.insert(entry.path, entry.sha256).is_none(),
                "Invalid embedded worker manifest."
            );
        }
        ensure!(hashes.contains_key(EXE), "Missing worker executable.");
        Ok(Self {
            version: manifest.version,
            hashes,
        })
    }

    /// Keep all verified files open without write or delete sharing through process startup.
    fn verify(&self, directory: &Path) -> Result<(String, Vec<(String, File)>)> {
        reject_links(directory)?;
        let mut files = BTreeMap::new();
        for entry in
            fs::read_dir(directory).context("The worker folder is missing or inaccessible.")?
        {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("Invalid worker filename."))?;
            ensure!(
                self.hashes.contains_key(&name) && entry.file_type()?.is_file(),
                "Unexpected worker file."
            );
            reject_links(&entry.path())?;
            let mut options = OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.share_mode(1); // FILE_SHARE_READ
            }
            files.insert(name, options.open(entry.path())?);
        }
        ensure!(
            files.len() == self.hashes.len(),
            "Worker files are missing."
        );
        let mut identity = Sha256::new();
        identity.update((files.len() as u32).to_le_bytes());
        for (name, file) in &mut files {
            let mut hash = Sha256::new();
            io::copy(file, &mut hash)?;
            let digest = hash.finalize();
            ensure!(
                format!("{digest:x}") == self.hashes[name],
                "Worker file {name} does not match worker.lock."
            );
            // BinaryWriter writes a 7-bit encoded byte count before the UTF-8 bytes.
            let mut len = name.len();
            while len >= 128 {
                identity.update([len as u8 | 128]);
                len >>= 7;
            }
            identity.update([len as u8]);
            identity.update(name.as_bytes());
            identity.update(digest);
        }
        Ok((
            format!("{:x}", identity.finalize()),
            files.into_iter().collect(),
        ))
    }
}

pub(super) fn reject_links(path: &Path) -> Result<()> {
    for component in path.ancestors() {
        let metadata = match component.symlink_metadata() {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "Worker paths cannot contain reparse points."
            );
        }
        ensure!(!metadata.is_symlink(), "Worker paths cannot contain links.");
    }
    Ok(())
}

fn cache_root(app: &Path) -> Result<PathBuf> {
    let current = app
        .file_name()
        .is_some_and(|s| s.eq_ignore_ascii_case("current"));
    if current
        && let Some(parent) = app.parent()
        && parent.join(".portable").try_exists()?
    {
        return Ok(parent.join("data/worker"));
    }
    if app.join(".portable").try_exists()? {
        return Ok(app.join("data/worker"));
    }
    let local =
        PathBuf::from(std::env::var_os("LOCALAPPDATA").context("Local app data is unavailable.")?);
    ensure!(
        local.is_absolute(),
        "Local app data must be an absolute path."
    );
    Ok(local.join("Deifinu.Dev/worker"))
}

fn app_directory() -> Result<PathBuf> {
    ensure!(
        cfg!(all(windows, target_arch = "x86_64")),
        "The Siemens Openness worker requires Windows x64 and .NET Framework 4.8."
    );
    let exe = std::env::current_exe()?;
    Ok(exe
        .parent()
        .context("Application directory unavailable.")?
        .to_owned())
}

pub(super) fn available() -> Result<()> {
    Expected::parse()?.verify(&app_directory()?.join("worker"))?;
    Ok(())
}

fn acquire(root: &Path) -> Result<File> {
    let gate = root.join(".worker-cache.lock");
    reject_links(&gate)?;
    fs::create_dir_all(root)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let started = Instant::now();
    loop {
        match options.open(&gate) {
            Err(error)
                if matches!(error.raw_os_error(), Some(32 | 33))
                    && started.elapsed() < Duration::from_secs(15) =>
            {
                std::thread::sleep(Duration::from_millis(30))
            }
            result => return Ok(result?),
        }
    }
}

pub(super) struct Verified {
    pub(super) directory: PathBuf,
    pub(super) version: String,
    pub(super) gate: File,
    pub(super) files: Vec<(String, File)>,
}

pub(super) fn prepare() -> Result<Verified> {
    let app = app_directory()?;
    let root = cache_root(&app)?;
    prepare_cache(&app.join("worker"), &root, Expected::parse()?)
}

fn prepare_cache(source: &Path, root: &Path, expected: Expected) -> Result<Verified> {
    ensure!(
        !source.starts_with(root) && !root.starts_with(source),
        "The worker and cache directories overlap."
    );
    let (key, files) = expected.verify(source)?;
    let gate = acquire(root)?;
    let directory = root.join(&key);
    reject_links(&directory)?;
    if !directory.try_exists()? {
        let stage = tempfile::Builder::new()
            .prefix(".stage-")
            .tempdir_in(root)?;
        for (name, mut input) in files {
            let mut output = File::create_new(stage.path().join(&name))?;
            input.rewind()?;
            io::copy(&mut input, &mut output)?;
            if name == EXE {
                output.set_modified(UNIX_EPOCH + PINNED)?;
            }
        }
        expected.verify(stage.path())?;
        crate::vci::move_directory(stage.path(), &directory)?;
        let _ = stage.keep();
    }
    // Fail closed on a corrupt or busy cache. Only the original Windows host repairs
    // and prunes old copies, as it can check every running worker before replacement.
    let (_, verified) = expected.verify(&directory)?;
    let time: SystemTime = directory.join(EXE).metadata()?.modified()?;
    ensure!(
        time == UNIX_EPOCH + PINNED,
        "Worker timestamp differs from the pinned AllowList identity."
    );
    Ok(Verified {
        directory,
        version: expected.version,
        gate,
        files: verified,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expected() -> Expected {
        Expected {
            version: "test".into(),
            hashes: BTreeMap::from([(EXE.to_owned(), format!("{:x}", Sha256::digest(b"example")))]),
        }
    }

    #[test]
    fn exact_manifest_and_stable_identity_are_required_on_every_launch() {
        let temp = tempfile::tempdir().unwrap();
        let temp = temp.path().canonicalize().unwrap();
        let source = temp.join("worker");
        let root = temp.join("cache");
        fs::create_dir(&source).unwrap();
        fs::write(source.join(EXE), b"example").unwrap();
        let cached = prepare_cache(&source, &root, expected()).unwrap().directory;
        assert_eq!(
            cached.file_name().unwrap(),
            "fee6c514081d57935685951e98ddae35c923fe0736f02d030c5b97f471cb946c"
        );
        let again = prepare_cache(&source, &root, expected()).unwrap().directory;
        assert_eq!(again, cached);
        fs::write(cached.join("extra.dll"), []).unwrap();
        assert!(prepare_cache(&source, &root, expected()).is_err());
        fs::remove_file(cached.join("extra.dll")).unwrap();
        fs::write(source.join(EXE), b"changed").unwrap();
        assert!(prepare_cache(&source, &root, expected()).is_err());
    }

    #[test]
    fn rejects_cache_aliases_or_changed_identity() {
        let temp = tempfile::tempdir().unwrap();
        let temp = temp.path().canonicalize().unwrap();
        let source = temp.join("worker");
        fs::create_dir(&source).unwrap();
        fs::write(source.join(EXE), b"example").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&source, temp.join("alias")).unwrap();
            assert!(prepare_cache(&temp.join("alias"), &temp.join("cache"), expected()).is_err());
        }
        let root = temp.join("cache");
        let cached = prepare_cache(&source, &root, expected()).unwrap().directory;
        File::options()
            .write(true)
            .open(cached.join(EXE))
            .unwrap()
            .set_modified(SystemTime::now())
            .unwrap();
        assert!(prepare_cache(&source, &root, expected()).is_err());
    }
}
