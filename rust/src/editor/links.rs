use super::*;
use crate::bundle::{array, validate_faceplate};

/// Schema 0.6 links bind each nested container to one exact bundle-local
/// definition. Keep the same depth and identity rules as the web renderer.
pub fn validate_links(
    references: &[Value],
    mut read: impl FnMut(&str) -> Result<Value>,
) -> Result<()> {
    let mut definitions = BTreeMap::new();
    for entry in references {
        let path = entry["path"].as_str().context("Missing faceplate path.")?;
        ensure!(
            !definitions.contains_key(path),
            "Duplicate faceplate path '{path}'."
        );
        let definition = read(path)?;
        validate_faceplate(&definition)?;
        definitions.insert(path, (entry, definition));
    }
    let mut edges = BTreeMap::new();
    for (&path, (entry, definition)) in &definitions {
        let mut ids = BTreeSet::new();
        let mut repeated = BTreeSet::new();
        let mut containers = BTreeMap::new();
        for item in array(&definition["screenItems"]) {
            let id = match &item["elementId"] {
                Value::String(id) => id.to_owned(),
                Value::Number(id) if id.is_i64() => id.to_string(),
                _ => String::new(),
            };
            if !ids.insert(id.clone()) {
                repeated.insert(id.clone());
            }
            if item["type"] == "HmiFaceplateContainer" {
                let token = item["properties"]["ContainedType"]
                    .as_str()
                    .context("Missing container type.")?;
                ensure!(
                    !id.is_empty() && !token.is_empty(),
                    "A nested container requires an ID and exact type."
                );
                containers.insert(id, token);
            }
        }
        ensure!(
            containers.keys().all(|id| !repeated.contains(id)),
            "Duplicate container ID in '{path}'."
        );
        let mut children = Vec::new();
        for child in optional(entry, "children")? {
            let id = child["itemId"]
                .as_str()
                .context("Missing nested item ID.")?;
            let token = containers
                .remove(id)
                .context("Unknown or duplicate nested item ID.")?;
            let target = child["path"].as_str().context("Missing nested path.")?;
            let (reference, object) = definitions
                .get(target)
                .context("Unknown nested definition.")?;
            let hash = child["contentHash"]
                .as_str()
                .context("Missing nested hash.")?;
            ensure!(
                paths::is_hash(hash)
                    && reference["contentHash"]
                        .as_str()
                        .is_some_and(|s| hash.eq_ignore_ascii_case(s))
                    && child["containedType"] == token
                    && reference["containedType"] == token
                    && object["compiledName"] == token
                    && ["type", "version"].iter().all(|key| child[*key].is_string()
                        && child[*key] == reference[*key]
                        && child[*key] == object[*key]),
                "Invalid nested faceplate link in '{path}'."
            );
            children.push(target);
        }
        ensure!(
            containers.is_empty(),
            "Missing nested faceplate link in '{path}'."
        );
        let mut remapped = BTreeSet::new();
        for mapping in optional(entry, "listRemappings")? {
            let source = &mapping["source"];
            ensure!(
                mapping["kind"].is_string()
                    && source.is_object()
                    && remapped.insert(
                        json!([
                            mapping["kind"],
                            source["name"],
                            source["objectId"],
                            source["elementId"]
                        ])
                        .to_string()
                    ),
                "Invalid or duplicate list remapping in '{path}'."
            );
        }
        edges.insert(path, children);
    }
    let mut depths = BTreeMap::new();
    for &path in edges.keys() {
        depth(path, &edges, &mut depths, 0)?;
    }
    Ok(())
}

fn optional<'a>(entry: &'a Value, key: &str) -> Result<&'a [Value]> {
    if let Some(value) = entry.get(key) {
        let entries = array(value);
        ensure!(!entries.is_empty(), "Invalid faceplate {key}.");
        Ok(entries)
    } else {
        Ok(&[])
    }
}

fn depth<'a>(
    path: &'a str,
    edges: &BTreeMap<&'a str, Vec<&'a str>>,
    depths: &mut BTreeMap<&'a str, usize>,
    ancestors: usize,
) -> Result<usize> {
    ensure!(
        ancestors < 8,
        "Cyclic or too deeply nested faceplate at '{path}'."
    );
    if let Some(&known) = depths.get(path) {
        ensure!(
            ancestors + known <= 8,
            "Too deeply nested faceplate at '{path}'."
        );
        return Ok(known);
    }
    let mut height = 1;
    for child in &edges[path] {
        height = height.max(1 + depth(child, edges, depths, ancestors + 1)?);
    }
    depths.insert(path, height);
    Ok(height)
}
