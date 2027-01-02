//! Windows readiness checks shared in scope and wording with Deifinu.Core.Doctor.
//! Inspect metadata only. The worker remains the sole host that loads Openness.
use anyhow::Result;
use serde::Serialize;
use std::io::Write;
use std::sync::LazyLock;

#[cfg(windows)]
mod assembly;
#[cfg(test)]
mod tests;
mod tia;
#[cfg(windows)]
mod windows;

const GROUP: &str = "Siemens TIA Openness";

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Pass,
    Warn,
    Fail,
}

#[derive(Serialize)]
struct Report {
    checks: [Check; 6],
}

#[derive(Serialize)]
struct Check {
    id: &'static str,
    title: &'static str,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Serialize)]
struct Outcome {
    status: Status,
    detail: String,
    fix: Option<String>,
}

impl Outcome {
    fn pass(detail: String) -> Self {
        Self {
            status: Status::Pass,
            detail,
            fix: None,
        }
    }

    fn fail(detail: String, fix: &str) -> Self {
        Self {
            status: Status::Fail,
            detail,
            fix: Some(text(fix).to_owned()),
        }
    }
}

// Embed the same neutral messages as the desktop. No runtime resource files or CLR.
fn text(key: &str) -> &'static str {
    static MESSAGES: LazyLock<roxmltree::Document<'static>> = LazyLock::new(|| {
        roxmltree::Document::parse(include_str!(
            "../../src/Deifinu.Core/Doctor/DoctorMessages.resx"
        ))
        .expect("Invalid embedded doctor resources")
    });
    MESSAGES
        .root_element()
        .children()
        .find(|node| node.has_tag_name("data") && node.attribute("name") == Some(key))
        .and_then(|node| node.children().find(|child| child.has_tag_name("value")))
        .and_then(|node| node.text())
        .expect("Missing embedded doctor message")
}

// Substitutions can themselves contain braces (notably installation paths).
fn message(key: &str, values: &[&str]) -> String {
    let mut result = String::new();
    let mut remaining = text(key);
    while let Some((before, after)) = remaining.split_once('{') {
        result.push_str(before);
        let (index, tail) = after.split_once('}').expect("Embedded message placeholder");
        result.push_str(values[index.parse::<usize>().expect("Numbered placeholder")]);
        remaining = tail;
    }
    result.push_str(remaining);
    result
}

fn check(id: &'static str, title: &str, result: Result<Outcome>) -> Check {
    Check {
        id,
        title: text(title),
        outcome: result.unwrap_or_else(|error| {
            Outcome::fail(
                message("CheckCouldNotRun", &[&error.to_string()]),
                "CheckCouldNotRunFix",
            )
        }),
    }
}

#[cfg(any(test, windows))]
fn version(major: u32, minor: u32, build: u32, architecture: &str) -> Outcome {
    if major != 10 || build < 10240 {
        return Outcome::fail(
            message(
                "OperatingSystemUnsupported",
                &[&format!("{major}.{minor}.{build}")],
            ),
            "OperatingSystemFix",
        );
    }
    let name = text(if build >= 22000 {
        "OperatingSystemWindows11"
    } else {
        "OperatingSystemWindows10"
    });
    let detail = message(
        "OperatingSystemDetail",
        &[name, &build.to_string(), architecture],
    );
    if architecture == "X64" {
        Outcome::pass(detail)
    } else {
        Outcome::fail(detail, "OperatingSystemFix")
    }
}

fn netfx(release: Option<i32>) -> Outcome {
    match release {
        None => Outcome::fail(text("NetFrameworkMissing").into(), "NetFrameworkFix"),
        Some(n) if n < 528040 => Outcome::fail(
            message("NetFrameworkOutdated", &[&n.to_string()]),
            "NetFrameworkFix",
        ),
        Some(n) => Outcome::pass(message("NetFrameworkAvailable", &[&n.to_string()])),
    }
}

#[cfg_attr(not(any(test, windows)), allow(dead_code))]
enum Membership {
    Member,
    NotMember,
    Missing,
    Unknown,
}

fn group(membership: Membership) -> Outcome {
    match membership {
        Membership::Member => Outcome::pass(message("OpennessGroupMember", &[GROUP])),
        Membership::NotMember => Outcome {
            status: Status::Fail,
            detail: message("OpennessGroupNonMember", &[GROUP]),
            fix: Some(message("OpennessGroupNonMemberFix", &[GROUP])),
        },
        Membership::Missing => Outcome::fail(
            message("OpennessGroupMissing", &[GROUP]),
            "OpennessGroupMissingFix",
        ),
        Membership::Unknown => Outcome {
            status: Status::Warn,
            detail: message("OpennessGroupUnknown", &[GROUP]),
            fix: Some(message("OpennessGroupUnknownFix", &[GROUP])),
        },
    }
}

fn webview(versions: [Option<String>; 2]) -> Outcome {
    match versions
        .into_iter()
        .flatten()
        .find(|v| !v.is_empty() && v != "0.0.0.0")
    {
        Some(version) => Outcome::pass(message("WebViewRuntimeAvailable", &[&version])),
        None => Outcome::fail(
            text("WebViewRuntimeMissing").into(),
            "WebViewRuntimeMissingFix",
        ),
    }
}

fn inspect() -> Report {
    #[cfg(windows)]
    let (os, framework, membership, runtime) = (
        windows::operating_system(),
        windows::netfx_release().map(netfx),
        windows::membership(),
        windows::webview_versions().map(webview),
    );
    #[cfg(not(windows))]
    let (os, framework, membership, runtime) = (
        Ok(Outcome::fail(
            text("OperatingSystemNotWindows").into(),
            "OperatingSystemFix",
        )),
        Ok(netfx(None)),
        Membership::Unknown,
        Ok(webview([None, None])),
    );
    Report {
        checks: [
            check("os", "WindowsVersionTitle", os),
            check("netfx48", "NetFrameworkTitle", framework),
            check(
                "tia-v21",
                "TiaInstallationTitle",
                tia::installation(tia::candidates(), tia::identity),
            ),
            check(
                "openness-assemblies",
                "OpennessFilesTitle",
                tia::assemblies(tia::candidates(), tia::identity),
            ),
            check(
                "openness-group",
                "OpennessGroupTitle",
                Ok(group(membership)),
            ),
            check("webview2", "WebViewRuntimeTitle", runtime),
        ],
    }
}

pub fn run(json: bool) -> Result<bool> {
    let report = inspect();
    let mut output = std::io::stdout().lock();
    let newline = if cfg!(windows) { "\r\n" } else { "\n" };
    if json {
        serde_json::to_writer(&mut output, &report)?;
        output.write_all(newline.as_bytes())?;
    } else {
        for check in &report.checks {
            let status = match check.outcome.status {
                Status::Pass => "PASS",
                Status::Warn => "WARN",
                Status::Fail => "FAIL",
            };
            write!(
                output,
                "[{status}] {}: {}{newline}",
                check.title, check.outcome.detail
            )?;
            if let Some(fix) = &check.outcome.fix {
                write!(output, "       Fix: {fix}{newline}")?;
            }
        }
    }
    output.flush()?;
    Ok(report
        .checks
        .iter()
        .all(|c| c.outcome.status != Status::Fail))
}
