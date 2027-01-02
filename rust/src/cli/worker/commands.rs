//! Read-only worker commands and the shared Portal selection and attachment steps.
use super::{Client, Failure};
use crate::parser::{Integration, Target};
use crate::usage::EOL;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ping {
    protocol_version: String,
    worker_version: String,
    framework: String,
    #[serde(rename = "is64Bit")]
    is_64_bit: bool,
}

#[derive(Deserialize)]
struct PortalList {
    portals: Vec<Portal>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Portal {
    process_id: i32,
    project_path: Option<String>,
    #[serde(default)]
    mode: String,
}

// Keep the public field order and defaults of the managed CLI. The internal
// worker attachment ID and extra worker fields must never reach stdout.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    process_id: i32,
    project_path: String,
    #[serde(default)]
    is_modified: bool,
    #[serde(default)]
    devices: Vec<Device>,
    #[serde(default)]
    warnings: Vec<String>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Device {
    device_name: String,
    software_name: String,
    type_identifier: Option<String>,
    is_pc_station: bool,
    screen_count: i32,
}

pub(super) fn run(client: &mut Client, command: &Integration) -> anyhow::Result<()> {
    match command {
        Integration::Ping => ping(&mut io::stdout().lock(), client.send("ping", Value::Null)?),
        Integration::Portals => list(
            &mut io::stdout().lock(),
            client.send("listPortals", Value::Null)?,
        ),
        Integration::Devices { target, json } => {
            let path = project(client, target)?;
            devices(
                &mut io::stdout().lock(),
                &mut io::stderr().lock(),
                target.pid,
                *json,
                || attach(client, target, &path),
            )
        }
        _ => anyhow::bail!("Expected a read-only worker command."),
    }
}

pub(super) fn decode<T: DeserializeOwned>(result: Value, contract: &str) -> Result<T, Failure> {
    if !result.is_object() {
        return Err(Failure::protocol("The result is not a JSON object."));
    }
    serde_json::from_value(result).map_err(|_| {
        Failure::protocol(format!(
            "Unexpected result: The JSON value could not be converted to {contract}."
        ))
    })
}

// Serde can also populate a struct from a positional array. The worker
// protocol requires named fields, including inside the result collections.
pub(super) fn require_object_rows(result: &Value, field: &str) -> Result<(), Failure> {
    if let Some(value) = result.get(field)
        && !value
            .as_array()
            .is_some_and(|rows| rows.iter().all(Value::is_object))
    {
        return Err(Failure::protocol(format!(
            "Unexpected result: Expected an array of objects in '{field}'."
        )));
    }
    Ok(())
}

fn portal_list(result: Value) -> Result<PortalList, Failure> {
    require_object_rows(&result, "portals")?;
    let list: PortalList = decode(result, "ListPortalsResult")?;
    if list.portals.iter().any(|portal| {
        portal
            .project_path
            .as_deref()
            .is_some_and(|path| path.trim().is_empty())
    }) {
        return Err(Failure::protocol(
            "Unexpected result: A TIA Portal project path cannot be empty.",
        ));
    }
    Ok(list)
}

fn ping(out: &mut impl Write, result: Value) -> anyhow::Result<()> {
    let ping: Ping = decode(result, "PingResult")?;
    let bits = if ping.is_64_bit { "64-bit" } else { "32-bit" };
    write!(
        out,
        "Worker {} (protocol {}), {}, {bits}.{EOL}",
        ping.worker_version, ping.protocol_version, ping.framework
    )?;
    Ok(())
}

fn list(out: &mut impl Write, result: Value) -> anyhow::Result<()> {
    let list = portal_list(result)?;
    if list.portals.is_empty() {
        write!(out, "No running TIA Portal was found.{EOL}")?;
    }
    for portal in list.portals {
        let project = portal
            .project_path
            .as_deref()
            .unwrap_or("(no project open)");
        write!(
            out,
            "{}  {}  {project}{EOL}",
            portal.process_id, portal.mode
        )?;
    }
    Ok(())
}

pub(super) fn project(client: &mut Client, target: &Target) -> Result<PathBuf, Failure> {
    resolve(target, || client.send("listPortals", Value::Null))
}

fn resolve(
    target: &Target,
    discover: impl FnOnce() -> Result<Value, Failure>,
) -> Result<PathBuf, Failure> {
    if let Some(path) = &target.project {
        // The worker checks that an explicit path refers to the open project.
        return Ok(path.clone());
    }
    let portals = portal_list(discover()?)?;
    let pid = target.pid;
    let portal = portals.portals.into_iter().find(|p| p.process_id == pid as i32)
        .ok_or_else(|| Failure::remote(
            "target_not_found",
            format!("No running TIA Portal has process ID {pid}. Run 'deifinu-cli worker list-portals'."),
        ))?;
    portal.project_path.map(PathBuf::from).ok_or_else(|| {
        Failure::remote(
            "target_not_found",
            format!("TIA Portal {pid} has no project open. Open the project in TIA Portal first."),
        )
    })
}

pub(super) fn attach(
    client: &mut Client,
    target: &Target,
    project: &Path,
) -> Result<Value, Failure> {
    let result = request_attachment(client, target, project)?;
    session(target.pid, project, result)
}

pub(super) fn attach_for_change(
    client: &mut Client,
    target: &Target,
    project: &Path,
) -> Result<Value, Failure> {
    let result = request_attachment(client, target, project)?;
    // Validate before applying the defaults used in read-only session reports.
    if !result["projectPath"]
        .as_str()
        .is_some_and(|s| Path::new(s).is_absolute())
        || !result["isModified"].is_boolean()
    {
        return Err(Failure::protocol(
            "The attachment must identify an absolute project path and its modification state.",
        ));
    }
    session(target.pid, project, result)
}

fn request_attachment(
    client: &mut Client,
    target: &Target,
    project: &Path,
) -> Result<Value, Failure> {
    let request = json!({"processId": target.pid, "projectPath": project});
    client.send("session.attach", request)
}

fn session(pid: u32, project: &Path, result: Value) -> Result<Value, Failure> {
    require_object_rows(&result, "devices")?;
    if let Some(id) = result.get("workerAttachmentId")
        && !id
            .as_str()
            .is_some_and(|id| id.len() == 36 && uuid::Uuid::try_parse(id).is_ok())
    {
        return Err(Failure::protocol(
            "Unexpected result: The JSON value could not be converted to System.Guid.",
        ));
    }
    let attached: Session = decode(result, "SessionAttachResult")?;
    // Match LiveSessionRules.SameProject lexically, without opening project files.
    let same_project = std::path::absolute(project)
        .ok()
        .zip(std::path::absolute(&attached.project_path).ok())
        .is_some_and(|(requested, actual)| crate::startup::same_path(&requested, &actual));
    if attached.process_id != pid as i32 || attached.project_path.trim().is_empty() || !same_project
    {
        return Err(Failure::protocol(
            "The worker attached to a different TIA Portal or project.",
        ));
    }
    Ok(json!(attached))
}

fn devices(
    out: &mut impl Write,
    err: &mut impl Write,
    pid: u32,
    json: bool,
    attach: impl FnOnce() -> Result<Value, Failure>,
) -> anyhow::Result<()> {
    if !json {
        write!(
            out,
            "Attaching to TIA Portal {pid}. If TIA Portal asks whether to allow access, answer there.{EOL}"
        )?;
        out.flush()?;
    }
    let attached = attach()?;
    if json {
        out.write_all(&deifinu::protocol_bytes(&attached)?)?;
        out.write_all(EOL.as_bytes())?;
        return Ok(());
    }
    write!(
        out,
        "Project: {}{EOL}",
        crate::text(&attached["projectPath"])
    )?;
    for warning in attached["warnings"].as_array().into_iter().flatten() {
        write!(err, "Warning: {}{EOL}", crate::text(warning))?;
    }
    let devices = attached["devices"]
        .as_array()
        .expect("normalized worker session");
    write!(out, "WinCC Unified devices: {}{EOL}", devices.len())?;
    for device in devices {
        write!(
            out,
            "{}  {}  {}  {} screens{EOL}",
            crate::text(&device["deviceName"]),
            crate::text(&device["softwareName"]),
            device["typeIdentifier"]
                .as_str()
                .unwrap_or("(type unknown)"),
            device["screenCount"],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
