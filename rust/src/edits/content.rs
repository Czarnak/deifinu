//! Plan tag and global module edits against one snapshot. Each group validates
//! independently. A failed operation anywhere discards the entire write set.
mod ast;
mod references;
mod scripts;
mod tags;

use super::{Issue, diagnostic, issue};
use anyhow::{Context, Result};
use serde_json::{Map, Value, json};

type Files = Map<String, Value>;

fn error(code: &str, message: impl Into<String>) -> anyhow::Error {
    issue(code, message, None)
}

fn at(code: &str, message: impl Into<String>, path: &str) -> anyhow::Error {
    Issue(json!({"severity":"error","code":code,"message":message.into(),"path":path})).into()
}

pub(super) fn edit(input: &Value) -> Result<Value> {
    let files = input["files"]
        .as_object()
        .context("Expected retained files.")?;
    let operations = input["operations"]
        .as_array()
        .context("Expected an operations array.")?;
    let (tag_ops, script_ops): (Vec<_>, Vec<_>) = operations.iter().partition(|op| {
        matches!(
            op["op"].as_str(),
            Some(
                "createTagTable" | "upsertInternalTags" | "renameInternalTag" | "deleteInternalTag"
            )
        )
    });
    let mut changes = Files::new();
    let mut diagnostics = Vec::new();
    let mut moved = Files::new();
    if !script_ops.is_empty() {
        match scripts::apply(files, &input["baseline"], script_ops) {
            Ok(result) => {
                changes = result.changes;
                diagnostics = result.diagnostics;
                moved = result.moved;
            }
            Err(e) => diagnostics.push(diagnostic(&e)),
        }
    }
    if !tag_ops.is_empty() {
        match tags::apply(files, &input["tagBaseline"], tag_ops) {
            Ok(result) => changes.extend(result),
            Err(e) => diagnostics.push(diagnostic(&e)),
        }
    }
    let mut imports = Files::new();
    if diagnostics.iter().any(|e| e["severity"] == "error") {
        changes.clear();
    } else if let Some(path) = input["eventPath"].as_str()
        && let Some(src) = changes
            .get(path)
            .or_else(|| files.get(path))
            .and_then(Value::as_str)
    {
        imports = references::namespace_imports(src);
    }
    let mut result = json!({"changes":changes,"diagnostics":diagnostics,"eventImports":imports});
    if !moved.is_empty() {
        result["movedFrom"] = Value::Object(moved)
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
