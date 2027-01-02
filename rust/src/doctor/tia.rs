//! Use the same candidate order and assembly identity checks as OpennessDirectory.cs.
use super::{Outcome, message, text};
use anyhow::Result;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[cfg(test)]
mod tests;

const API_VERSION: &str = "21.1.0.0";
const FILES: [&str; 2] = [
    "Siemens.Engineering.Base.dll",
    "Siemens.Engineering.WinCCUnified.dll",
];
const DEFAULT_ROOT: &str = r"C:\Program Files\Siemens\Automation\Portal V21.1";

#[cfg(windows)]
pub(super) use super::assembly::identity;

#[cfg(not(windows))]
pub(super) fn identity(_: &Path) -> Option<String> {
    None
}

pub(super) struct Candidate {
    root: PathBuf,
    api: PathBuf,
}

impl Candidate {
    fn root(root: PathBuf) -> Self {
        Self {
            api: root.join("PublicAPI").join("V21.1").join("net48"),
            root,
        }
    }

    fn api(api: PathBuf) -> Self {
        Self {
            root: api.clone(),
            api,
        }
    }
}

fn clean(value: String) -> Option<PathBuf> {
    let path = value.trim().trim_matches('"').trim();
    (!path.is_empty()).then(|| PathBuf::from(path))
}

#[cfg(windows)]
fn registered() -> impl Iterator<Item = Result<Candidate>> {
    use super::windows::{Hive, registry_string};
    const KEYS: [(&str, &str); 3] = [
        (
            r"SOFTWARE\Siemens\Automation\InstalledApps\Totally Integrated Automation Portal V21.1",
            "INSTALLPATH",
        ),
        (
            r"SOFTWARE\Siemens\Automation\_InstalledSW\TIAP21.1\Global",
            "Path",
        ),
        (
            r"SOFTWARE\Siemens\Automation\Openness\21.1\PublicAPI\21.1.0.0\net48",
            "Siemens.Engineering.Base",
        ),
    ];
    [Hive::Machine64, Hive::Machine32]
        .into_iter()
        .flat_map(|hive| {
            KEYS.into_iter().filter_map(move |(key, name)| {
                let path = registry_string(hive, key, name)
                    .map(|p| p.and_then(clean))
                    .transpose()?;
                Some(match path {
                    Err(error) => Err(error),
                    Ok(path) if name == "Siemens.Engineering.Base" => {
                        let parent = path.parent().filter(|p| !p.as_os_str().is_empty())?;
                        Ok(Candidate::api(parent.to_owned()))
                    }
                    Ok(path) => Ok(Candidate::root(path)),
                })
            })
        })
}

pub(super) fn candidates() -> impl Iterator<Item = Result<Candidate>> {
    let environment = ["TiaPortalV21_1Dir", "TiaPortalV21Dir", "TiaPortalLocation"]
        .into_iter()
        .filter_map(|name| {
            let path = clean(std::env::var(name).ok()?)?;
            Some(Ok(if name == "TiaPortalLocation" {
                Candidate::root(path)
            } else {
                Candidate::api(path)
            }))
        });
    #[cfg(windows)]
    let environment = environment.chain(registered());
    environment.chain(std::iter::once(Ok(Candidate::root(DEFAULT_ROOT.into()))))
}

type ReadIdentity = fn(&Path) -> Option<String>;

fn problems(directory: &Path, read: ReadIdentity) -> Vec<String> {
    let mut issues = Vec::new();
    for file in FILES {
        let path = directory.join(file);
        if !path.is_file() {
            issues.push(format!("{file} is missing"));
            continue;
        }
        let Some(actual) = read(&path) else {
            issues.push(format!("{file} has an unreadable assembly identity"));
            continue;
        };
        let name = file.trim_end_matches(".dll");
        let expected = format!(
            "{name}, Version={API_VERSION}, Culture=neutral, PublicKeyToken=29bfe5fdf4ba5d3b"
        );
        if !actual.eq_ignore_ascii_case(&expected) {
            issues.push(format!("{file} has the assembly identity {actual}"));
        }
    }
    issues
}

pub(super) fn installation(
    inputs: impl IntoIterator<Item = Result<Candidate>>,
    read: ReadIdentity,
) -> Result<Outcome> {
    for entry in inputs {
        let candidate = entry?;
        if candidate.root.is_dir()
            && (candidate.root != candidate.api || problems(&candidate.api, read).is_empty())
        {
            return Ok(Outcome::pass(message(
                "FoundAt",
                &[&candidate.root.to_string_lossy()],
            )));
        }
    }
    Ok(Outcome::fail(
        text("TiaInstallationMissing").into(),
        "TiaInstallationMissingFix",
    ))
}

pub(super) fn assemblies(
    inputs: impl IntoIterator<Item = Result<Candidate>>,
    read: ReadIdentity,
) -> Result<Outcome> {
    let mut seen = HashSet::new();
    let mut closest: Option<(PathBuf, Vec<String>)> = None;
    for entry in inputs {
        let directory = entry?.api;
        if !seen.insert(directory.to_string_lossy().to_lowercase()) {
            continue;
        }
        let issues = problems(&directory, read);
        if issues.is_empty() {
            return Ok(Outcome::pass(message(
                "OpennessFilesAvailable",
                &[&directory.to_string_lossy()],
            )));
        }
        if closest
            .as_ref()
            .is_none_or(|(_, previous)| issues.len() < previous.len())
        {
            closest = Some((directory, issues));
        }
    }
    let (directory, issues) =
        closest.ok_or_else(|| anyhow::anyhow!("No TIA Portal installation paths"))?;
    Ok(Outcome::fail(
        message(
            "OpennessFilesUnexpected",
            &[
                API_VERSION,
                &directory.to_string_lossy(),
                &issues.join(", "),
            ],
        ),
        "OpennessFilesFix",
    ))
}
