//! A compile and its optional save are a single worker request.
use super::{Approved, Client, Failure, commands, step};
use crate::usage::EOL;
use anyhow::Context;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, Write};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PRINTED_MESSAGES: usize = 100;
// Deifinu.Worker.Export.CompilePlan bounds the flattened message tree.
const MAX_MESSAGES: usize = 500;
const MAX_DEPTH: u8 = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    device_name: String,
    software_name: String,
    compiled_with: String,
    state: String,
    error_count: i32,
    warning_count: i32,
    duration_ms: i64,
    #[serde(default)]
    messages: Vec<Message>,
    #[serde(default)]
    messages_truncated: bool,
    is_modified: bool,
    became_modified: bool,
    saved: bool,
    not_saved_reason: Option<String>,
    #[serde(default)]
    warnings: Vec<String>,
}

#[derive(Deserialize)]
struct Message {
    depth: u8,
    path: Option<String>,
    description: Option<String>,
    state: Option<String>,
}

pub(super) fn run(
    client: &mut Client<'_>,
    approved: &Approved<'_>,
    save: bool,
) -> anyhow::Result<u8> {
    let payload = json!({
        "processId": approved.pid,
        "projectPath": approved.project,
        "device": approved.device,
        "allowProjectChanges": true,
        "save": save
    });
    let mut progress_error = None;
    let response = client.request("hmi.compile", payload, TIMEOUT, &mut |event| {
        // A closed progress pipe must not abandon the outcome of an operation
        // which may already be changing the project.
        if progress_error.is_none() {
            progress_error = step(event, false).err();
        }
    });
    let report = response
        .and_then(|value| decode(approved, save, value))
        .map_err(|failure| uncertain(failure, save))?;
    finish(
        &report,
        progress_error,
        &mut io::stdout().lock(),
        &mut io::stderr().lock(),
    )
}

fn uncertain(mut failure: Failure, save: bool) -> Failure {
    // The dispatcher may catch an exception even after saving, for example
    // while reporting the last progress event.
    if matches!(
        failure.code.as_str(),
        "worker_crashed"
            | "worker_timeout"
            | "worker_protocol"
            | "cancelled"
            | "session_lost"
            | "internal_error"
    ) {
        let save_warning = if save {
            " The project may already have been saved."
        } else {
            ""
        };
        failure.message.push_str(&format!(
            "{EOL}Warning: The compiled output may already have changed.{save_warning} Check TIA Portal before retrying."
        ));
    }
    failure
}

fn known_state(state: &str) -> bool {
    matches!(state, "Success" | "Information" | "Warning" | "Error")
}

fn decode(approved: &Approved<'_>, save: bool, value: Value) -> Result<Report, Failure> {
    commands::require_object_rows(&value, "messages")?;
    if value["messages"]
        .as_array()
        .is_some_and(|rows| rows.len() > MAX_MESSAGES)
    {
        return Err(Failure::protocol(
            "The worker exceeded the compiler message limit.",
        ));
    }
    let report: Report = commands::decode(value, "HmiCompileResult")?;
    approved.check_device(&report.device_name, &report.software_name)?;
    let failed = report.state == "Error";
    if !matches!(
        report.compiled_with.as_str(),
        "device" | "deviceItem" | "software"
    ) || !known_state(&report.state)
        || report.duration_ms < 0
        || report.warning_count < 0
        || report.error_count < 0
        || (!failed && report.error_count != 0)
        || report.messages.iter().any(|message| {
            message.depth > MAX_DEPTH
                || message
                    .state
                    .as_deref()
                    .is_some_and(|state| !known_state(state) || (!failed && state == "Error"))
        })
    {
        return Err(Failure::protocol(
            "The worker returned an invalid compile result. Check the project in TIA Portal before retrying.",
        ));
    }
    // IsModified describes the state before compilation. BecameModified can
    // legitimately be true after a successful save, as it is sampled earlier.
    let consistent = match (save, report.saved, report.not_saved_reason.as_deref()) {
        (false, false, None) => true,
        (true, true, None) => !failed && !report.is_modified,
        (true, false, Some(reason)) => !reason.trim().is_empty(),
        _ => false,
    };
    if !consistent {
        return Err(Failure::protocol(
            "The worker returned an inconsistent save result. Check the project in TIA Portal before retrying.",
        ));
    }
    Ok(report)
}

fn finish(
    report: &Report,
    progress_error: Option<io::Error>,
    out: &mut impl Write,
    err: &mut impl Write,
) -> anyhow::Result<u8> {
    display(report, out, err).and_then(|code| {
        out.flush()?;
        err.flush()?;
        match progress_error {
            Some(error) => Err(error),
            None => Ok(code),
        }
    }).with_context(|| {
        let saved = if report.saved { "saved" } else { "did not save" };
        format!("Could not write the complete compiler output. The worker reported state '{}' and {saved} the project. Check TIA Portal before retrying.", report.state)
    })
}

fn count(value: i32, noun: &str) -> String {
    let suffix = if value == 1 { "" } else { "s" };
    format!("{value} {noun}{suffix}")
}

fn display(report: &Report, out: &mut impl Write, err: &mut impl Write) -> io::Result<u8> {
    for warning in &report.warnings {
        write!(err, "Warning: {warning}{EOL}")?;
    }
    let origin = match report.compiled_with.as_str() {
        "deviceItem" => "its device item",
        "device" => "its device",
        _ => "its software",
    };
    // Match the invariant .NET custom "0.0" format at exact half-tenths.
    let tenths = report.duration_ms / 100 + i64::from(report.duration_ms % 100 >= 50);
    write!(
        out,
        "Compiled {} ({}) through {origin} in {}.{} s: {}, {}, {}.{EOL}",
        report.device_name,
        report.software_name,
        tenths / 10,
        tenths % 10,
        report.state,
        count(report.error_count, "error"),
        count(report.warning_count, "warning")
    )?;
    for message in report.messages.iter().take(PRINTED_MESSAGES) {
        let width = 2 + 2 * usize::from(message.depth);
        let state = message.state.as_deref().unwrap_or_default();
        let path = message.path.as_deref().unwrap_or_default();
        write!(out, "{:width$}{state}  {path}", "")?;
        if let Some(description) = message.description.as_deref().filter(|s| !s.is_empty()) {
            write!(out, ": {description}")?;
        }
        write!(out, "{EOL}")?;
    }
    if report.messages_truncated || report.messages.len() > PRINTED_MESSAGES {
        write!(
            err,
            "Warning: There are more messages; see the compiler output in TIA Portal.{EOL}"
        )?;
    }
    if report.saved {
        write!(out, "Compiled and saved.{EOL}")?;
        return Ok(0);
    }
    if let Some(reason) = &report.not_saved_reason {
        write!(err, "Error: {reason}{EOL}")?;
        return Ok(1);
    }
    if report.became_modified {
        write!(err, "Warning: Compiling made the project modified.{EOL}")?;
    }
    if report.state == "Error" {
        return Ok(1);
    }
    write!(
        out,
        "Save the project in TIA Portal so Deifinu reads this compile.{EOL}"
    )?;
    Ok(0)
}

#[cfg(test)]
mod tests;
