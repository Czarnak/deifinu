//! A desktop save can combine a registry package with staged project edits.
//! Only numbered, content-addressed folders have this transaction shape.
use super::*;
use crate::ordinal_path_key;

fn sequence(path: &str) -> Option<&str> {
    let (parent, rest) = path.split_once('/')?;
    let (number, _) = rest.split_once('/')?;
    (parent.eq_ignore_ascii_case("faceplates")
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit()))
    .then_some(number)
}

pub(in crate::editor) fn numbered(path: &str) -> bool {
    sequence(path).is_some()
}

// The web editor takes the next number after all existing folders, including
// unreferenced ones. A gap before a new package is therefore legitimate.
pub(super) fn first_number(previous: &[Value], first: &Value) -> Result<u64> {
    let number = sequence(field(first, "path")?)
        .context("Missing desktop faceplate number.")?
        .parse::<u64>()?;
    ensure!(number > 0, "Invalid desktop faceplate number.");
    for entry in previous {
        let files = array(&entry["files"]).iter().filter_map(Value::as_str);
        for path in std::iter::once(field(entry, "path")?).chain(files) {
            if let Some(used) = sequence(path) {
                ensure!(
                    used.parse::<u64>()? < number,
                    "Reused desktop faceplate folder."
                );
            }
        }
    }
    Ok(number)
}

pub(super) fn manifest_changes(base: &Value, full: &Value, expected: &mut Value) -> Result<()> {
    if base["name"] != full["name"] {
        let name = field(full, "name")?;
        ensure!(name == name.trim(), "Invalid desktop project name.");
        expected["name"] = json!(name);
    }
    if base["registry"].is_null() && full["registry"].is_string() {
        expected["registry"] = json!(field(full, "registry")?);
    }
    // Schema 0.6 already supports children, so adding another package does
    // not create a producer field in a desktop bundle that lacks one.
    if base["schemaVersion"] == "0.6" && base.get("producer").is_none() {
        expected
            .as_object_mut()
            .context("Invalid bundle manifest.")?
            .remove("producer");
    } else if base["schemaVersion"] != "0.6"
        && expected["schemaVersion"] == "0.6"
        && base["producer"].is_null()
    {
        expected["producer"] = json!({"name":"Deifinu","version":"0.1.0"});
    }
    desktop_edits(base, full)?;
    for key in ["screens", "sources", "resources"] {
        if let Some(paths) = full["contents"].get(key) {
            expected["contents"][key] = paths.clone();
        }
    }
    Ok(())
}

// Both history and interrupted journals must distinguish editable files from
// unrelated ones, including files moved between retained source inventories.
pub(in crate::editor) fn desktop_edits(base: &Value, full: &Value) -> Result<BTreeSet<String>> {
    let mut allowed = BTreeSet::new();
    let mut unchanged = Vec::new();
    for contents in [&base["contents"], &full["contents"]] {
        let mut other = BTreeSet::new();
        for view in bundle::list(contents, "screens")? {
            ensure!(!reserved(view), "A faceplate cannot also be a screen.");
            if !view.starts_with("screens/") {
                other.insert(("screens", view));
            }
            allowed.insert(view.to_owned());
        }
        let sources = bundle::list(contents, "sources")?;
        let package: BTreeSet<_> = sources
            .iter()
            .filter(|path| {
                path.starts_with("source/") && path.to_ascii_lowercase().ends_with(SCREEN_SUFFIX)
            })
            .flat_map(|path| readiness::package_paths(path))
            .map(|path| ordinal_path_key(&path))
            .collect();
        let resources = if contents.get("resources").is_some() {
            bundle::list(contents, "resources")?
        } else {
            Vec::new()
        };
        for (key, paths) in [("sources", sources), ("resources", resources)] {
            for source in paths {
                let lower = source.to_ascii_lowercase();
                let yaml = lower.ends_with(".hmi.yml");
                let script = lower.ends_with(".hmi.js");
                let editable = source.starts_with("source/")
                    && (package.contains(&ordinal_path_key(source))
                        || (yaml && lower.contains("/hmi tags/"))
                        || ((yaml || script) && lower.contains("/scripts/")));
                if !editable {
                    other.insert((key, source));
                }
                // Renaming a global script can rewrite imports in any
                // retained module, but cannot create or remove those callers.
                if editable || (source.starts_with("source/") && script) {
                    allowed.insert(source.to_owned());
                }
            }
        }
        unchanged.push(other);
    }
    ensure!(
        unchanged[0] == unchanged[1],
        "Unrelated files changed in the desktop faceplate transaction."
    );
    if base["contents"]["screens"] != full["contents"]["screens"]
        || base["contents"]["sources"] != full["contents"]["sources"]
    {
        allowed.insert(METADATA.to_owned());
    }
    Ok(allowed)
}
