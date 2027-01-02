mod editor;
mod faceplates;
mod outputs;
pub mod parser;
mod render;
#[cfg(windows)]
mod startup;
mod usage;
mod vci;
#[cfg(windows)]
mod worker;

use anyhow::Result;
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

struct Host<'a> {
    data_root: Option<&'a Path>,
    #[cfg(windows)]
    session: &'a startup::Session,
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

impl Command {
    fn run(self, host: &Host<'_>) -> Result<u8> {
        let data_root = host.data_root;
        let output_check = data_root.map_or(Ok(()), |root| self.check_outputs(root));
        let success = match self {
            Self::Doctor { json } => deifinu::doctor::run(json),
            Self::Integration(operation) => return integration(operation, output_check, host),
            Self::Vci(command) => command.run(output_check, data_root),
            Self::Graphics(Graphics::Probe { saved }) => vci::probe(&saved),
            Self::Faceplates(command) => command.run(output_check),
            Self::Editor(command) => command.run(output_check),
        }?;
        Ok(if success { 0 } else { 1 })
    }
}

fn run(host: &Host<'_>) -> Result<u8> {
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
    command.run(host)
}

fn integration(command: Integration, output_check: Result<()>, host: &Host<'_>) -> Result<u8> {
    if let Err(error) = output_check {
        let report = match command {
            Integration::Probe { .. } => {
                write!(
                    std::io::stderr().lock(),
                    "Error probing defaults: {error}{}",
                    usage::EOL
                )?;
                return Ok(1);
            }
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
        #[cfg(windows)]
        Integration::Ping
        | Integration::Portals
        | Integration::Devices { .. }
        | Integration::Compile { allow: true, .. }
        | Integration::Probe { allow: true, .. }
        | Integration::Bundle { .. } => {
            return worker::run(host.session, &command);
        }
        Integration::Compile { allow: false, .. } => {
            "Error: compile rewrites the device's compiled output in the project folder. Pass --allow-project-changes to run it."
        }
        Integration::Probe { allow: false, .. } => {
            "Error: probe-defaults creates and deletes a screen, which leaves the project modified. Run it only in a disposable project, and pass --allow-project-changes."
        }
        Integration::Verify(request) => {
            let report = request.report();
            write!(std::io::stdout().lock(), "{report}{}", usage::EOL)?;
            return Ok(u8::from(report["ok"] != true));
        }
        Integration::Plan {
            project,
            export,
            device,
            output,
            screens,
        } => {
            let report = outputs::with_output_parent(&output, |output| {
                deifinu::editor::import::write_plan(&project, &export, &device, &screens, output)
            })
            .unwrap_or_else(|error| {
                let code = match deifinu::editor::error_code(&error) {
                    "file_error" | "invalid_json" | "invalid_encoding" => "tia_plan_failed",
                    code => code,
                };
                json!({"contract":"1.0","command":"tia plan","ok":false,
                    "changed":[],"hash":null,"diagnostics":[{"severity":"error","code":code,
                    "message":error.to_string(),"sourcePath":null}],"data":null})
            });
            if write!(std::io::stdout().lock(), "{report}{}", usage::EOL).is_err() {
                if let Some(path) = report["changed"][0].as_str() {
                    let _ = write!(
                        std::io::stderr().lock(),
                        "Could not write the JSON result. The review plan was written to '{path}'.{}",
                        usage::EOL
                    );
                }
                return Ok(1);
            }
            return Ok(u8::from(report["ok"] != true));
        }
        Integration::Render {
            project,
            screen,
            output,
        } => {
            let report = render::run(&project, &screen, &output, host.data_root);
            write!(std::io::stdout().lock(), "{report}{}", usage::EOL)?;
            return Ok(u8::from(report["ok"] != true));
        }
        #[cfg(not(windows))]
        _ => anyhow::bail!("This operation requires Windows."),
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
    let host = Host {
        data_root,
        #[cfg(windows)]
        session: &session,
    };
    let code = run(&host).unwrap_or_else(|error| {
        let _ = writeln!(std::io::stderr().lock(), "Error: {error:#}");
        1
    });
    #[cfg(windows)]
    session.finish(code);
    code.into()
}
