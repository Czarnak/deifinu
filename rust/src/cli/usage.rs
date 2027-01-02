//! Entry-point responses for help and parse failures. Parsing must never
//! start a worker, resolve a project or run a command to obtain a diagnostic.
use serde_json::json;
use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;

const USAGE: &str = include_str!("usage.txt");
const EOL: &str = if cfg!(windows) { "\r\n" } else { "\n" };

fn usage(mut output: impl Write) -> io::Result<()> {
    // The managed literal uses LF internally. WriteLine adds the platform ending.
    write!(output, "{}{EOL}", USAGE.trim_end_matches('\n'))
}

pub(super) fn help() -> io::Result<ExitCode> {
    usage(io::stdout().lock())?;
    Ok(ExitCode::SUCCESS)
}

pub(super) fn invalid(args: &[OsString]) -> io::Result<ExitCode> {
    let first = args.first().and_then(|v| v.to_str()).unwrap_or_default();
    let second = args.get(1).and_then(|v| v.to_str()).unwrap_or_default();
    let code = ExitCode::from(2);
    let command = match (first, second) {
        ("check" | "diff" | "render", _) => first.to_owned(),
        ("project", "create" | "inspect")
        | ("edit", "apply" | "undo" | "screen-file")
        | ("describe", "item-type")
        | ("tia", "plan" | "verify") => format!("{first} {second}"),
        _ => {
            usage(io::stderr().lock())?;
            if (first, second) == ("vci", "bundle") && args.iter().any(|arg| arg == "--json") {
                let report =
                    json!({"status":"usageError","code":"invalid-arguments","diagnostics":[]});
                write!(io::stdout().lock(), "{report}{EOL}")?;
            }
            return Ok(code);
        }
    };
    let message = match command.as_str() {
        "describe item-type" => "Use describe item-type <VCI-object-type>.".into(),
        "edit screen-file" => "Use edit screen-file <source> --ops <batch.json> (--out <new-directory> | --dry-run).".into(),
        "render" => "Use render <project.deifinu> --screen <name-or-source-path> --out <new-image.png>.".into(),
        "tia plan" => "Use tia plan <project.deifinu> --target-export <folder> --device <path> --out <new-plan.json> [--screen <name-or-source-path>].".into(),
        "tia verify" => "Use tia verify <approved-folder> --target-export <folder> or tia verify <expected.screen.hmi.yml> --actual <fresh.screen.hmi.yml>.".into(),
        _ => format!("Invalid arguments for {command}. See deifinu-cli --help."),
    };
    // The managed commands have three distinct diagnostic record types.
    let diagnostic = match command.as_str() {
        "tia plan" => json!({
            "severity":"error", "code":"invalid_arguments", "message":message, "sourcePath":null
        }),
        "tia verify" => json!({
            "code":"invalid_arguments", "message":message, "screen":null, "sourcePath":null,
            "path":null, "item":null, "property":null, "language":null,
            "expected":null, "actual":null, "severity":"error"
        }),
        _ => json!({
            "severity":"error", "code":"invalid_arguments", "message":message,
            "screen":null, "item":null, "property":null, "value":null, "suggestion":null
        }),
    };
    let mut report = json!({
        "contract":"1.0", "command":command, "ok":false, "changed":[], "hash":null,
        "diagnostics":[diagnostic]
    });
    if command != "edit screen-file" {
        report["data"] = serde_json::Value::Null;
    }
    write!(io::stdout().lock(), "{report}{EOL}")?;
    Ok(code)
}
