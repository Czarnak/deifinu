use super::{Diagnostic, Workspace, catalog::Selected, ordinal, parent, visit};
use crate::ordinal_path_key;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

#[derive(Default)]
pub(super) struct Resources<'a> {
    pub(super) paths: HashSet<&'a str>,
    pub(super) languages: BTreeSet<String>,
    categories: Vec<Value>,
    issues: HashMap<(&'static str, &'static str, String), usize>,
    devices: HashSet<&'a str>,
}

impl<'a> Resources<'a> {
    pub(super) fn collect(ws: &'a Workspace, selected: &[Selected<'a>]) -> Self {
        let devices = selected
            .iter()
            .filter_map(|s| ws.packages[s.path].scope.strip_prefix("device:"))
            .collect();
        let mut resources = Self {
            devices,
            ..Self::default()
        };
        // Use the nearest known device. In particular a root-level Screens folder
        // must never pull in resources belonging to another nested HMI.
        let mut tags_by_device: HashMap<&str, HashSet<String>> = HashMap::new();
        let mut tables = vec![];
        let mut count = 0;
        for path in &ws.tags {
            if let Some(device) = device_for(ws, path)
                && resources.devices.contains(device)
            {
                tables.push(path.as_str());
                let names = tags_by_device.entry(device).or_default();
                if let Some(tags) = ws.sources[path].document["TagTables"].as_object() {
                    count += tags.len();
                    for table in tags.values() {
                        for group in ["SimpleTags", "StructureTags", "ArrayTags"] {
                            tag_names(&table[group], "", names);
                        }
                    }
                }
            }
        }
        resources.category("HMI tag tables", count, tables, None);
        resources.types(ws);
        for kind in [
            "Connections",
            "Text lists",
            "Graphic lists",
            "Project graphics",
        ] {
            resources.category(kind, 0, vec![], None);
        }

        let mut scripts = vec![];
        let mut count = 0;
        let mut partial = false;
        for (path, module) in &ws.scripts {
            if device_for(ws, path).is_some_and(|device| resources.devices.contains(device)) {
                count += 1;
                scripts.push(path.as_str());
                if let Some(module) = module {
                    scripts.push(module);
                } else {
                    partial = true;
                }
            }
        }
        resources.category(
            "Global scripts",
            count,
            scripts,
            partial.then_some("Some script modules lack their JavaScript companion."),
        );
        for s in selected {
            let package = &ws.packages[s.path];
            for path in package.companions[..2].iter().flatten() {
                visit(&ws.sources[path].document, &mut |key, value| {
                    if key == "Languages"
                        && let Some(languages) = value.as_array()
                    {
                        resources.languages.extend(
                            languages
                                .iter()
                                .filter_map(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned),
                        );
                    }
                });
            }
            let names = package
                .scope
                .strip_prefix("device:")
                .and_then(|device| tags_by_device.get(device));
            visit(&ws.sources[s.path].document, &mut |key, node| {
                if let Some(value) = node.as_str() {
                    resources.check_reference(key, value, names);
                }
            });
        }
        resources
    }

    fn types(&mut self, ws: &'a Workspace) {
        let mut types = vec![];
        let mut by_file = HashMap::<String, BTreeSet<&str>>::new();
        for (path, source) in &ws.sources {
            if !device_for(ws, path).is_some_and(|device| self.devices.contains(device)) {
                continue;
            }
            if let Some(definitions) = source.document["StructureTagTypes"].as_object() {
                types.push((path.as_str(), definitions.len()));
            }
            if path.to_ascii_lowercase().ends_with(".libint")
                && let Some(entries) = source.document["DocumentHash"].as_array()
            {
                for item in entries {
                    if let Some(name) = item["FileName"].as_str()
                        && !name.contains('/')
                    {
                        let key = if parent(path).is_empty() {
                            name.to_owned()
                        } else {
                            format!("{}/{name}", parent(path))
                        };
                        by_file
                            .entry(ordinal_path_key(&key))
                            .or_default()
                            .insert(path);
                    }
                }
            }
        }

        types.sort_unstable_by(|(a, _), (b, _)| ordinal(a, b));
        let mut files: Vec<_> = types.iter().map(|(path, _)| *path).collect();
        let mut count = 0;
        let mut partial = false;
        for (path, definitions) in types {
            count += definitions;
            let Some(paths) = by_file
                .get(&ordinal_path_key(path))
                .filter(|paths| paths.len() == 1)
            else {
                partial = true;
                continue;
            };
            let integrity = *paths.first().unwrap();
            files.push(integrity);
            let meta = format!(
                "{}.libinfo",
                &integrity[..integrity.len() - ".libint".len()]
            );
            if let Some(path) = ws.indexed_path(&meta) {
                files.push(path);
            } else {
                partial = true;
            }
        }
        self.category(
            "HMI user data types",
            count,
            files,
            partial
                .then_some("Some definitions lack an unambiguous exported library companion set."),
        );
    }

    fn category(
        &mut self,
        kind: &str,
        count: usize,
        mut files: Vec<&'a str>,
        detail: Option<&str>,
    ) {
        let mut seen = HashSet::new();
        files.retain(|path| seen.insert(*path));
        self.paths.extend(&files);
        let (status, count, detail) = if files.is_empty() {
            (
                "unavailable",
                None,
                Some("No supported source for this category in the selected device export."),
            )
        } else {
            (
                if detail.is_some() {
                    "partial"
                } else {
                    "included"
                },
                Some(count),
                detail,
            )
        };
        self.categories
            .push(json!({"kind":kind,"status":status,"count":count,"files":files,"detail":detail}));
    }

    fn check_reference(&mut self, key: &str, value: &str, names: Option<&HashSet<String>>) {
        static INDEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([0-9]+)\]").unwrap());
        let (kind, status) = if key == "Tag" {
            let issue = if value.is_empty() {
                "empty"
            } else if value.starts_with('@') {
                "builtIn"
            } else if let Some(names) = names {
                if names.contains(&INDEX.replace_all(value, ".$1").to_lowercase()) {
                    return;
                }
                "unresolved"
            } else {
                "unavailable"
            };
            ("HMI tag", issue)
        } else if value.starts_with("GraphicCollection.") {
            ("Project graphic", "unavailable")
        } else if key == "ResourceList" && !value.is_empty() {
            ("Resource list", "unavailable")
        } else {
            return;
        };
        *self
            .issues
            .entry((kind, status, value.to_owned()))
            .or_default() += 1;
    }

    pub(super) fn report(&self, diagnostics: &mut Vec<Diagnostic>) -> Value {
        let mut issues = vec![];
        let mut ordered: Vec<_> = self.issues.iter().collect();
        ordered.sort_unstable_by(|(a, _), (b, _)| {
            ordinal(a.0, b.0)
                .then_with(|| ordinal(a.1, b.1))
                .then_with(|| ordinal(&a.2, &b.2))
        });
        for ((kind, status, reference), count) in ordered {
            if *kind == "Resource list" {
                diagnostics.push(Diagnostic::new(
                    "resource-list-unavailable",
                    "lists/index.json",
                    format!("Could not resolve resource list '{reference}' ({count} references)."),
                ));
            }
            issues.push(json!({"kind":kind,"status":status,"reference":reference,"count":count}));
        }
        json!({
            "scope": if self.devices.is_empty() { "unknown" } else { "partial" },
            "languages":self.languages, "categories":self.categories, "referenceIssues": issues
        })
    }
}

fn device_for<'a>(ws: &'a Workspace, path: &str) -> Option<&'a str> {
    let path = ordinal_path_key(path);
    let mut folder = parent(&path);
    while !folder.is_empty() {
        if let Some(device) = ws.devices.get(folder) {
            return Some(device);
        }
        folder = parent(folder);
    }
    ws.devices.get(".").map(String::as_str)
}

fn tag_names(group: &Value, prefix: &str, names: &mut HashSet<String>) {
    if let Some(group) = group.as_object() {
        for (segment, node) in group {
            if segment.is_empty()
                || !node.is_object()
                || (!prefix.is_empty() && !segment.starts_with('.'))
            {
                continue;
            }
            let name = format!("{prefix}{segment}");
            names.insert(name.to_lowercase());
            tag_names(node, &name, names);
        }
    }
}
