//! One explicitly confirmed scratch-screen probe. The worker only receives
//! a leased workspace. Publish verified files after the worker has exited.

use super::{Approved, step};
use crate::usage::EOL;
use crate::worker::{
    Client, Failure, commands,
    live::{manifest, publish::Destination},
};
use crate::{outputs, startup::workspaces::Workspace};
use anyhow::{Context, Result};
use deifinu::{vci::validate_path, windows};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fmt;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[derive(Debug)]
pub(super) struct Occupied(PathBuf);

impl fmt::Display for Occupied {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(out, "'{}' must be a new or empty folder.", self.0.display())
    }
}

impl std::error::Error for Occupied {}

pub(super) fn preflight(output: &Path, data_root: &Path) -> Result<PathBuf> {
    let path = std::path::absolute(output)?;
    for part in path.components() {
        match part {
            Component::Normal(name) => {
                validate_path(
                    name.to_str()
                        .context("Invalid defaults probe destination.")?,
                )?;
            }
            Component::ParentDir => anyhow::bail!("Invalid defaults probe destination."),
            _ => {}
        }
    }
    let parent = path
        .parent()
        .context("Choose a folder below the drive root for the defaults probe.")?;
    let path = parent.join(
        path.file_name()
            .context("Invalid defaults probe destination.")?,
    );
    match windows::pin_directory(parent, false) {
        Ok(_parents) => match path.symlink_metadata() {
            Ok(meta) if !meta.is_dir() || !windows::plain(&meta) => {
                return Err(Occupied(path).into());
            }
            Ok(_) => {
                let _pin = windows::pin_child(&path)?;
                if std::fs::read_dir(&path)?.next().is_some() {
                    return Err(Occupied(path).into());
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    outputs::check_output(&path, data_root)?;
    Ok(path)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Probe {
    device_name: String,
    software_name: String,
    #[serde(rename = "deviceType")]
    _device_type: Option<String>,
    screen_name: String,
    screen_deleted: bool,
    probed: Vec<String>,
    failed: Vec<String>,
    warnings: Vec<String>,
    manifest: Value,
}

fn decode(approved: &Approved<'_>, reply: Value) -> Result<Probe, Failure> {
    let probe: Probe = commands::decode(reply, "HmiDefaultsProbeResult")?;
    approved.check_device(&probe.device_name, &probe.software_name)?;
    commands::require_object_rows(&probe.manifest, "files")?;
    if probe.screen_name.trim().is_empty()
        || probe.probed.iter().any(|name| name.trim().is_empty())
        || !probe.manifest["files"].is_array()
    {
        return Err(Failure::protocol(
            "The worker returned an invalid defaults probe result.",
        ));
    }
    Ok(probe)
}

pub(super) fn run(
    client: &mut Client,
    approved: &Approved<'_>,
    destination: &Path,
    data_root: &Path,
) -> Result<u8> {
    let destination = Destination::pin(destination, approved.project, data_root, true)?;
    let capture = Workspace::create(data_root)?;
    let mut progress_failed = false;
    let result = client.request(
        "hmi.probeDefaults",
        json!({
            "processId": approved.pid,
            "projectPath": approved.project,
            "device": approved.device,
            "allowProjectChanges": true,
            "workFolder": capture.payload(),
        }),
        Duration::from_secs(10 * 60),
        &mut |event| {
            if !progress_failed {
                progress_failed = step(event, true).is_err();
            }
        },
    );
    client.finish();
    let probe = decode(approved, result?)?;
    report(
        &capture,
        destination,
        &probe,
        io::stdout().lock(),
        io::stderr().lock(),
        progress_failed,
    )
}

fn report(
    capture: &Workspace,
    destination: Destination,
    probe: &Probe,
    mut output: impl Write,
    mut errors: impl Write,
    progress_failed: bool,
) -> Result<u8> {
    let checked = manifest::probe_output(capture.payload(), &probe.manifest).map_err(|error| {
        Failure::protocol(format!(
            "Could not verify the defaults probe output: {error}"
        ))
    })?;
    let warning_failed = probe
        .warnings
        .iter()
        .chain(&probe.failed)
        .chain(&checked.warnings)
        .try_for_each(|warning| write!(errors, "Warning: {warning}{EOL}"))
        .is_err();
    let published = destination.publish(&checked.files).map_err(|error| {
        let status = if probe.screen_deleted { "was deleted" } else { "was not deleted" };
        anyhow::anyhow!(
            "{error} Scratch screen {} {status}. The project is modified now: close it in TIA Portal without saving.",
            probe.screen_name
        )
    })?;
    let count = probe.probed.len();
    let mut summary = format!(
        "Read {count} item type{} of {} ({}) into {}.{EOL}",
        if count == 1 { "" } else { "s" },
        probe.device_name,
        probe.software_name,
        published.join("defaults.json").display()
    );
    if probe.screen_deleted {
        summary.push_str(&format!(
            "Scratch screen {} deleted.{EOL}",
            probe.screen_name
        ));
    }
    summary.push_str(&format!(
        "The project is modified now: close it in TIA Portal without saving.{EOL}"
    ));
    if progress_failed
        || output
            .write_all(summary.as_bytes())
            .and_then(|_| output.flush())
            .is_err()
    {
        write!(
            errors,
            "Warning: Could not write the defaults probe report to standard output.{EOL}{summary}"
        )?;
        return Ok(1);
    }
    Ok(u8::from(!probe.screen_deleted || warning_failed))
}

#[cfg(test)]
mod tests;
