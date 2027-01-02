//! Verify a partial internal-tag merge against a fresh export. Unselected
//! rows belong to the backup and must survive the merge unchanged.
use super::table::BINDINGS;
use super::{
    AssetPlan, AssetStamp, Source, Table, Tag, Workspace, collision_key, ordinal_path_key, sources,
};
use crate::editor::import::verify::diagnostic;
use anyhow::{Context, Result, ensure};
use serde_json::Value;

#[cfg(test)]
mod tests;

fn source<'a>(workspace: &'a Workspace, stamp: &'a AssetStamp) -> Result<Source<'a>> {
    let path = &stamp.source_path;
    let (bytes, document) = workspace
        .import_file(path)
        .with_context(|| format!("The handoff package changed or is incomplete at '{path}'."))?;
    Ok(Source {
        path,
        bytes,
        document,
    })
}

fn approved_table(file: Source<'_>, name: &str) -> Result<Table> {
    let expected = Table::read(file)?;
    let definition = &file.document["TagTables"][name];
    ensure!(
        file.name() == name
            && file
                .document
                .as_object()
                .is_some_and(|root| root.len() == 1)
            && definition
                .as_object()
                .is_some_and(|fields| fields.len() == 2)
            && definition["SimpleTags"]
                .as_object()
                .is_some_and(|rows| !rows.is_empty())
            && expected.rows.iter().all(|row| row.valid_change(None)),
        "The approved file does not describe the selected internal tag changes."
    );
    Ok(expected)
}

pub(in crate::editor::import) fn compare(
    row: &AssetPlan,
    approved: &Workspace,
    backup: Option<&Workspace>,
    fresh: &Workspace,
    device: &str,
) -> Result<Vec<Value>> {
    let stamp = &row.edited;
    let name = &stamp.name;
    let path = &stamp.source_path;
    let expected = approved_table(source(approved, stamp)?, name)?;
    let issue = |code: &str, message: String| diagnostic(code, message, None, Some(path));
    let key = collision_key(name);
    let mut matches = sources(fresh, device, false)
        .into_iter()
        .filter(|file| collision_key(file.name()) == key);
    let Some(file) = matches.next() else {
        return Ok(vec![issue(
            "fresh_tag_table_missing",
            format!("The fresh export is missing tag table '{name}'."),
        )]);
    };
    if matches.next().is_some() {
        return Ok(vec![issue(
            "fresh_tag_table_ambiguous",
            format!("The fresh export has several tag tables named '{name}'."),
        )]);
    }
    if file.path != path {
        return Ok(vec![issue(
            "fresh_tag_table_path_changed",
            format!("The fresh export has this table at '{}'.", file.path),
        )]);
    }

    let path_key = ordinal_path_key(path);
    let diagnostics: Vec<_> = fresh
        .readiness_issues()
        .filter(|(source, _, _)| ordinal_path_key(source) == path_key)
        .map(|(_, code, message)| {
            issue(
                &format!("fresh_{}", code.replace('-', "_")),
                message.to_owned(),
            )
        })
        .collect();
    if !diagnostics.is_empty() {
        return Ok(diagnostics);
    }
    let actual = match Table::read(file) {
        Ok(table) => table,
        Err(error) => return Ok(vec![issue("fresh_tag_table_invalid", error.to_string())]),
    };
    let previous = match &row.target {
        Some(stamp) => {
            let backup = backup.with_context(|| {
                format!(
                    "The handoff package changed or is incomplete at '{}'.",
                    stamp.source_path
                )
            })?;
            Some(Table::read(source(backup, stamp)?)?)
        }
        None => None,
    };
    Ok(compare_rows(path, &expected, &actual, previous.as_ref()))
}

fn compare_rows(
    path: &str,
    expected: &Table,
    actual: &Table,
    previous: Option<&Table>,
) -> Vec<Value> {
    let mut issues = Vec::new();
    let mut report = |code: &str, message: String, tag: &str, property: Option<&str>| {
        let mut issue = diagnostic(code, message, None, Some(path));
        issue["item"] = tag.into();
        issue["property"] = property.into();
        issues.push(issue);
    };
    for row in &expected.rows {
        let name = &row.name;
        let Some(read) = actual.get(&row.key) else {
            report(
                "fresh_tag_missing",
                format!("The fresh tag table is missing '{name}'."),
                name,
                None,
            );
            continue;
        };
        if read.name != *name || !read.valid_change(None) {
            report(
                "fresh_tag_identity_changed",
                format!("The fresh tag '{}' has a different identity.", read.name),
                name,
                None,
            );
        }
        for field in row.fields.keys() {
            if !same_property(field, row, read) {
                report(
                    "fresh_tag_property_changed",
                    format!("The fresh tag '{name}' has a different {field} value."),
                    name,
                    Some(field),
                );
            }
        }
        for field in read.fields.keys() {
            if !BINDINGS.contains(&field.as_str()) && row.actual(field).is_none() {
                report(
                    "fresh_tag_property_changed",
                    format!("The fresh tag '{name}' has an unexpected {field} value."),
                    name,
                    Some(field),
                );
            }
        }
    }

    if let Some(backup) = previous {
        for row in &backup.rows {
            if expected.get(&row.key).is_none() && !Tag::same(Some(row), actual.get(&row.key)) {
                report(
                    "fresh_omitted_tag_changed",
                    format!(
                        "The fresh tag '{}' differs from its value before the import.",
                        row.name
                    ),
                    &row.name,
                    None,
                );
            }
        }
    }
    for row in &actual.rows {
        if expected.get(&row.key).is_none()
            && previous.and_then(|table| table.get(&row.key)).is_none()
        {
            report(
                "fresh_unexpected_tag",
                format!("The fresh table contains an unexpected tag '{}'.", row.name),
                &row.name,
                None,
            );
        }
    }
    issues
}

fn same_property(field: &str, row: &Tag, read: &Tag) -> bool {
    let expected = &row.fields[field];
    let actual = read.actual(field);
    if (actual == Some(expected) && row.same_annotation(field, read))
        || (BINDINGS.contains(&field) && expected == "" && actual.is_none())
    {
        return true;
    }
    if !matches!(field, "StartValue" | "InitialValue")
        || read.fields.get("DataType").and_then(Value::as_str) != Some("Bool")
    {
        return false;
    }
    let boolean = |value: &Value| {
        let text = value
            .as_str()?
            .trim_matches(|c: char| c.is_whitespace() || c == '\0');
        if text.eq_ignore_ascii_case("true") {
            Some(true)
        } else if text.eq_ignore_ascii_case("false") {
            Some(false)
        } else {
            None
        }
    };
    boolean(expected).is_some_and(|value| actual.and_then(boolean) == Some(value))
}
