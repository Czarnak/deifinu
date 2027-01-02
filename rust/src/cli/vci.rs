//! SIMATIC SD and compiled graphics commands.
use super::{Vci, parser::BundleOptions, text, usage::EOL};
use anyhow::{Context, Result, bail};
use deifinu::{
    bundle::array,
    rdf::{self, Saved},
    registry::Registry,
    vci::{self, Workspace},
};
use serde_json::{Value, json};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

impl Vci {
    pub(super) fn run(self, output_check: Result<()>, data_root: Option<&Path>) -> Result<bool> {
        match self {
            Self::Inventory { workspace, json } => inventory(&workspace, json),
            Self::Bundle {
                workspace,
                destination,
                options,
            } => report(
                output_check.and_then(|()| publish(&workspace, &destination, &options, data_root)),
                options.json,
            ),
        }
    }
}

pub(super) fn report(result: Result<(PathBuf, Value)>, json: bool) -> Result<bool> {
    match result {
        Ok((path, graphics)) => published(&path, &graphics, json).with_context(|| {
            format!(
                "The bundle was published to {}. Inspect it before retrying.",
                path.display()
            )
        }),
        Err(error) => failed(&error, json),
    }
}

fn read_workspace(path: &Path) -> Result<Workspace> {
    match Workspace::read(path) {
        Err(error)
            if error
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
                && matches!(path.try_exists(), Ok(false)) =>
        {
            bail!(
                "Could not find a part of the path '{}'.",
                std::path::absolute(path)?.display()
            )
        }
        result => result,
    }
}

fn inventory(path: &Path, json: bool) -> Result<bool> {
    let report = match read_workspace(path) {
        Ok(workspace) => workspace.inventory(),
        Err(error) => {
            write!(
                io::stderr().lock(),
                "Error reading VCI workspace: {error}{EOL}"
            )?;
            return Ok(false);
        }
    };
    let diagnostics = array(&report["diagnostics"]);
    let mut output = io::stdout().lock();
    if json {
        write!(output, "{report}{EOL}")?;
    } else {
        write!(
            output,
            "Workspace language: {}{EOL}",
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
            write!(output, "{label}: {}{EOL}", report["inventory"][key])?;
        }
        for issue in diagnostics {
            write!(
                io::stderr().lock(),
                "Error ({}) in {}: {}{EOL}",
                text(&issue["code"]),
                text(&issue["path"]),
                text(&issue["message"])
            )?;
        }
    }
    Ok(diagnostics.is_empty())
}

fn publish(
    path: &Path,
    destination: &Path,
    options: &BundleOptions,
    data_root: Option<&Path>,
) -> Result<(PathBuf, Value)> {
    // The original check covers the caller's spelling. Check the exact pinned
    // location too and keep that location through selection and publication.
    let target = vci::BundleDestination::pin(destination, options.zip)?;
    if let Some(data) = data_root {
        super::outputs::check_output(target.resolved(), data)?;
    }
    // Pin the selected compile before reading any potentially large workspace inputs.
    let saved = options
        .compiled
        .as_deref()
        .map(Saved::open_compiled)
        .transpose()?;
    let workspace = read_workspace(path)?;
    let bundle = build(
        &workspace,
        &target,
        &options.screen,
        &options.exclude,
        registry(options)?.as_ref(),
        saved.as_ref(),
    )?;
    let (bundle, graphics) = match saved {
        Some(saved) => saved.pair(&workspace, bundle, options.confirm_unverified_compiled)?,
        None => (bundle, Value::Null),
    };
    if let Some(data) = data_root {
        super::outputs::check_output(target.resolved(), data)?;
    }
    Ok((bundle.publish_to(&target)?, graphics))
}

pub(super) fn registry(options: &BundleOptions) -> Result<Option<Registry>> {
    options.registry.as_deref().map(Registry::open).transpose()
}

pub(super) fn build(
    workspace: &Workspace,
    target: &vci::BundleDestination,
    selected: &[String],
    excluded: &[String],
    registry: Option<&Registry>,
    saved: Option<&Saved>,
) -> Result<vci::Bundle> {
    workspace.build_for_output(
        selected,
        excluded,
        registry.map(|r| r as &dyn vci::Registry),
        target,
        saved,
    )
}

fn failed(error: &anyhow::Error, json: bool) -> Result<bool> {
    write!(
        io::stderr().lock(),
        "Error creating VCI bundle: {error}{EOL}"
    )?;
    if json {
        // Imported paths and messages belong on the human-readable stream only.
        let (code, diagnostics) = match error.downcast_ref::<rdf::Incomplete>() {
            Some(gaps) => (
                "compiled-dependencies-incomplete",
                gaps.0
                    .iter()
                    .map(|gap| json!({"code":gap["code"]}))
                    .collect(),
            ),
            None => ("bundle-failed", Vec::new()),
        };
        let report = json!({"status":"failure","code":code,"diagnostics":diagnostics});
        write!(io::stdout().lock(), "{report}{EOL}")?;
    }
    Ok(false)
}

fn published(path: &Path, graphics: &Value, json: bool) -> Result<bool> {
    let mut output = io::stdout().lock();
    if json {
        let report =
            json!({"status":"success","destination":path,"graphics":graphics,"diagnostics":[]});
        write!(output, "{report}{EOL}")?;
        return Ok(true);
    }
    write!(output, "Bundle written to {}{EOL}", path.display())?;
    if graphics.is_null() {
        write!(
            output,
            "Screen-only bundle. No Saved compile was selected.{EOL}"
        )?;
        return Ok(true);
    }
    let qualifier = if graphics["truncated"] == true {
        "at least "
    } else {
        ""
    };
    write!(
        output,
        "Graphics: {} written, {} named, {} unnamed, {qualifier}{} skipped, {} diagnostics.{EOL}",
        graphics["written"],
        graphics["named"],
        graphics["unnamed"],
        graphics["skipped"],
        graphics["diagnostics"]
    )?;
    if let Some(identity) = graphics["identity"].as_str() {
        write!(output, "Compiled identity: {identity}{EOL}")?;
    }
    if let Some(freshness) = graphics["freshness"].as_str() {
        write!(output, "Compiled freshness: {freshness}{EOL}")?;
    }
    if let Some(lists) = graphics["lists"].as_object() {
        write!(
            output,
            "Resource lists: {} text, {} graphic, {} diagnostics.{EOL}",
            lists["textLists"], lists["graphicLists"], lists["diagnostics"]
        )?;
    }
    Ok(true)
}

pub(super) fn probe(saved: &Path) -> Result<bool> {
    let report = match rdf::probe(saved) {
        Ok(report) => report,
        Err(error) => {
            write!(
                io::stderr().lock(),
                "Error probing compiled graphics: {error}{EOL}"
            )?;
            return Ok(false);
        }
    };
    let mut output = io::stdout().lock();
    write!(output, "Device: {}{EOL}", report.device)?;
    write!(
        output,
        "Compiled at: {}{EOL}",
        report
            .compiled_at_display()
            .as_deref()
            .unwrap_or("(unknown)")
    )?;
    write!(output, "Reader: Native RDF{EOL}")?;
    write!(output, "Images: {}{EOL}", report.images)?;
    write!(output, "Images skipped: {}{EOL}", report.skipped)?;
    write!(
        output,
        "Resource lists: {} text, {} graphic.{EOL}",
        report.text_lists, report.graphic_lists
    )?;
    write!(
        output,
        "Use faceplates inspect to review compiled faceplate definitions.{EOL}"
    )?;
    for (code, message) in report.warning_codes.iter().zip(&report.warnings) {
        write!(io::stderr().lock(), "Warning ({code}): {message}{EOL}")?;
    }
    Ok(true)
}
