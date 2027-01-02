mod editor;
mod outputs;
pub mod parser;
#[cfg(windows)]
mod startup;
mod usage;

use anyhow::{Context, Result, ensure};
use deifinu::{
    bundle::array,
    registry::Registry,
    vci::{self, Workspace},
};
use parser::Integration;
use serde_json::{Value, json};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

enum Command {
    Doctor { json: bool },
    Vci(Vci),
    Graphics(Graphics),
    Faceplates(Faceplates),
    Editor(editor::EditorCommand),
    Integration(Integration),
}

enum Vci {
    Inventory {
        workspace: PathBuf,
        json: bool,
    },
    Bundle {
        workspace: PathBuf,
        destination: PathBuf,
        options: parser::BundleOptions,
    },
}

enum Graphics {
    Probe { saved: PathBuf },
}

enum Faceplates {
    Inspect {
        registry: PathBuf,
        saved: PathBuf,
        types: Vec<String>,
        json: bool,
    },
    Register {
        registry: PathBuf,
        saved: PathBuf,
        types: Vec<String>,
        review: String,
        choices: std::collections::BTreeMap<String, String>,
    },
    Add {
        registry: PathBuf,
        capture: PathBuf,
    },
    List {
        registry: PathBuf,
        json: bool,
    },
    Select {
        registry: PathBuf,
        contained_type: String,
        content_hash: String,
    },
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn inventory(workspace: &Path, json: bool) -> Result<bool> {
    let report = Workspace::read(workspace)
        .context("Error reading VCI workspace")?
        .inventory();
    let diagnostics = array(&report["diagnostics"]);
    if json {
        writeln!(std::io::stdout().lock(), "{report}")?;
    } else {
        writeln!(
            std::io::stdout().lock(),
            "Workspace language: {}",
            report["language"].as_str().unwrap_or("(unspecified)")
        )?;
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
            writeln!(
                std::io::stdout().lock(),
                "{label}: {}",
                report["inventory"][key]
            )?;
        }
        for issue in diagnostics {
            writeln!(
                std::io::stderr().lock(),
                "Error ({}) in {}: {}",
                text(&issue["code"]),
                text(&issue["path"]),
                text(&issue["message"])
            )?;
        }
    }
    Ok(diagnostics.is_empty())
}

impl Vci {
    fn run(self, output_check: Result<()>) -> Result<bool> {
        match self {
            Self::Inventory { workspace, json } => inventory(&workspace, json),
            Self::Bundle {
                workspace,
                destination,
                options,
            } => {
                let parser::BundleOptions {
                    screen,
                    exclude,
                    registry,
                    zip,
                    compiled,
                    confirm_unverified_compiled,
                    json,
                    ..
                } = options;
                let publish = || -> Result<(PathBuf, serde_json::Value)> {
                    output_check?;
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
                            writeln!(
                                std::io::stdout().lock(),
                                "{}",
                                json!({"status":"success","destination":path,"graphics":report,"diagnostics":[]})
                            )?;
                        } else {
                            writeln!(
                                std::io::stdout().lock(),
                                "Bundle written to {}",
                                path.display()
                            )?;
                            if report.is_null() {
                                writeln!(
                                    std::io::stdout().lock(),
                                    "Screen-only bundle. No Saved compile was selected."
                                )?;
                            } else {
                                writeln!(
                                    std::io::stdout().lock(),
                                    "{} graphics included. User-confirmed pair. Freshness unverified.",
                                    report["written"]
                                )?;
                            }
                        }
                        Ok(true)
                    }
                    Err(error) => {
                        write!(
                            std::io::stderr().lock(),
                            "Error creating VCI bundle: {error:#}{}",
                            usage::EOL
                        )?;
                        if json {
                            let failure = if let Some(gaps) =
                                error.downcast_ref::<deifinu::rdf::Incomplete>()
                            {
                                json!({"status":"failure","code":"compiled-dependencies-incomplete","diagnostics":gaps.0})
                            } else {
                                json!({"status":"failure","code":"bundle-failed","diagnostics":[]})
                            };
                            write!(std::io::stdout().lock(), "{failure}{}", usage::EOL)?;
                        }
                        Ok(false)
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
                    writeln!(std::io::stdout().lock(), "{data}")?;
                } else {
                    for entry in review.candidates() {
                        writeln!(
                            std::io::stdout().lock(),
                            "{}  {}",
                            text(&entry["containedType"]),
                            text(&entry["contentHash"])
                        )?;
                    }
                    for issue in review.diagnostics() {
                        writeln!(std::io::stderr().lock(), "{}", text(&issue["message"]))?;
                    }
                    writeln!(std::io::stdout().lock(), "Review token  {}", review.token())?;
                }
                return Ok(!review.candidates().is_empty());
            }
            Self::Register {
                registry,
                saved,
                types,
                review,
                choices,
            } => {
                ensure!(
                    choices.is_empty(),
                    "Reviewed conflict selection is unavailable in this candidate."
                );
                let mut store = Registry::open_external(&registry)?;
                let current = store.review_saved(&saved, &types)?;
                ensure!(
                    review == current.token(),
                    "Review token does not match the capture, type selection or registry."
                );
                let result = store.add_reviewed(&current)?;
                writeln!(
                    std::io::stdout().lock(),
                    "Added {} definitions.",
                    result["added"]
                )?;
            }
            Self::Add { registry, capture } => {
                let mut store = Registry::open(&registry)?;
                let result = store.add(&capture)?;
                writeln!(
                    std::io::stdout().lock(),
                    "Registry {}: {} added, {} already present, {} conflicts.",
                    store.name(),
                    result["added"],
                    result["existing"],
                    result["conflicts"]
                )?;
                let issues = array(&result["diagnostics"]);
                for issue in issues {
                    writeln!(
                        std::io::stderr().lock(),
                        "Error in {}: {}",
                        text(&issue["path"]),
                        text(&issue["message"])
                    )?;
                }
                return Ok(issues.is_empty());
            }
            Self::List { registry, json } => {
                let store = Registry::open(&registry)?;
                let report = store.list();
                if json {
                    writeln!(std::io::stdout().lock(), "{report}")?;
                } else {
                    let entries = array(&report["entries"]);
                    writeln!(
                        std::io::stdout().lock(),
                        "Registry {}: {} entries.",
                        store.name(),
                        entries.len()
                    )?;
                    for entry in entries {
                        writeln!(
                            std::io::stdout().lock(),
                            "{}  {}",
                            text(&entry["containedType"]),
                            text(&entry["contentHash"])
                        )?;
                        for issue in array(&entry["warnings"]) {
                            writeln!(
                                std::io::stderr().lock(),
                                "Warning [{}] {}: {}",
                                text(&issue["code"]),
                                text(&issue["path"]),
                                text(&issue["message"])
                            )?;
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
                writeln!(
                    std::io::stdout().lock(),
                    "Selected {contained_type} at {content_hash}."
                )?;
            }
        }
        Ok(true)
    }
}

impl Command {
    fn run(self, data_root: Option<&Path>) -> Result<u8> {
        let output_check = data_root.map_or(Ok(()), |root| self.check_outputs(root));
        let success = match self {
            Self::Doctor { json } => deifinu::doctor::run(json),
            Self::Integration(operation) => return integration(operation, output_check),
            Self::Vci(command) => command.run(output_check),
            Self::Graphics(Graphics::Probe { saved }) => {
                let report =
                    deifinu::rdf::probe(&saved).context("Error probing compiled graphics")?;
                writeln!(std::io::stdout().lock(), "Device: {}", report.device)?;
                writeln!(
                    std::io::stdout().lock(),
                    "Compiled at: {}",
                    report.compiled_at.as_deref().unwrap_or("(unknown)")
                )?;
                writeln!(std::io::stdout().lock(), "Reader: Native RDF")?;
                writeln!(std::io::stdout().lock(), "Images: {}", report.images)?;
                writeln!(
                    std::io::stdout().lock(),
                    "Images skipped: {}",
                    report.skipped
                )?;
                for issue in report.warnings {
                    writeln!(std::io::stderr().lock(), "Warning: {issue}")?;
                }
                Ok(true)
            }
            Self::Faceplates(command) => output_check
                .and_then(|()| command.run())
                .context("Error managing faceplate registry"),
            Self::Editor(command) => command.run(output_check),
        }?;
        Ok(if success { 0 } else { 1 })
    }
}

fn run(data_root: Option<&Path>) -> Result<u8> {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if let [flag] = args.as_slice()
        && (flag == "--help" || flag == "-h" || flag == "help")
    {
        usage::help()?;
        return Ok(0);
    }
    let Some(command) = parser::parse(&args) else {
        usage::invalid(&args)?;
        return Ok(2);
    };
    command.run(data_root)
}

fn integration(command: Integration, output_check: Result<()>) -> Result<u8> {
    if let Err(error) = output_check {
        let report = match command {
            Integration::Bundle { options, .. } => {
                write!(
                    std::io::stderr().lock(),
                    "Error exporting from TIA Portal: {error}{}",
                    usage::EOL
                )?;
                if !options.json {
                    return Ok(1);
                }
                json!({"status":"failure","code":"live-export-failed","diagnostics":[]})
            }
            Integration::Plan { .. } => json!({"contract":"1.0", "command":"tia plan", "ok":false,
                "changed":[], "hash":null, "diagnostics":[{"severity":"error","code":"tia_plan_failed",
                "message":error.to_string(),"sourcePath":null}],"data":null}),
            Integration::Render { .. } => render_error("render_failed", &error.to_string()),
            _ => return Err(error),
        };
        write!(std::io::stdout().lock(), "{report}{}", usage::EOL)?;
        return Ok(1);
    }
    let message = match command {
        Integration::Compile { allow: false, .. } => {
            "Error: compile rewrites the device's compiled output in the project folder. Pass --allow-project-changes to run it."
        }
        Integration::Probe { allow: false, .. } => {
            "Error: probe-defaults creates and deletes a screen, which leaves the project modified. Run it only in a disposable project, and pass --allow-project-changes."
        }
        Integration::Render { .. } => {
            let report = render_error(
                "renderer_unavailable",
                "Run the CLI from a Deifinu installation with the desktop renderer.",
            );
            write!(std::io::stdout().lock(), "{report}{}", usage::EOL)?;
            return Ok(1);
        }
        _ => anyhow::bail!("This operation is unavailable in the offline CLI candidate."),
    };
    write!(std::io::stderr().lock(), "{message}{}", usage::EOL)?;
    Ok(2)
}

fn render_error(code: &str, message: &str) -> Value {
    json!({"contract":"1.0","command":"render","ok":false,
        "changed":[],"hash":null,"diagnostics":[{"severity":"error","code":code,
        "message":message,"screen":null,"item":null,"property":null,"value":null,
        "suggestion":null}],"data":null})
}

fn main() -> ExitCode {
    #[cfg(windows)]
    let session = match startup::Session::enter() {
        Ok(session) => session,
        Err(message) => {
            let _ = writeln!(std::io::stderr().lock(), "{message}\r");
            return ExitCode::FAILURE;
        }
    };
    #[cfg(windows)]
    let data_root = Some(session.data_root.as_path());
    #[cfg(not(windows))]
    let data_root = None;
    let code = run(data_root).unwrap_or_else(|error| {
        let _ = writeln!(std::io::stderr().lock(), "Error: {error:#}");
        1
    });
    #[cfg(windows)]
    session.finish(code);
    code.into()
}
