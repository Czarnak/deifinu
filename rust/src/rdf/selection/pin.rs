//! Fingerprint the explicit selection before a potentially long Portal
//! attachment. No device metadata is interpreted until the export completes.
use super::*;

const STALE: &str = "The selected inputs changed while reading. Reopen the workspace and select the Saved compile again.";

#[derive(PartialEq)]
enum Selection {
    Saved(PathBuf, Inputs),
    Project(BTreeMap<PathBuf, FileStamp>),
}

pub struct PinnedInput {
    requested: PathBuf,
    selection: Selection,
}

impl PinnedInput {
    pub fn capture(input: &Path) -> Result<Self> {
        let requested = std::path::absolute(input)?;
        let start = Instant::now();
        let selection = if requested
            .file_name()
            .is_some_and(|s| s.eq_ignore_ascii_case("Saved"))
        {
            device_number(&requested)?;
            ensure!(
                requested.join(IDENTIFICATION).is_file(),
                "The selected Saved folder has no HMI identification catalog."
            );
            unlinked(&requested)
                .context("The selected Saved folder must use its direct project path.")?;
            let root = requested.canonicalize()?;
            let inputs = Capture::new(&root, start, ReadMode::Bundle, 0)?.finish()?;
            Selection::Saved(root, inputs)
        } else {
            Selection::Project(project_inputs(&requested, start)?)
        };
        Ok(Self {
            requested,
            selection,
        })
    }

    pub fn verify(&self) -> Result<()> {
        let current = Self::capture(&self.requested).context(STALE)?;
        ensure!(current.selection == self.selection, STALE);
        Ok(())
    }

    /// Validate the location before announcing a selection. The full bind still
    /// verifies the pinned bytes and the device metadata after the export.
    pub fn live_path(&self, project: &Path) -> Result<&Path> {
        let project = std::path::absolute(project)?;
        let parent = project
            .parent()
            .context("Missing project directory.")?
            .canonicalize()?;
        self.selected(&parent)?;
        Ok(&self.requested)
    }

    pub(in crate::rdf) fn selected(&self, project: &Path) -> Result<(&Path, &Inputs)> {
        const DIRECT: &str = "Choose this project's IM/HMI/I/<device>/Saved folder for the selected live HMI device.";
        let Selection::Saved(path, inputs) = &self.selection else {
            anyhow::bail!(DIRECT);
        };
        ensure!(project_folder(path) == Some(project), DIRECT);
        Ok((path, inputs))
    }
}

// A project selection can be fingerprinted for the preflight just as it can
// in the desktop host. It must never implicitly choose a live device.
fn project_inputs(input: &Path, start: Instant) -> Result<BTreeMap<PathBuf, FileStamp>> {
    let project = is_project(input);
    let root = if project {
        input.parent().context("Missing project directory.")?
    } else {
        input
    };
    let directory = root.join("IM/HMI/I");
    ensure!(
        directory.is_dir(),
        "Choose a TIA project or its IM/HMI/I/<device>/Saved folder."
    );
    unlinked(&directory)?;
    let mut files = BTreeMap::new();
    let mut budget = FINGERPRINT_LIMIT;
    if project {
        files.insert(
            input.to_owned(),
            fingerprint(input, true, &mut budget, start, None)?,
        );
    }
    let mut candidates = 0;
    for entry in fs::read_dir(directory)? {
        check(start)?;
        let entry = entry?;
        if !entry.file_name().to_str().is_some_and(is_device) {
            continue;
        }
        let saved = entry.path().join("Saved");
        if !saved.join(IDENTIFICATION).is_file() {
            continue;
        }
        candidates += 1;
        ensure!(
            candidates <= 128,
            "The project has too many Saved HMI devices."
        );
        for name in relative_paths(&saved, start)? {
            ensure!(
                files.len() < FILE_LIMIT,
                "The selected snapshot has too many input files."
            );
            let path = saved.join(name);
            let stamp = fingerprint(&path, false, &mut budget, start, None)?;
            files.insert(path, stamp);
        }
    }
    ensure!(
        candidates > 0,
        "The selected project has no Saved HMI devices."
    );
    Ok(files)
}
