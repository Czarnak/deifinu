//! Live VCI export. The worker can write only into fresh request folders.
//! Publication uses the bytes verified against its manifest, never a later scan.
mod batch;
pub(super) mod manifest;
pub(super) mod publish;

use super::{Client, Failure, Session, commands};
use crate::{
    outputs,
    parser::{BundleOptions, Target},
    startup::workspaces::Workspace,
    text,
    usage::EOL,
    vci,
};
use anyhow::{Context, Result};
use deifinu::{rdf::PinnedInput, vci::BundleDestination};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy)]
struct Progress {
    json: bool,
}

impl Progress {
    fn line(self, message: std::fmt::Arguments<'_>) -> io::Result<()> {
        if self.json {
            write!(io::stderr().lock(), "{message}{EOL}")
        } else {
            let mut out = io::stdout().lock();
            write!(out, "{message}{EOL}")?;
            out.flush()
        }
    }

    fn fail(self, code: &str, message: std::fmt::Arguments<'_>) -> Result<u8> {
        write!(io::stderr().lock(), "{message}{EOL}")?;
        if self.json {
            let report = json!({"status":"failure","code":code,"diagnostics":[]});
            write!(io::stdout().lock(), "{report}{EOL}")?;
        }
        Ok(1)
    }
}

fn cancelled() -> Result<()> {
    if super::cancelled() {
        return Err(Failure::remote("cancelled", "The operation was canceled.").into());
    }
    Ok(())
}

pub(super) fn run(
    session: &Session,
    target: &Target,
    device: &str,
    output: &Path,
    keep: Option<&Path>,
    options: &BundleOptions,
) -> Result<u8> {
    let progress = Progress { json: options.json };
    let request = Request {
        session,
        target,
        device,
        output,
        keep,
        options,
        progress,
    };
    match request.execute(&mut Client::new(session)) {
        Ok(code) => Ok(code),
        Err(error) => match error.downcast_ref::<Failure>() {
            Some(worker) => progress.fail(
                "live-worker-failed",
                format_args!("Error ({}): {worker}", worker.code),
            ),
            None => progress.fail(
                "live-export-failed",
                format_args!("Error exporting from TIA Portal: {error}"),
            ),
        },
    }
}

struct Request<'a> {
    session: &'a Session,
    target: &'a Target,
    device: &'a str,
    output: &'a Path,
    keep: Option<&'a Path>,
    options: &'a BundleOptions,
    progress: Progress,
}

impl Request<'_> {
    fn execute(&self, client: &mut Client) -> Result<u8> {
        let progress = self.progress;
        cancelled()?;
        let pin = match self
            .options
            .compiled
            .as_deref()
            .map(PinnedInput::capture)
            .transpose()
        {
            Ok(pin) => pin,
            Err(error) => {
                return progress.fail(
                    "compiled-selection-invalid",
                    format_args!("Error reading selected Saved compile: {error}"),
                );
            }
        };
        cancelled()?;
        let project = commands::project(client, self.target)?;
        let pid = self.target.pid;
        progress.line(format_args!("Attaching to TIA Portal {pid}. If TIA Portal asks whether to allow access, answer there."))?;
        let session = commands::attach(client, self.target, &project)?;
        let devices = session["devices"]
            .as_array()
            .context("Missing HMI devices.")?;
        let device = self.device;
        let mut matches = devices
            .iter()
            .filter(|d| d["deviceName"] == device || d["softwareName"] == device);
        let Some(attached) = matches.next() else {
            let list = devices
                .iter()
                .map(|d| format!("{} ({})", text(&d["deviceName"]), text(&d["softwareName"])))
                .collect::<Vec<_>>()
                .join(", ");
            return progress.fail("live-device-missing",format_args!("Error: No WinCC Unified device or HMI software named '{device}'. Devices: {list}."));
        };
        if pin.is_some() && matches.next().is_some() {
            return progress.fail("live-device-ambiguous",format_args!("Error: '{device}' identifies multiple attached HMI devices. Choose a unique station or software name for the compiled export."));
        }

        let data = &self.session.data_root;
        let scratch;
        let path = match self.keep {
            Some(path) => path.to_owned(),
            None => {
                scratch = Workspace::create(data)?;
                scratch.payload().join("workspace")
            }
        };
        let destination = publish::Destination::pin(&path, &project, data, self.keep.is_some())?;
        let parts = Workspace::create(data)?;
        let export = batch::Export {
            pid,
            project: &project,
            device,
            attached,
            parts: parts.payload(),
            progress,
        };
        let selection = export.collect(client, &self.options.screen, &self.options.exclude)?;
        drop(parts);
        let mut seen = HashSet::new();
        for warning in session["warnings"]
            .as_array()
            .into_iter()
            .flatten()
            .map(text)
            .chain(selection.warnings.iter().map(String::as_str))
        {
            if seen.insert(warning) {
                write!(io::stderr().lock(), "Warning: {warning}{EOL}")?;
            }
        }
        if let Some(reason) = &selection.rejection {
            return progress.fail("live-export-rejected", format_args!("Error: {reason}"));
        }
        cancelled()?;
        let retained = destination.publish(selection.capture.files())?;
        let count = selection.exported.len();
        let name = text(&attached["deviceName"]);
        let software = text(&attached["softwareName"]);
        let suffix = if count == 1 { "" } else { "s" };
        progress.line(format_args!(
            "Exported {count} screen{suffix} of {name} ({software})."
        ))?;
        if self.keep.is_some() {
            progress.line(format_args!("VCI workspace kept in {}", retained.display()))?;
        }
        let result = self.bundle(selection, &retained, &project, attached, pin.as_ref());
        Ok(u8::from(!vci::report(result, self.options.json)?))
    }

    fn bundle(
        &self,
        selection: batch::Selection,
        path: &Path,
        project: &Path,
        attached: &Value,
        pin: Option<&PinnedInput>,
    ) -> Result<(PathBuf, Value)> {
        cancelled()?;
        let target = BundleDestination::pin(self.output, self.options.zip)?;
        let data = &self.session.data_root;
        outputs::check_output(target.resolved(), data)?;
        let workspace = selection.capture.finish(
            path,
            project,
            attached["typeIdentifier"].as_str(),
            pin.is_some(),
        )?;
        let name = text(&attached["deviceName"]);
        let software = text(&attached["softwareName"]);
        let registry = vci::registry(self.options)?;
        if let Some(pin) = pin {
            let input = pin.live_path(project)?;
            self.progress.line(format_args!(
                "Using the selected Saved folder '{}' for {name} ({software}) in '{}'.",
                input.display(),
                project.display()
            ))?;
        }
        if let Some((code, message)) = workspace.live_warning() {
            write!(io::stderr().lock(), "Warning ({code}): {message}{EOL}")?;
        }
        let saved = pin
            .map(|p| p.bind(project, name, software, &workspace))
            .transpose()?;
        cancelled()?;
        let excluded: Vec<_> = self
            .options
            .exclude
            .iter()
            .filter(|n| selection.exported.contains(*n))
            .cloned()
            .collect();
        let bundle = vci::build(
            &workspace,
            &target,
            &selection.roots,
            &excluded,
            registry.as_ref(),
            saved.as_ref(),
        )?;
        let (bundle, graphics) = match saved {
            Some(saved) => saved.pair_live(&workspace, bundle)?,
            None => (bundle, Value::Null),
        };
        if let Some(pin) = pin {
            pin.verify()?;
        }
        outputs::check_output(target.resolved(), data)?;
        cancelled()?;
        Ok((bundle.publish_checked(&target, cancelled)?, graphics))
    }
}
