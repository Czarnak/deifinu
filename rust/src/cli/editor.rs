//! Offline editing commands use contract 1.0 JSON on stdout.
use anyhow::{Context, Result, ensure};
use clap::Subcommand;
use deifinu::{
    batch::{self, Plan},
    bundle::array,
    editor::{self, Project},
    edits, link,
};
use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};

const SUFFIX: &str = ".screen.hmi.yml";

#[derive(Subcommand)]
pub enum EditorCommand {
    /// Create or inspect a local editable project.
    #[command(subcommand)]
    Project(ProjectCommand),
    /// Edit an offline project or a standalone screen package.
    #[command(subcommand)]
    Edit(EditCommand),
    /// Compare retained source files with the original TIA baseline.
    Diff {
        project: PathBuf,
        #[arg(long)]
        screen: Option<String>,
    },
    /// Check a project or a single screen before import.
    Check {
        path: PathBuf,
        #[arg(long)]
        screen: Option<String>,
    },
    /// Show supported properties and events.
    #[command(subcommand)]
    Describe(DescribeCommand),
    /// Compare a project or single screen with exported files offline.
    #[command(subcommand)]
    Tia(TiaCommand),
}

#[derive(Subcommand)]
pub enum ProjectCommand {
    /// Create a new .deifinu directory, optionally from a bundle or VCI folder.
    Create {
        project: PathBuf,
        #[arg(long)]
        from: Option<PathBuf>,
    },
    /// List screens, items, captured resources, and package hashes.
    Inspect {
        project: PathBuf,
        #[arg(long)]
        screen: Option<String>,
        #[arg(long,value_parser=["screens","objects","tags","faceplates","scripts","lists","graphics"])]
        kind: Option<String>,
    },
}

#[derive(Subcommand)]
pub enum EditCommand {
    /// Apply one batch atomically, or preview it without saving.
    Apply {
        project: PathBuf,
        #[arg(long)]
        ops: PathBuf,
        #[arg(long)]
        dry_run: bool,
        /// Send once to a compatible Rust editor via DEIFINU_LIVE_LINK. Never save.
        /// The Windows .NET desktop uses a different protocol.
        #[arg(long)]
        live: bool,
    },
    /// Restore the previous batch if its files have not since changed.
    Undo { project: PathBuf },
    /// Preview or write an edited copy in a new directory.
    ScreenFile {
        source: PathBuf,
        #[arg(long)]
        ops: PathBuf,
        #[arg(long, required_unless_present = "dry_run", conflicts_with = "dry_run")]
        out: Option<PathBuf>,
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Subcommand)]
pub enum DescribeCommand {
    ItemType { item_type: String },
}

#[derive(Subcommand)]
pub enum TiaCommand {
    /// Compare saved screen packages with a fresh VCI export. Advisory only.
    Readiness {
        project: PathBuf,
        #[arg(long)]
        workspace: PathBuf,
        /// Device path in the VCI workspace, including PC software where applicable.
        #[arg(long)]
        device: String,
    },
    Verify {
        expected: PathBuf,
        #[arg(long)]
        actual: PathBuf,
    },
}

#[derive(Default)]
struct Report {
    diagnostics: Vec<Value>,
    data: Value,
    changed: Vec<String>,
    hash: Option<String>,
}

impl Report {
    fn failure(code: &str, message: &str) -> Self {
        Self {
            diagnostics: vec![json!({"code":code,"severity":"error","message":message})],
            ..Self::default()
        }
    }

    fn from_plan(
        plan: Plan,
        project: Option<&Project>,
        dry_run: bool,
        ops: &Value,
    ) -> Result<Self> {
        let mut report = Self {
            hash: plan.hash.clone(),
            ..Self::default()
        };
        if plan.success() {
            if let Some(project) = project {
                report.changed = plan.paths().into_iter().map(str::to_owned).collect();
                report.data = json!({"dryRun":dry_run});
                if matches!(
                    ops["operations"][0]["op"].as_str(),
                    Some("createScreen" | "copyScreen" | "renameScreen" | "deleteScreen")
                ) {
                    report.data["sourcePath"] = json!(plan.source_path);
                } else if let Some(screen) =
                    ops["screen"].as_str().and_then(|s| project.screen(s).ok())
                {
                    let stem = screen.source_path.trim_end_matches(SUFFIX);
                    let prefix = format!("source/{stem}.screen.");
                    report.data["requiresScreenReplacement"] = json!(
                        !screen.draft && report.changed.iter().any(|p| p.starts_with(&prefix))
                    );
                }
                if !dry_run && !plan.changes.is_empty() {
                    project.save(plan.changes)?;
                }
            } else {
                report.changed = plan.changes.into_keys().collect();
            }
            // The CLI reports edits in bridge order, which differs from fingerprint order.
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
            if let Some(preview) = plan.series_preview {
                report.data["seriesPreview"] = preview;
            }
        }
        report.diagnostics = plan.diagnostics;
        Ok(report)
    }
}

fn batch_json(path: &Path) -> Result<Value> {
    let bytes = batch::read(path)?;
    Ok(serde_json::from_slice(
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
    )?)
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
    pub fn run(self) -> Result<bool> {
        let command = match &self {
            Self::Project(ProjectCommand::Create { .. }) => "project create",
            Self::Project(ProjectCommand::Inspect { .. }) => "project inspect",
            Self::Edit(EditCommand::Apply { .. }) => "edit apply",
            Self::Edit(EditCommand::Undo { .. }) => "edit undo",
            Self::Edit(EditCommand::ScreenFile { .. }) => "edit screen-file",
            Self::Diff { .. } => "diff",
            Self::Check { .. } => "check",
            Self::Describe(_) => "describe item-type",
            Self::Tia(TiaCommand::Readiness { .. }) => "tia readiness",
            Self::Tia(TiaCommand::Verify { .. }) => "tia verify",
        };
        let report = self.execute().unwrap_or_else(|error| {
            let code = if command == "tia verify" {
                "tia_verify_failed"
            } else {
                editor::error_code(&error)
            };
            Report::failure(code, &format!("{error:#}"))
        });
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
        writeln!(std::io::stdout().lock(), "{response}")
            .context("Could not write JSON result. Inspect saved files before retrying.")?;
        Ok(ok)
    }

    fn execute(self) -> Result<Report> {
        let mut report = Report::default();
        match self {
            Self::Project(ProjectCommand::Create { project, from }) => {
                editor::create(&project, from.as_deref())?;
                let project = Project::open(&project)?;
                report.data = json!({"path":project.root(),"name":project.name(),"screens":project.screens().len()});
            }
            Self::Project(ProjectCommand::Inspect {
                project,
                screen,
                kind,
            }) => {
                report.data =
                    Project::open(&project)?.inspect(screen.as_deref(), kind.as_deref())?;
            }
            Self::Diff { project, screen } => {
                let files = Project::open(&project)?.diff(screen.as_deref())?;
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
                    Project::open(&path)?.check(screen.as_deref())?
                };
            }
            Self::Edit(EditCommand::Undo { project }) => {
                report.changed = editor::undo(&project)?
                    .into_iter()
                    .filter(|p| p.starts_with("source/"))
                    .collect();
            }
            Self::Edit(EditCommand::Apply {
                project,
                ops,
                dry_run,
                live,
            }) => {
                if live {
                    let metadata = std::fs::symlink_metadata(&ops)?;
                    if !metadata.is_file() || metadata.len() > link::MAX_BYTES as u64 {
                        return Ok(Report::failure(
                            "invalid_batch",
                            "Supply a regular JSON file up to 1 MiB.",
                        ));
                    }
                    let request = link::Request {
                        batch: batch_json(&ops)?,
                        dry_run,
                    };
                    if !request.valid() || serde_json::to_vec(&request)?.len() > link::MAX_BYTES {
                        return Ok(Report::failure(
                            "invalid_batch",
                            "Supply up to 1024 operations, an optional 64-digit expectHash and at most 1 MiB of JSON.",
                        ));
                    }
                    return Ok(match link::send(&project, request) {
                        Ok(reply) => Report {
                            diagnostics: reply.diagnostics,
                            data: reply.data,
                            changed: reply.changed,
                            hash: reply.hash,
                        },
                        Err(_) => Report::failure(
                            "live_link_unavailable",
                            "No verified reply. Check the open draft and DEIFINU_LIVE_LINK before retrying. No disk edit was attempted.",
                        ),
                    });
                }
                let project = Project::open(&project)?;
                let ops = batch_json(&ops)?;
                if !valid_batch(&ops) {
                    return Ok(Report::failure(
                        "invalid_batch",
                        "Supply an operations array and optionally a 64-digit hexadecimal expectHash.",
                    ));
                }
                return Report::from_plan(
                    batch::apply(&project, &ops)?,
                    Some(&project),
                    dry_run,
                    &ops,
                );
            }
            Self::Edit(EditCommand::ScreenFile {
                source,
                ops,
                out,
                dry_run,
            }) => {
                let ops = batch_json(&ops)?;
                if !valid_batch(&ops) || ops["screen"].as_str().is_none_or(|s| s.trim().is_empty())
                {
                    return Ok(Report::failure(
                        "invalid_batch",
                        "Supply a screen name, an operations array and optionally a 64-digit hexadecimal expectHash.",
                    ));
                }
                if !source
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with(SUFFIX)
                {
                    return Ok(Report::failure(
                        "invalid_screen_file",
                        "Choose a .screen.hmi.yml file.",
                    ));
                }
                return Report::from_plan(
                    batch::screen_file(&source, &ops, out.as_deref())?,
                    None,
                    dry_run,
                    &ops,
                );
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
            Self::Tia(TiaCommand::Readiness {
                project,
                workspace,
                device,
            }) => {
                let current = Project::open(&project)?;
                let target = deifinu::vci::Workspace::read(&workspace)?;
                report.data = current.readiness(&target, &device)?;
                if !array(&report.data["diagnostics"]).is_empty()
                    || array(&report.data["screens"])
                        .iter()
                        .any(|entry| entry["status"] == "blocked")
                {
                    report.diagnostics.push(json!({"code":"comparison_blocked","severity":"error","message":"Review the reported differences and blocked screens. No import was performed."}));
                }
            }
            Self::Tia(TiaCommand::Verify { expected, actual }) => {
                return verify(&expected, &actual);
            }
        }
        Ok(report)
    }
}

fn check_screen(path: &Path, screen: Option<&str>) -> Result<Vec<Value>> {
    let path = std::path::absolute(path)?;
    let mut retained = Vec::new();
    for item in std::fs::read_dir(path.parent().context("Missing screen directory.")?)? {
        let item = item?;
        if item.file_type()?.is_file() {
            retained.push(item.file_name().to_string_lossy().into_owned());
        }
    }
    let bytes = batch::read(&path)?;
    let source = std::str::from_utf8(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))?;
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
