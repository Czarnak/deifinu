use super::{Faceplates, text, usage::EOL};
use anyhow::{Result, ensure};
use deifinu::{
    bundle::array,
    registry::{Registry, is_simulation_warning},
};
use serde_json::Value;
use std::io::{self, Write};

impl Faceplates {
    pub(super) fn run(self, output_check: Result<()>) -> Result<bool> {
        let operation = match self {
            Self::Inspect { .. } => "inspecting compiled faceplates",
            Self::Register { .. } => "registering compiled faceplates",
            _ => "managing faceplate registry",
        };
        match output_check.and_then(|()| self.execute()) {
            Ok(success) => Ok(success),
            Err(error) => {
                write!(io::stderr().lock(), "Error {operation}: {error}{EOL}")?;
                Ok(false)
            }
        }
    }

    fn execute(self) -> Result<bool> {
        let mut output = io::stdout().lock();
        match self {
            Self::Inspect {
                registry,
                saved,
                types,
                json,
            } => {
                let (_, review) = Registry::review_saved_cli(&registry, &saved, &types)?;
                let report = review.inspection();
                if json {
                    write!(output, "{report}{EOL}")?;
                } else {
                    inspection(&mut output, &report)?;
                    diagnostics(review.diagnostics())?;
                }
                return Ok(review.can_register());
            }
            Self::Register {
                registry,
                saved,
                types,
                review,
                choices,
            } => {
                let (mut store, current) = Registry::review_saved_cli(&registry, &saved, &types)?;
                ensure!(
                    current.can_register(),
                    "Resolve capture diagnostics before registering definitions."
                );
                ensure!(
                    review.eq_ignore_ascii_case(&current.token()),
                    "The capture or faceplate registry changed. Review it again."
                );
                let result = store.add_reviewed_with_choices(&current, &choices)?;
                summary(&mut output, store.name(), &result)?;
                diagnostics(array(&result["diagnostics"]))?;
            }
            Self::Add { registry, capture } => {
                let mut store = Registry::open(&registry)?;
                let result = store.add(&capture)?;
                summary(&mut output, store.name(), &result)?;
                let issues = array(&result["diagnostics"]);
                for issue in issues {
                    write!(
                        io::stderr().lock(),
                        "Error in {}: {}{EOL}",
                        text(&issue["path"]),
                        text(&issue["message"])
                    )?;
                }
                return Ok(issues.is_empty());
            }
            Self::List { registry, json } => {
                let store = Registry::open(&registry)?;
                let mut report = store.list();
                if json {
                    // Stored warnings use numeric enum values. The CLI uses their protocol names.
                    if let Some(entries) = report["entries"].as_array_mut() {
                        for entry in entries {
                            if let Some(warnings) = entry["warnings"].as_array_mut() {
                                for issue in warnings {
                                    issue["severity"] = Value::from("warning");
                                }
                            }
                        }
                    }
                    write!(output, "{report}{EOL}")?;
                } else {
                    let entries = array(&report["entries"]);
                    write!(
                        output,
                        "Registry {}: {} entries.{EOL}",
                        store.name(),
                        entries.len()
                    )?;
                    for entry in entries {
                        write!(
                            output,
                            "{}  {}{EOL}",
                            text(&entry["containedType"]),
                            text(&entry["contentHash"])
                        )?;
                        diagnostics(array(&entry["warnings"]))?;
                    }
                }
            }
            Self::Select {
                registry,
                contained_type,
                content_hash,
            } => {
                Registry::open(&registry)?.select(&contained_type, &content_hash)?;
                write!(output, "Selected {contained_type} at {content_hash}.{EOL}")?;
            }
        }
        Ok(true)
    }
}

fn summary(output: &mut impl Write, name: &str, result: &Value) -> io::Result<()> {
    write!(
        output,
        "Registry {name}: {} added, {} already present, {} conflicts.{EOL}",
        result["added"], result["existing"], result["conflicts"]
    )
}

fn inspection(output: &mut impl Write, report: &Value) -> io::Result<()> {
    let review = &report["review"];
    write!(output, "Review token: {}{EOL}", text(&review["token"]))?;
    if let Some(selected) = report["selectedType"].as_str() {
        write!(output, "Selected compiled faceplate: {selected}{EOL}")?;
    }
    for (definition, difference) in array(&review["definitions"])
        .iter()
        .zip(array(&report["differences"]))
    {
        let hash = text(&definition["contentHash"]);
        write!(
            output,
            "{} {}  {hash}{EOL}",
            text(&definition["type"]),
            text(&definition["version"])
        )?;
        match difference["baselineHash"].as_str() {
            None => write!(output, "  New definition{EOL}")?,
            Some(baseline) if baseline == hash => {
                write!(output, "  Matching definition already in registry{EOL}")?
            }
            Some(baseline) => {
                write!(output, "  Compared with {baseline}{EOL}")?;
                let sections = array(&difference["changedSections"]);
                if !sections.is_empty() {
                    let names = sections.iter().map(text).collect::<Vec<_>>().join(", ");
                    write!(output, "  Changed sections: {names}{EOL}")?;
                }
                if difference["changedGraphics"] != 0 {
                    write!(
                        output,
                        "  Changed graphics: {}{EOL}",
                        difference["changedGraphics"]
                    )?;
                }
            }
        }
        if definition["requiresSelection"] == true {
            write!(
                output,
                "  Choose a definition for {}:{EOL}",
                text(&definition["containedType"])
            )?;
            for candidate in array(&definition["candidateHashes"]) {
                let suffix = if *candidate == definition["selectedHash"] {
                    " (selected)"
                } else {
                    ""
                };
                write!(output, "    {}{suffix}{EOL}", text(candidate))?;
            }
        }
        for evidence in array(&report["dependencies"])
            .iter()
            .filter(|item| item["definitionHash"] == hash)
        {
            for dependency in array(&evidence["dependencies"]) {
                write_dependency(output, dependency)?;
            }
        }
    }
    Ok(())
}

fn write_dependency(output: &mut impl Write, dependency: &Value) -> io::Result<()> {
    let reference = &dependency["reference"];
    let mut kind = text(&reference["kind"]).to_owned();
    if let Some(first) = kind.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    write!(output, "  {kind} ")?;
    if let Some(name) = reference["name"].as_str() {
        write!(output, "{name}")?;
    } else if !reference["objectId"].is_null() {
        write!(output, "ID {}, element ", reference["objectId"])?;
        if !reference["elementId"].is_null() {
            write!(output, "{}", reference["elementId"])?;
        }
    }
    write!(output, "  {}{EOL}", text(&dependency["sha256"]))
}

fn diagnostics(issues: &[Value]) -> io::Result<()> {
    let mut error = io::stderr().lock();
    for issue in issues {
        let level = if is_simulation_warning(issue) {
            "Warning"
        } else {
            "Error"
        };
        let path = text(&issue["path"]);
        write!(error, "{level} [{}] {path}", text(&issue["code"]))?;
        if let Some(token) = issue["containedType"]
            .as_str()
            .filter(|token| *token != path)
        {
            write!(error, " ({token})")?;
        }
        write!(error, ": {}{EOL}", text(&issue["message"]))?;
    }
    Ok(())
}
