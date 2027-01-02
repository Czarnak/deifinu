//! Offline editing commands use contract 1.0 JSON on stdout.
use super::usage::EOL;
use anyhow::{Context, Result, ensure};
use deifinu::{
    batch::{self, Plan},
    bundle::array,
    editor::{self, Project, ProjectEdit},
    edits,
};
use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};

const SUFFIX: &str = ".screen.hmi.yml";
const PROJECT_UPDATED: &str = "The project was updated. Inspect the saved files before retrying.";

pub enum EditorCommand {
    /// Create or inspect a local editable project.
    Project(ProjectCommand),
    /// Edit an offline project or a standalone screen package.
    Edit(EditCommand),
    /// Compare retained source files with the original TIA baseline.
    Diff {
        project: PathBuf,
        screen: Option<String>,
    },
    /// Check a project or a single screen before import.
    Check {
        path: PathBuf,
        screen: Option<String>,
    },
    /// Show supported properties and events.
    Describe(DescribeCommand),
    /// Compare a project or single screen with exported files offline.
    Tia(TiaCommand),
}

pub enum ProjectCommand {
    /// Create a new .deifinu directory, optionally from a bundle or VCI folder.
    Create {
        project: PathBuf,
        from: Option<PathBuf>,
    },
    /// List screens, items, captured resources, and package hashes.
    Inspect {
        project: PathBuf,
        screen: Option<String>,
        kind: Option<String>,
    },
}

pub enum EditCommand {
    /// Apply one batch atomically, or preview it without saving.
    Apply {
        project: PathBuf,
        ops: PathBuf,
        dry_run: bool,
    },
    /// Restore the previous batch if its files have not since changed.
    Undo { project: PathBuf },
    /// Preview or write an edited copy in a new directory.
    ScreenFile {
        source: PathBuf,
        ops: PathBuf,
        out: Option<PathBuf>,
        dry_run: bool,
    },
}

pub enum DescribeCommand {
    ItemType { item_type: String },
}

pub enum TiaCommand {
    Verify { expected: PathBuf, actual: PathBuf },
}

#[derive(Default)]
struct Report {
    diagnostics: Vec<Value>,
    data: Value,
    changed: Vec<String>,
    hash: Option<String>,
    recovery: Option<&'static str>,
}

impl Report {
    fn failure(code: &str, message: &str) -> Self {
        Self {
            diagnostics: vec![json!({"severity":"error","code":code,"message":message,
                "screen":null,"item":null,"property":null,"value":null,"suggestion":null})],
            ..Self::default()
        }
    }

    fn error(command: &str, error: &anyhow::Error, hash: Option<String>) -> Self {
        let code = if command == "tia verify" {
            "tia_verify_failed"
        } else {
            editor::error_code(error)
        };
        let message = match code {
            "invalid_json" if command == "edit screen-file" => {
                "Could not read the edit batch or the editor response as JSON.".to_owned()
            }
            "invalid_json" => "Could not read the edit batch or project data as JSON.".to_owned(),
            "invalid_encoding" => "Editor inputs must be valid UTF-8.".to_owned(),
            _ => format!("{error:#}"),
        };
        Self {
            hash,
            ..Self::failure(code, &message)
        }
    }

    fn from_plan(
        mut plan: Plan,
        transaction: Option<ProjectEdit>,
        dry_run: bool,
        ops: &Value,
    ) -> Result<Self> {
        let mut report = Self {
            hash: plan.hash.clone(),
            ..Self::default()
        };
        if plan.success() {
            if let Some(transaction) = transaction {
                let project = transaction.project();
                report.changed = plan.paths().into_iter().map(str::to_owned).collect();
                report.data = json!({"dryRun":dry_run});
                if matches!(
                    ops["operations"][0]["op"].as_str(),
                    Some("createScreen" | "copyScreen" | "renameScreen" | "deleteScreen")
                ) {
                    report.data["sourcePath"] = json!(plan.source_path);
                } else if plan.original_hash.is_some() {
                    let screen =
                        project.screen(ops["screen"].as_str().context("Missing screen name.")?)?;
                    report.data["requiresScreenReplacement"] = json!(
                        !screen.draft && report.changed.iter().any(|path| screen.contains(path))
                    );
                }
                if !dry_run && !plan.changes.is_empty() {
                    if let Err(error) = transaction.commit(&mut plan) {
                        return Ok(Self::error(
                            "edit apply",
                            &error,
                            plan.original_hash.or(plan.hash),
                        ));
                    }
                    report.recovery = Some(PROJECT_UPDATED);
                }
            } else {
                report.changed = plan.changes.into_keys().collect();
                // ScreenPackage.WithEdits reports event changes before font
                // changes. The fingerprint and publication use another order.
                report.changed.sort_by_cached_key(|name| {
                    let name = name.to_ascii_lowercase();
                    [
                        SUFFIX,
                        ".screen.textlibrary.hmi.yml",
                        ".screen.virtualeventmodule.hmi.js",
                        ".screen.fontlibrary.hmi.yml",
                        ".screen.virtualtriggermodule.hmi.js",
                    ]
                    .iter()
                    .position(|suffix| name.ends_with(suffix))
                    .unwrap_or(5)
                });
                if !dry_run {
                    report.recovery = Some(
                        "The edited copy was published. Inspect the destination before retrying.",
                    );
                }
            }
            if let Some(preview) = plan.series_preview.filter(|v| !array(v).is_empty()) {
                report.data["seriesPreview"] = preview;
            }
        }
        report.diagnostics = plan.diagnostics;
        Ok(report)
    }
}

// EditorDiagnostic is shared by project commands, checks and standalone
// screen edits. Include optional fields even when a planner leaves them out.
fn editor_diagnostic(issue: &Value) -> Value {
    json!({
        "severity":issue["severity"],"code":issue["code"],"message":issue["message"],
        "screen":issue["screen"],"item":issue["item"],"property":issue["property"],
        "value":issue["value"],"suggestion":issue["suggestion"]
    })
}

fn batch_json(path: &Path) -> Result<Value> {
    let bytes = batch::read(path)?;
    let text = std::str::from_utf8(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))?;
    Ok(serde_json::from_str(text)?)
}

fn valid_batch(ops: &Value) -> bool {
    ops["operations"].is_array()
        && ops.get("expectHash").is_none_or(|value| {
            value
                .as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        })
}

impl EditorCommand {
    pub fn run(self, output_check: Result<()>) -> Result<bool> {
        let command = match &self {
            Self::Project(ProjectCommand::Create { .. }) => "project create",
            Self::Project(ProjectCommand::Inspect { .. }) => "project inspect",
            Self::Edit(EditCommand::Apply { .. }) => "edit apply",
            Self::Edit(EditCommand::Undo { .. }) => "edit undo",
            Self::Edit(EditCommand::ScreenFile { .. }) => "edit screen-file",
            Self::Diff { .. } => "diff",
            Self::Check { .. } => "check",
            Self::Describe(_) => "describe item-type",
            Self::Tia(TiaCommand::Verify { .. }) => "tia verify",
        };
        let mut report = self
            .execute(output_check)
            .unwrap_or_else(|error| Report::error(command, &error, None));
        if command != "tia verify" {
            report.diagnostics = report.diagnostics.iter().map(editor_diagnostic).collect();
        }
        let ok = if command == "tia verify" {
            report.diagnostics.is_empty()
        } else {
            report.diagnostics.iter().all(|d| d["severity"] != "error")
        };
        let mut response = json!({
            "contract":"1.0","command":command,"ok":ok,"changed":report.changed,
            "hash":report.hash,"diagnostics":report.diagnostics
        });
        if command != "edit screen-file" || !report.data.is_null() {
            response["data"] = report.data;
        }
        if write!(std::io::stdout().lock(), "{response}{EOL}").is_err() {
            // A pipe may already contain part of the JSON. Do not retry it.
            let recovery = report
                .recovery
                .map_or_else(String::new, |hint| format!(" {hint}"));
            let _ = write!(
                std::io::stderr().lock(),
                "Deifinu could not write the JSON result.{recovery}{EOL}"
            );
            return Ok(false);
        }
        Ok(ok)
    }

    fn execute(self, output_check: Result<()>) -> Result<Report> {
        let mut report = Report::default();
        match self {
            Self::Project(ProjectCommand::Create { project, from }) => {
                output_check?;
                report.data = editor::create_report(&project, from.as_deref())?;
                report.recovery = Some(PROJECT_UPDATED);
            }
            Self::Project(ProjectCommand::Inspect {
                project,
                screen,
                kind,
            }) => {
                report.data = Project::inspect_at(&project, screen.as_deref(), kind.as_deref())?;
            }
            Self::Diff { project, screen } => {
                let files = Project::diff_at(&project, screen.as_deref())?;
                report.changed = files
                    .iter()
                    .filter_map(|f| f["path"].as_str().map(str::to_owned))
                    .collect();
                report.data = json!({"files":files});
            }
            Self::Check { path, screen } => {
                report.diagnostics = if path
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with(SUFFIX)
                {
                    check_screen(&path, screen.as_deref())?
                } else {
                    Project::check_at(&path, screen.as_deref())?
                };
            }
            Self::Edit(EditCommand::Undo { project }) => {
                report.changed = editor::undo(&project)?
                    .into_iter()
                    .filter(|p| p.starts_with("source/"))
                    .collect();
                report.recovery = Some(PROJECT_UPDATED);
            }
            Self::Edit(EditCommand::Apply {
                project,
                ops,
                dry_run,
            }) => {
                let transaction = ProjectEdit::open(&project)?;
                let ops = batch_json(&ops)?;
                if !valid_batch(&ops) {
                    return Ok(Report::failure(
                        "invalid_batch",
                        "Supply an operations array and optionally a 64-digit hexadecimal expectHash.",
                    ));
                }
                let plan = match batch::apply_cli(transaction.project(), &ops) {
                    Ok(plan) => plan,
                    Err(failure) => {
                        return Ok(Report::error(
                            "edit apply",
                            &failure.error,
                            failure.original_hash,
                        ));
                    }
                };
                return Report::from_plan(plan, Some(transaction), dry_run, &ops);
            }
            Self::Edit(EditCommand::ScreenFile {
                source,
                ops,
                out,
                dry_run,
            }) => {
                return screen_file(&source, &ops, out.as_deref(), dry_run, output_check);
            }
            Self::Describe(DescribeCommand::ItemType { item_type }) => {
                report.data = edits::catalogue(&item_type).cloned().unwrap_or_default();
                if report.data.is_null() {
                    return Ok(Report::failure(
                        "unknown_item_type",
                        "Choose a VCI object type from the catalogue, such as HmiButton.",
                    ));
                }
            }
            Self::Tia(TiaCommand::Verify { expected, actual }) => {
                return verify(&expected, &actual);
            }
        }
        Ok(report)
    }
}

fn screen_file(
    source: &Path,
    batch_path: &Path,
    out: Option<&Path>,
    dry_run: bool,
    output_check: Result<()>,
) -> Result<Report> {
    if !source
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(SUFFIX)
    {
        return Ok(Report::failure(
            "invalid_screen_file",
            "Choose a .screen.hmi.yml file exported by TIA Portal.",
        ));
    }
    let package = batch::Package::open(source)?;
    let apply = || -> Result<Report> {
        let ops = batch_json(batch_path)?;
        if !valid_batch(&ops) || ops["screen"].as_str().is_none_or(|s| s.trim().is_empty()) {
            let mut failed = Report::failure(
                "invalid_batch",
                "Supply a screen name, an operations array, and optionally a 64-digit hexadecimal expectHash.",
            );
            failed.hash = Some(package.fingerprint()?);
            return Ok(failed);
        }
        // A stale or invalid edit takes precedence over an invalid destination.
        let plan = package.edit(&ops, if output_check.is_ok() { out } else { None })?;
        if plan.success() {
            output_check?;
        }
        Report::from_plan(plan, None, dry_run, &ops)
    };
    match apply() {
        Ok(report) => Ok(report),
        Err(error) => Ok(Report::error(
            "edit screen-file",
            &error,
            Some(package.fingerprint()?),
        )),
    }
}

fn check_screen(path: &Path, screen: Option<&str>) -> Result<Vec<Value>> {
    let path = std::path::absolute(path)?;
    let bytes = batch::read(&path)?;
    let source = std::str::from_utf8(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))?;
    let mut retained = Vec::new();
    for item in std::fs::read_dir(path.parent().context("Missing screen directory.")?)? {
        let item = item?;
        if item.file_type()?.is_file() {
            retained.push(item.file_name().to_string_lossy().into_owned());
        }
    }
    let request = json!([{"kind":"screen","files":{"source":source},"options":{"screen":screen,"retainedFiles":retained}}]);
    let response = edits::check_import(&request)?;
    Ok(response[0]
        .as_array()
        .context("Invalid import diagnostics.")?
        .clone())
}

fn verify(expected: &Path, actual: &Path) -> Result<Report> {
    let mut remaining = 64 * 1024 * 1024usize;
    let mut package = |path: &Path, required: bool| -> Result<Value> {
        let stem = batch::screen_stem(
            path.file_name()
                .and_then(|s| s.to_str())
                .context("Missing screen name")?,
        )?;
        if !required && !path.try_exists()? {
            return Ok(Value::Null);
        }
        let mut files = batch::screen_files(path)?;
        for value in files
            .as_object()
            .context("Invalid screen package.")?
            .values()
        {
            remaining = remaining
                .checked_sub(value.as_str().map_or(0, str::len))
                .context("Screen comparison exceeds 64 MiB.")?;
        }
        files["sourceStem"] = json!(stem);
        Ok(files)
    };
    let request = json!({"expected":package(expected,true)?,"actual":package(actual,false)?});
    let result = edits::verify_screen(&request)?;
    let source = expected.file_name().and_then(|s| s.to_str());
    let name = &result["screen"];
    let mut diagnostics = array(&result["differences"]).to_vec();
    ensure!(
        result["differences"].is_array()
            && result["equal"] == diagnostics.is_empty()
            && (!diagnostics.is_empty() || name.as_str().is_some_and(|s| !s.trim().is_empty()))
            && diagnostics.iter().all(|d| ["code", "message"]
                .iter()
                .all(|key| d[*key].as_str().is_some_and(|s| !s.trim().is_empty()))),
        "Invalid screen comparison."
    );
    for issue in &mut diagnostics {
        issue["screen"] = name.clone();
        issue["sourcePath"] = json!(source);
    }
    Ok(Report {
        diagnostics,
        data: json!({"screens":[{"name":name,"sourcePath":source,"equal":result["equal"]}]}),
        ..Report::default()
    })
}
