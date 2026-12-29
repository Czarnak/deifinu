mod editor;
mod render;

use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand};
use deifinu::{
    bundle::array,
    doctor::doctor,
    registry::Registry,
    vci::{self, Workspace},
    worker,
};
use serde_json::{Value, json};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(Parser)]
#[command(
    name = "deifinu-cli",
    version,
    about = "Inspect, edit and render WinCC Unified screens offline.",
    after_help = "Exit codes: 0 success, 1 operation failed, 2 invalid arguments."
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Check the local editor and optional Windows worker.
    Doctor {
        #[arg(long)]
        json: bool,
    },
    /// Query the isolated Windows Openness worker.
    #[command(subcommand)]
    Worker(Worker),
    /// Read devices or capture a bundle from an open TIA Portal project on Windows.
    #[command(subcommand)]
    Live(Live),
    /// Inspect an exported SIMATIC SD workspace or create a portable bundle.
    #[command(subcommand)]
    Vci(Vci),
    /// Inspect graphics in a compiled WinCC Unified device.
    #[command(subcommand)]
    Graphics(Graphics),
    /// Manage a local registry of decoded faceplates.
    #[command(subcommand)]
    Faceplates(Faceplates),
    #[command(flatten)]
    Editor(editor::EditorCommand),
    #[command(flatten)]
    Render(render::RenderCommand),
}

#[derive(Subcommand)]
enum Vci {
    /// Report counts and diagnostics without changing the workspace.
    Inventory {
        workspace: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Write all screens or a selection and its dependencies to a new path.
    Bundle {
        workspace: PathBuf,
        destination: PathBuf,
        /// Screen name or relative path. Repeat to select multiple screens.
        #[arg(long)]
        screen: Vec<String>,
        /// Omit an automatically selected screen.
        #[arg(long, requires = "screen")]
        exclude: Vec<String>,
        #[arg(long)]
        registry: Option<PathBuf>,
        /// Write a ZIP archive to a new .deifinu file.
        #[arg(long)]
        zip: bool,
        /// Use the VCI files alone, without a Saved compile.
        #[arg(long, conflicts_with = "compiled")]
        vci_only: bool,
        /// Include supported resources from a local I/<id>/Saved compile.
        #[arg(long)]
        compiled: Option<PathBuf>,
        /// Confirm this exact offline pair. Freshness remains unverified.
        #[arg(long, requires = "compiled")]
        confirm_unverified_compiled: bool,
        /// Write one JSON result to stdout. Human diagnostics go to stderr.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum Graphics {
    /// Count images in an IM/HMI/<device>/<instance>/Saved folder.
    Probe { saved: PathBuf },
}

#[derive(Subcommand)]
enum Faceplates {
    /// Inspect a Saved capture and get a review token without writing.
    Inspect {
        registry: PathBuf,
        saved: PathBuf,
        #[arg(long = "type")]
        types: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Add reviewed compiled definitions after rechecking the inputs.
    Register {
        registry: PathBuf,
        saved: PathBuf,
        #[arg(long = "type")]
        types: Vec<String>,
        #[arg(long)]
        review: String,
        #[arg(long)]
        json: bool,
    },
    /// Import the definitions and referenced assets from a decoded capture.
    Add { registry: PathBuf, capture: PathBuf },
    /// Show entries, content hashes and warnings.
    List {
        registry: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Choose a definition for a conflicting contained type.
    Select {
        registry: PathBuf,
        contained_type: String,
        content_hash: String,
    },
}

#[derive(Subcommand)]
enum Worker {
    /// Ask the worker for its version.
    Ping,
    /// List running TIA Portal instances without attaching.
    ListPortals,
}

#[derive(Subcommand)]
enum Live {
    /// Read all screens, tags and scripts, then publish selected screens and their dependencies.
    Capture {
        #[arg(long,value_parser=clap::value_parser!(u32).range(1..=2147483647))]
        pid: u32,
        /// Absolute path of the project already open in this process.
        #[arg(long)]
        project: PathBuf,
        #[arg(long)]
        device: String,
        #[arg(long)]
        software: String,
        /// Optional screen name or path to include. Repeat for multiple roots.
        #[arg(long = "screen")]
        screens: Vec<String>,
        #[arg(long)]
        registry: Option<PathBuf>,
        /// Skip the search for matching compiled faceplates and images in Saved.
        #[arg(long)]
        vci_only: bool,
        /// New .deifinu ZIP file outside the TIA project.
        #[arg(long)]
        output: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Attach read-only and list WinCC Unified devices.
    Devices {
        #[arg(long,value_parser=clap::value_parser!(u32).range(1..=2147483647))]
        pid: u32,
        /// Check the project already open in this process.
        #[arg(long)]
        project: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn run_doctor(json: bool) -> bool {
    let report = doctor();
    let checks = array(&report["checks"]);
    if json {
        println!("{report}");
    } else {
        for check in checks {
            println!(
                "[{}] {}: {}",
                text(&check["status"]).to_ascii_uppercase(),
                text(&check["title"]),
                text(&check["detail"])
            );
            if let Some(fix) = check["fix"].as_str() {
                println!("       Fix: {fix}");
            }
        }
    }
    checks.iter().all(|check| check["status"] != "fail")
}

fn inventory(workspace: &Path, json: bool) -> Result<bool> {
    let report = Workspace::read(workspace)
        .context("Error reading VCI workspace")?
        .inventory();
    let diagnostics = array(&report["diagnostics"]);
    if json {
        println!("{report}");
    } else {
        println!(
            "Workspace language: {}",
            report["language"].as_str().unwrap_or("(unspecified)")
        );
        for (label, key) in [
            ("Devices", "devices"),
            ("Screens", "screens"),
            ("Screen text libraries", "textLibraries"),
            ("Screen font libraries", "fontLibraries"),
            ("Screen event modules", "eventModules"),
            ("Screen trigger modules", "triggerModules"),
            ("Tag tables", "tagTables"),
            ("Global script packages", "globalScripts"),
        ] {
            println!("{label}: {}", report["inventory"][key]);
        }
        for issue in diagnostics {
            eprintln!(
                "Error ({}) in {}: {}",
                text(&issue["code"]),
                text(&issue["path"]),
                text(&issue["message"])
            );
        }
    }
    Ok(diagnostics.is_empty())
}

impl Vci {
    fn run(self) -> Result<bool> {
        match self {
            Self::Inventory { workspace, json } => inventory(&workspace, json),
            Self::Bundle {
                workspace,
                destination,
                screen,
                exclude,
                registry,
                zip,
                compiled,
                confirm_unverified_compiled,
                json,
                ..
            } => {
                let publish = || -> Result<(PathBuf, serde_json::Value)> {
                    let workspace = Workspace::read(&workspace)?;
                    let registry = registry.as_deref().map(Registry::open).transpose()?;
                    let registry = registry.as_ref().map(|r| r as &dyn vci::Registry);
                    let bundle = workspace.build_with_registry(&screen, &exclude, registry)?;
                    let (bundle, report) = if let Some(path) = compiled {
                        deifinu::rdf::Saved::open(&path)?.pair(
                            &workspace,
                            bundle,
                            confirm_unverified_compiled,
                        )?
                    } else {
                        (bundle, serde_json::Value::Null)
                    };
                    Ok((bundle.publish(&destination, zip)?, report))
                };
                match publish() {
                    Ok((path, report)) => {
                        if json {
                            println!(
                                "{}",
                                json!({"status":"success","destination":path,"graphics":report,"diagnostics":[]})
                            );
                        } else {
                            println!("Bundle written to {}", path.display());
                            if report.is_null() {
                                println!("Screen-only bundle. No Saved compile was selected.");
                            } else {
                                println!(
                                    "{} graphics included. User-confirmed pair. Freshness unverified.",
                                    report["written"]
                                );
                            }
                        }
                        Ok(true)
                    }
                    Err(error) => {
                        if json {
                            let failure = if let Some(gaps) =
                                error.downcast_ref::<deifinu::rdf::Incomplete>()
                            {
                                json!({"status":"failure","code":"compiled-dependencies-incomplete","diagnostics":gaps.0})
                            } else {
                                json!({"status":"failure","code":"bundle-failed","diagnostics":[]})
                            };
                            println!("{failure}");
                        }
                        Err(error.context("Error creating VCI bundle"))
                    }
                }
            }
        }
    }
}

impl Faceplates {
    fn run(self) -> Result<bool> {
        match self {
            Self::Inspect {
                registry,
                saved,
                types,
                json,
            } => {
                let store = Registry::open_external(&registry)?;
                let review = store.review_saved(&saved, &types)?;
                if json {
                    let data = json!({"status":"success","review":{"token":review.token(),"definitions":review.candidates(),"diagnostics":review.diagnostics()}});
                    println!("{data}");
                } else {
                    for entry in review.candidates() {
                        println!(
                            "{}  {}",
                            text(&entry["containedType"]),
                            text(&entry["contentHash"])
                        );
                    }
                    for issue in review.diagnostics() {
                        eprintln!("{}", text(&issue["message"]));
                    }
                    println!("Review token  {}", review.token());
                }
                return Ok(!review.candidates().is_empty());
            }
            Self::Register {
                registry,
                saved,
                types,
                review,
                json,
            } => {
                let mut store = Registry::open_external(&registry)?;
                let current = store.review_saved(&saved, &types)?;
                ensure!(
                    review == current.token(),
                    "Review token does not match the capture, type selection or registry."
                );
                let result = store.add_reviewed(&current)?;
                if json {
                    println!("{result}");
                } else {
                    println!("Added {} definitions.", result["added"]);
                }
            }
            Self::Add { registry, capture } => {
                let mut store = Registry::open(&registry)?;
                let result = store.add(&capture)?;
                println!(
                    "Registry {}: {} added, {} already present, {} conflicts.",
                    store.name(),
                    result["added"],
                    result["existing"],
                    result["conflicts"]
                );
                let issues = array(&result["diagnostics"]);
                for issue in issues {
                    eprintln!(
                        "Error in {}: {}",
                        text(&issue["path"]),
                        text(&issue["message"])
                    );
                }
                return Ok(issues.is_empty());
            }
            Self::List { registry, json } => {
                let store = Registry::open(&registry)?;
                let report = store.list();
                if json {
                    println!("{report}");
                } else {
                    let entries = array(&report["entries"]);
                    println!("Registry {}: {} entries.", store.name(), entries.len());
                    for entry in entries {
                        println!(
                            "{}  {}",
                            text(&entry["containedType"]),
                            text(&entry["contentHash"])
                        );
                        for issue in array(&entry["warnings"]) {
                            eprintln!(
                                "Warning [{}] {}: {}",
                                text(&issue["code"]),
                                text(&issue["path"]),
                                text(&issue["message"])
                            );
                        }
                    }
                }
            }
            Self::Select {
                registry,
                contained_type,
                content_hash,
            } => {
                Registry::open(&registry)?.select(&contained_type, &content_hash)?;
                println!("Selected {contained_type} at {content_hash}.");
            }
        }
        Ok(true)
    }
}

impl Command {
    fn run(self) -> Result<bool> {
        match self {
            Self::Doctor { json } => Ok(run_doctor(json)),
            Self::Vci(command) => command.run(),
            Self::Graphics(Graphics::Probe { saved }) => {
                let report =
                    deifinu::rdf::probe(&saved).context("Error probing compiled graphics")?;
                println!("Device: {}", report.device);
                println!(
                    "Compiled at: {}",
                    report.compiled_at.as_deref().unwrap_or("(unknown)")
                );
                println!("Reader: Native RDF");
                println!("Images: {}", report.images);
                println!("Images skipped: {}", report.skipped);
                for issue in report.warnings {
                    eprintln!("Warning: {issue}");
                }
                Ok(true)
            }
            Self::Faceplates(command) => command.run().context("Error managing faceplate registry"),
            Self::Editor(command) => command.run(),
            Self::Render(command) => command.run(),
            Self::Worker(Worker::Ping) => {
                let ping = worker::ping()?;
                let bits = if ping["is64Bit"] == true { 64 } else { 32 };
                println!(
                    "Worker {} (protocol {}), {}, {bits}-bit.",
                    text(&ping["workerVersion"]),
                    text(&ping["protocolVersion"]),
                    text(&ping["framework"])
                );
                Ok(true)
            }
            Self::Worker(Worker::ListPortals) => {
                let report = worker::list_portals()?;
                let portals = array(&report["portals"]);
                if portals.is_empty() {
                    println!("No running TIA Portal was found.");
                }
                for portal in portals {
                    println!(
                        "{}  {}  {}",
                        portal["processId"],
                        text(&portal["mode"]),
                        portal["projectPath"]
                            .as_str()
                            .unwrap_or("(no project open)")
                    );
                }
                Ok(true)
            }
            Self::Live(Live::Capture {
                pid,
                project,
                device,
                software,
                screens,
                registry,
                vci_only,
                output,
                json,
            }) => {
                ensure!(
                    output
                        .extension()
                        .is_some_and(|x| x.eq_ignore_ascii_case("deifinu"))
                        && !output.try_exists()?,
                    "Choose a new .deifinu ZIP destination."
                );
                let registry = registry.as_deref().map(Registry::open).transpose()?;
                if !json {
                    eprintln!(
                        "Reading {device} from TIA Portal {pid}. Respond to any Openness prompt in Portal."
                    );
                }
                let capture = if vci_only {
                    worker::ReadControl::default()
                        .capture_vci_only(pid, &project, &device, &software)
                } else {
                    worker::capture(pid, &project, &device, &software)
                }?;
                let bundle = capture.workspace.build_with_registry(
                    &screens,
                    &[],
                    registry.as_ref().map(|r| r as &dyn vci::Registry),
                )?;
                let report = capture.report;
                let path = bundle.publish(&output, true)?;
                if json {
                    println!("{report}");
                } else {
                    for warning in array(&report["warnings"]) {
                        eprintln!("Warning: {}", text(warning));
                    }
                    if let Some(summary) = worker::compiled_summary(&report) {
                        println!("{summary}");
                    }
                    println!(
                        "Read {} screens. Bundle written to {}",
                        report["screens"],
                        path.display()
                    );
                }
                Ok(true)
            }
            Self::Live(Live::Devices { pid, project, json }) => {
                if !json {
                    println!(
                        "Attaching to TIA Portal {pid}. If TIA Portal asks whether to allow access, answer there."
                    );
                }
                let report = worker::devices(pid, project.as_deref())?;
                if json {
                    println!("{report}");
                } else {
                    println!("Project: {}", text(&report["projectPath"]));
                    for issue in array(&report["warnings"]) {
                        eprintln!("Warning: {}", text(issue));
                    }
                    let devices = array(&report["devices"]);
                    println!("WinCC Unified devices: {}", devices.len());
                    for item in devices {
                        println!(
                            "{}  {}  {}  {} screens",
                            text(&item["deviceName"]),
                            text(&item["softwareName"]),
                            item["typeIdentifier"].as_str().unwrap_or("(type unknown)"),
                            item["screenCount"]
                        );
                    }
                }
                Ok(true)
            }
        }
    }
}

// Preserve structured command contracts even when clap rejects the input
// before dispatch. Human-readable usage stays on stderr.
fn usage_result(args: &[OsString]) {
    let first = args.first().and_then(|v| v.to_str()).unwrap_or_default();
    let second = args.get(1).and_then(|v| v.to_str()).unwrap_or_default();
    let command = match (first, second) {
        ("vci", "bundle") if args.iter().any(|arg| arg == "--json") => {
            println!(
                "{}",
                json!({"status":"usageError","code":"invalid-arguments","diagnostics":[]})
            );
            return;
        }
        ("render" | "check" | "diff", _) => first.to_owned(),
        ("project", "create" | "inspect")
        | ("edit", "apply" | "undo" | "screen-file")
        | ("describe", "item-type")
        | ("tia", "plan" | "verify") => format!("{first} {second}"),
        _ => return,
    };
    println!(
        "{}",
        json!({"contract":"1.0","command":command,"ok":false,"changed":[],"hash":null,
        "diagnostics":[{"severity":"error","code":"invalid_arguments","message":format!("Invalid arguments for {command}. See deifinu-cli --help.")}],"data":null})
    );
}

fn main() -> ExitCode {
    let cli = Cli::try_parse().unwrap_or_else(|error| {
        if error.exit_code() == 2 {
            usage_result(&std::env::args_os().skip(1).collect::<Vec<_>>());
        }
        error.exit()
    });
    match cli.command.run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("Error: {error:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_capture_searches_saved_unless_vci_only_is_requested() {
        let args = [
            "deifinu-cli",
            "live",
            "capture",
            "--pid",
            "17",
            "--project",
            "Demo.ap21_1",
            "--device",
            "Device",
            "--software",
            "Panel",
            "--output",
            "Demo.deifinu",
            "--json",
        ];
        for expected in [false, true] {
            let flags = args.into_iter().chain(expected.then_some("--vci-only"));
            let Command::Live(Live::Capture { vci_only, json, .. }) =
                Cli::try_parse_from(flags).unwrap().command
            else {
                panic!("Expected live capture");
            };
            assert_eq!(vci_only, expected);
            assert!(json);
        }
    }
}
