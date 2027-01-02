//! Project-changing operations have a separate, one-shot approval path.
//! A confirmation is tied to the displayed project and device. An uncertain
//! result never causes another request, including after a worker restart.
mod compile;
mod probe;

use super::{Client, Failure, Session, cancelled, commands};
use crate::{
    parser::{Integration, Target},
    text,
    usage::EOL,
};
use anyhow::{Result, bail};
use serde_json::Value;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};

enum Change {
    Compile { save: bool },
    Probe { destination: PathBuf },
}

struct Approved<'a> {
    pid: u32,
    project: &'a Path,
    device: &'a str,
    station: &'a str,
    software: &'a str,
}

impl Approved<'_> {
    fn check_device(&self, station: &str, software: &str) -> Result<(), Failure> {
        if self.station != station || self.software != software {
            return Err(Failure::protocol(
                "The worker reported a different device. Check the project in TIA Portal before retrying.",
            ));
        }
        Ok(())
    }
}

pub(super) fn run(session: &Session, command: &Integration) -> Result<u8> {
    let probe = matches!(command, Integration::Probe { .. });
    match execute(session, command) {
        Ok(code) => Ok(code),
        Err(error) => {
            let mut err = io::stderr().lock();
            if let Some(worker) = error.downcast_ref::<Failure>() {
                write!(err, "Error ({}): {worker}{EOL}", worker.code)?;
                if probe {
                    write!(
                        err,
                        "If the probe started, check the project for a DeifinuDefaultsProbe screen and close it without saving.{EOL}"
                    )?;
                }
            } else if probe && error.downcast_ref::<probe::Occupied>().is_none() {
                write!(err, "Error probing defaults: {error}{EOL}")?;
            } else {
                write!(err, "Error: {error}{EOL}")?;
            }
            Ok(1)
        }
    }
}

fn execute(session: &Session, command: &Integration) -> Result<u8> {
    let (target, device, change) = match command {
        Integration::Compile {
            target,
            device,
            allow: true,
            save,
        } => (target, device, Change::Compile { save: *save }),
        Integration::Probe {
            target,
            device,
            allow: true,
            output,
        } => (
            target,
            device,
            Change::Probe {
                destination: probe::preflight(output, &session.data_root)?,
            },
        ),
        _ => bail!("Project changes require --allow-project-changes."),
    };
    let mut client = Client::new(session);
    let project = commands::project(&mut client, target)?;
    if !project.is_absolute() {
        return Err(Failure::remote(
            "invalid_request",
            "\"projectPath\" must be the absolute path of the project open in that TIA Portal.",
        )
        .into());
    }
    let path = project
        .to_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Failure::protocol("Invalid TIA project path."))?;
    if path.chars().chain(device.chars()).any(char::is_control) {
        bail!("The project and device must be displayed on a single line.");
    }
    let summary = match &change {
        Change::Compile { save } => {
            let save = if *save {
                " Then it saves the project, unless the compile has errors. It refuses to run if the project already has unsaved changes."
            } else {
                ""
            };
            format!(
                "This compiles {device} in '{path}'. It rewrites the device's compiled output in the project folder.{save}"
            )
        }
        Change::Probe { .. } => format!(
            "This creates a screen in '{path}' on {device}, reads its items and deletes it again. The project stays modified: close it without saving afterwards."
        ),
    };
    if cancelled() || !confirm(&summary, io::stdin().lock(), io::stdout().lock())? || cancelled() {
        write!(
            io::stderr().lock(),
            "Cancelled. The project was not changed.{EOL}"
        )?;
        return Ok(1);
    }
    let pid = target.pid;
    {
        let mut out = io::stdout().lock();
        write!(
            out,
            "Attaching to TIA Portal {pid}. If TIA Portal asks whether to allow access, answer there.{EOL}"
        )?;
        out.flush()?;
    }
    let attached = commands::attach_for_change(&mut client, target, &project)?;
    let approved = validate(target, &project, device, &attached)?;
    match change {
        Change::Compile { save } => {
            // The worker repeats this check against the current project just
            // before compiling. Never send a known-dirty save in the first place.
            if save && attached["isModified"] == true {
                return Err(Failure::remote("project_modified","The project has unsaved changes, so Deifinu will not compile and save it. Save or discard your changes in TIA Portal first, or compile without saving.").into());
            }
            compile::run(&mut client, &approved, save)
        }
        Change::Probe { destination } => {
            probe::run(&mut client, &approved, &destination, &session.data_root)
        }
    }
}

fn validate<'a>(
    target: &Target,
    project: &'a Path,
    device: &'a str,
    attached: &'a Value,
) -> Result<Approved<'a>, Failure> {
    let mut matches = attached["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["deviceName"] == device || d["softwareName"] == device);
    let selected = matches.next().ok_or_else(|| {
        Failure::remote(
            "target_not_found",
            format!("No WinCC Unified device or HMI software named '{device}'."),
        )
    })?;
    let station = text(&selected["deviceName"]);
    let software = text(&selected["softwareName"]);
    if station.trim().is_empty() || software.trim().is_empty() || matches.next().is_some() {
        return Err(Failure::remote(
            "invalid_request",
            "Choose a unique HMI station or software name for this project change.",
        ));
    }
    Ok(Approved {
        pid: target.pid,
        project,
        device,
        station,
        software,
    })
}

fn confirm(what: &str, input: impl BufRead, mut output: impl Write) -> io::Result<bool> {
    write!(output, "{what}{EOL}Type yes to continue: ")?;
    output.flush()?;
    let mut line = Vec::new();
    // Match TextReader.ReadLine even for bare CR. In particular a blank
    // first line must never authorize a "yes" on the following line.
    for byte in input.take(4097).bytes() {
        let byte = byte?;
        if matches!(byte, b'\r' | b'\n') {
            break;
        }
        line.push(byte);
    }
    if line.len() <= 4096 && std::str::from_utf8(&line).is_ok_and(|s| s.trim() == "yes") {
        return Ok(true);
    }
    write!(output, "{EOL}")?;
    Ok(false)
}

fn step(step: &Value, numbered: bool) -> io::Result<()> {
    let Some(message) = step["message"].as_str() else {
        return Ok(());
    };
    let mut out = io::stdout().lock();
    if numbered {
        let done = step["done"].as_i64().unwrap_or(0).saturating_add(1);
        let total = step["total"]
            .as_i64()
            .map(|n| n.to_string())
            .unwrap_or_default();
        write!(out, "  {done}/{total}: {message}{EOL}")?;
    } else {
        write!(out, "  {message}{EOL}")?;
    }
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_a_complete_bounded_first_line_can_authorize_changes() {
        for value in ["yes", " yes \r\n", "yes\nno", "yes\rno\n"] {
            assert!(confirm("test", value.as_bytes(), Vec::new()).unwrap());
        }
        for value in [
            "",
            "yes no",
            "no\nyes",
            " \ryes\n",
            "Yes",
            "y",
            "yes\0",
            &format!("yes{}no", " ".repeat(5000)),
        ] {
            assert!(!confirm("test", value.as_bytes(), Vec::new()).unwrap());
        }
        assert!(!confirm("test", &b"yes\xff"[..], Vec::new()).unwrap());
    }
    #[test]
    fn changes_require_a_unique_attached_station_and_software() {
        let target = Target {
            pid: 42,
            project: None,
        };
        let project = Path::new("Lab.ap21_1");
        let pc = json!({"deviceName":"PC","softwareName":"HMI"});
        for devices in [
            json!([]),
            json!([pc,{"deviceName":"HMI","softwareName":"Other"}]),
            json!([{"deviceName":"","softwareName":"HMI"}]),
        ] {
            assert!(validate(&target, project, "HMI", &json!({"devices":devices})).is_err());
        }
        let attached = json!({"devices":[pc]});
        let approved = validate(&target, project, "HMI", &attached).unwrap();
        assert!(approved.check_device("PC", "HMI").is_ok());
        assert!(approved.check_device("Other", "HMI").is_err());
    }
}
