//! Offline comparison of exported files. The handoff describes what was
//! approved elsewhere. Reading it never approves or imports anything.
mod plan;
mod screens;

use super::{inside, model::AssetStamp, paths, scripts, tags};
use crate::vci::Workspace;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub enum Request {
    Screen { expected: PathBuf, actual: PathBuf },
    Handoff { handoff: PathBuf, export: PathBuf },
}

#[derive(Default)]
struct Comparison {
    hash: Option<String>,
    diagnostics: Vec<Value>,
    data: Value,
}

impl Request {
    pub fn report(&self) -> Value {
        let result = match self {
            Self::Screen { expected, actual } => {
                screens::direct(expected, actual).map(|(summary, diagnostics)| Comparison {
                    diagnostics,
                    data: json!({"screens":[summary]}),
                    ..Comparison::default()
                })
            }
            Self::Handoff { handoff, export } => compare(handoff, export),
        };
        let report = result.unwrap_or_else(|error| Comparison {
            diagnostics: vec![diagnostic(
                "tia_verify_failed",
                error.to_string(),
                None,
                None,
            )],
            ..Comparison::default()
        });
        json!({
            "contract":"1.0", "command":"tia verify", "ok":report.diagnostics.is_empty(),
            "changed":[], "hash":report.hash, "diagnostics":report.diagnostics, "data":report.data
        })
    }
}

fn compare(handoff: &Path, export: &Path) -> Result<Comparison> {
    let handoff = paths::absolute(handoff)?;
    let export = paths::absolute(export)?;
    let separate = |a: &Path, b: &Path| -> Result<()> {
        ensure!(
            !inside(a, b) && !inside(b, a),
            "Use a separate fresh export, outside the approved handoff folder."
        );
        Ok(())
    };
    separate(&handoff, &export)?;
    if handoff.is_dir() && export.is_dir() {
        separate(&handoff.canonicalize()?, &export.canonicalize()?)?;
    }
    let plan = plan::read(&paths::resolve(&handoff, "plan.json")?)?;
    let approved = paths::resolve(&handoff, "approved")?;
    let fresh = Workspace::read(&export)?;
    let device = &plan.device_path;
    let index = screens::Index::new(&fresh, device);
    let mut diagnostics = Vec::new();
    let mut summaries = Vec::new();
    for row in &plan.screens {
        let issues = screens::compare(&approved, row, &index)?;
        summaries.push(
            json!({"name":row.edited.name,"sourcePath":row.edited.source_path,
            "equal":issues.is_empty()}),
        );
        diagnostics.extend(issues);
    }
    let mut assets = Vec::new();
    for row in plan.assets.iter().flatten() {
        let stamp = &row.edited;
        let expected = asset_files(&approved, stamp)?;
        let issues = match stamp.kind.as_str() {
            "tags" => {
                let backup = row
                    .target
                    .as_ref()
                    .map(|target| asset_files(&paths::resolve(&handoff, "backup")?, target))
                    .transpose()?;
                tags::verify::compare(row, &expected, backup.as_ref(), &fresh, device)?
            }
            "script" => scripts::verify::compare(row, &expected, None, &fresh, device)?,
            _ => bail!("The approved plan contains an invalid or duplicate asset."),
        };
        assets.push(json!({"name":stamp.name,"sourcePath":stamp.source_path,
            "kind":stamp.kind,"equal":issues.is_empty()}));
        diagnostics.extend(issues);
    }
    let mut data = json!({"screens":summaries});
    if !assets.is_empty() {
        data["assets"] = Value::Array(assets);
    }
    Ok(Comparison {
        hash: Some(plan.plan_id),
        diagnostics,
        data,
    })
}

fn asset_files(root: &Path, stamp: &AssetStamp) -> Result<Workspace> {
    let workspace =
        Workspace::project_inventory(stamp.files.iter().map(|file| file.path.as_str()), |path| {
            required_bytes(&paths::resolve(root, path)?, Limit::Source)
        })?;
    for file in &stamp.files {
        ensure!(
            workspace.import_file(&file.path).is_some_and(|(bytes, _)| {
                file.sha256
                    .as_ref()
                    .is_some_and(|hash| hash.eq_ignore_ascii_case(&crate::hash::sha256_hex(bytes)))
            }),
            "The handoff package changed or is incomplete at '{}'.",
            file.path
        );
    }
    ensure!(
        workspace.readiness_issues().next().is_none(),
        "The handoff package for '{}' has SIMATIC SD diagnostics.",
        stamp.name
    );
    Ok(workspace)
}

pub(super) fn diagnostic(
    code: &str,
    message: impl Into<String>,
    screen: Option<&str>,
    source: Option<&str>,
) -> Value {
    json!({"code":code, "message":message.into(), "screen":screen, "sourcePath":source,
        "path":null,"item":null,"property":null,"language":null,"expected":null,"actual":null,
        "severity":"error"})
}

enum Limit {
    Plan,
    Source,
}

pub(super) fn decoding_error(bytes: &[u8], invalid: std::str::Utf8Error) -> anyhow::Error {
    let index = invalid.valid_up_to();
    let end = invalid.error_len().map_or(bytes.len(), |len| index + len);
    let bad: String = bytes[index..end]
        .iter()
        .map(|byte| format!("[{byte:02X}]"))
        .collect();
    anyhow::anyhow!(
        "Unable to translate bytes {bad} at index {index} from specified code page to Unicode."
    )
}

fn open(path: &Path, required: bool) -> Result<Option<File>> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    match options.open(path) {
        Ok(file) => {
            let metadata = file.metadata()?;
            paths::check_metadata(&metadata)?;
            ensure!(metadata.is_file(), "Expected a regular handoff file.");
            Ok(Some(file))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if path.parent().is_some_and(|parent| !parent.is_dir()) {
                bail!("Could not find a part of the path '{}'.", path.display());
            }
            ensure!(!required, "Could not find file '{}'.", path.display());
            Ok(None)
        }
        Err(error) => Err(error.into()),
    }
}

fn required_bytes(path: &Path, limit: Limit) -> Result<Vec<u8>> {
    let file = open(path, true)?.context("Missing required handoff file.")?;
    read_bytes(file, path, limit)
}

pub(super) fn read_file(path: &Path, required: bool) -> Result<Option<Vec<u8>>> {
    open(path, required)?
        .map(|file| read_bytes(file, path, Limit::Source))
        .transpose()
}

fn read_bytes(mut file: File, path: &Path, limit: Limit) -> Result<Vec<u8>> {
    let size = file.metadata()?.len();
    match limit {
        Limit::Plan => ensure!(
            (1..=16 * 1024 * 1024).contains(&size),
            "The approved import plan is empty or too large."
        ),
        Limit::Source => ensure!(
            size <= 32 * 1024 * 1024,
            "{} exceeds the 32 MiB editor input limit.",
            path.file_name().unwrap_or_default().to_string_lossy()
        ),
    }
    let mut bytes = vec![0; size as usize];
    file.read_exact(&mut bytes)?;
    ensure!(
        file.read(&mut [0])? == 0,
        "The selected approved import plan has changed."
    );
    Ok(bytes)
}
