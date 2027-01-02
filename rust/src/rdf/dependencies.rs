//! Validate selected references through the same graphic and list lookup
//! tables used by the viewer, after duplicate and excluded keys are removed.
use crate::{bundle::Document, values::text};
use serde_json::{Value, json};
use std::collections::BTreeSet;

#[derive(Debug)]
pub struct Incomplete(pub Vec<Value>);

impl std::fmt::Display for Incomplete {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Missing or ambiguous compiled resources")?;
        for entry in self.0.iter().take(6) {
            write!(
                f,
                "\n{} — {}",
                text(&entry["path"]),
                text(&entry["message"])
            )?;
        }
        Ok(())
    }
}
impl std::error::Error for Incomplete {}

pub(super) fn check(doc: &Document) -> anyhow::Result<()> {
    let mut missing = BTreeSet::new();
    for screen in &doc.screens {
        let path = text(&screen["sourcePath"]);
        // Source references matter even on hidden or unpositioned nodes.
        let mut stack = vec![&screen["root"]];
        while let Some(node) = stack.pop() {
            stack.extend(crate::bundle::array(&node["children"]));
            let props = &node["properties"];
            let mut visit = vec![("", props)];
            while let Some((key, value)) = visit.pop() {
                match value {
                    Value::Object(entries) => {
                        if let Some(reference) = entries.get("ResourceList") {
                            let property = entries
                                .get("Property")
                                .and_then(Value::as_str)
                                .unwrap_or(key);
                            let graphic = property.to_ascii_lowercase().contains("graphic");
                            if !doc.lists.contains(reference, graphic) {
                                let code = if graphic {
                                    "required-graphic-list"
                                } else {
                                    "required-text-list"
                                };
                                missing.insert((
                                    path,
                                    code,
                                    format!("List {reference} is unavailable or ambiguous."),
                                ));
                            }
                        }
                        for (k, v) in entries {
                            visit.push((k, v));
                        }
                    }
                    Value::Array(values) => visit.extend(values.iter().map(|v| (key, v))),
                    Value::String(s)
                        if matches!(
                            key,
                            "Graphic"
                                | "AlternateGraphic"
                                | "GraphicName"
                                | "Value"
                                | "AlternateValue"
                                | "Default"
                        ) =>
                    {
                        if let Some(name) = s.strip_prefix("GraphicCollection.")
                            && !doc.graphics.contains_key(name)
                        {
                            missing.insert((
                                path,
                                "required-graphic",
                                format!("{s} is unavailable or ambiguous."),
                            ));
                        }
                    }
                    _ => {}
                }
                if missing.len() >= 256 {
                    break;
                }
            }
            if missing.len() >= 256 {
                break;
            }
        }
        if missing.len() >= 256 {
            break;
        }
    }
    if !missing.is_empty() {
        return Err(Incomplete(
            missing
                .into_iter()
                .map(|(path, code, message)| {
                    json!({
                        "path":path,"code":code,"message":message
                    })
                })
                .collect(),
        )
        .into());
    }
    Ok(())
}
