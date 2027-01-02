use super::{Workspace, decode_text, ordinal, screen_root};
use crate::{ordinal_path_key, projection};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Serialize)]
pub(super) struct Screen {
    path: String,
    name: String,
    dependencies: Vec<Dependency>,
    pub(super) diagnostics: Vec<String>,
}

#[derive(Serialize, PartialEq, Eq, PartialOrd, Ord)]
struct Dependency {
    path: String,
    reason: &'static str,
}

#[derive(Serialize)]
pub(super) struct Selected<'a> {
    pub(super) path: &'a str,
    name: &'a str,
    explicit: bool,
    reasons: Vec<Reason<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reason<'a> {
    source_path: &'a str,
    reason: &'static str,
}

pub(super) fn resolve(ws: &Workspace) -> Result<BTreeMap<String, Screen>> {
    let mut by_scope = HashMap::new();
    let mut screens = BTreeMap::new();
    for (path, package) in &ws.packages {
        if let Some((name, _)) = screen_root(&ws.sources[path].document) {
            by_scope
                .entry((&package.scope, ordinal_path_key(name)))
                .or_insert_with(Vec::new)
                .push((name, path));
            screens.insert(
                path.clone(),
                Screen {
                    path: path.clone(),
                    name: name.into(),
                    dependencies: Vec::new(),
                    diagnostics: Vec::new(),
                },
            );
        }
    }

    for (path, screen) in &mut screens {
        let package = &ws.packages[path];
        let mut diagnostics = BTreeSet::new();
        let mut dependencies = BTreeSet::new();
        for (target, reason) in references(ws, path, &screen.name)? {
            let Some(name) = target else {
                diagnostics.insert(format!(
                    "{reason} target is computed or unsupported. Select the target screen manually."
                ));
                continue;
            };
            let Some(candidates) = by_scope.get(&(&package.scope, ordinal_path_key(&name))) else {
                diagnostics.insert(format!(
                    "{reason} target “{name}” was not found in the source device or folder."
                ));
                continue;
            };
            // Prefer a unique exact spelling. Fall back only if there is one candidate.
            let mut matching = candidates
                .iter()
                .filter(|(candidate, _)| *candidate == name);
            let dependency = match (matching.next(), matching.next()) {
                (Some((_, path)), None) => *path,
                (None, _) if candidates.len() == 1 => candidates[0].1,
                _ => {
                    diagnostics.insert(format!(
                        "{reason} target “{name}” is ambiguous. Select the target screen manually."
                    ));
                    continue;
                }
            };
            if path != dependency {
                dependencies.insert(Dependency {
                    path: dependency.clone(),
                    reason,
                });
            }
        }
        screen.diagnostics.extend(diagnostics);
        screen.diagnostics.sort_unstable_by(|a, b| ordinal(a, b));
        screen.dependencies.extend(dependencies);
        screen.dependencies.sort_unstable_by(|a, b| {
            ordinal(&a.path, &b.path).then_with(|| a.reason.cmp(b.reason))
        });
    }
    Ok(screens)
}

pub(super) fn scalar_document(text: &str, events: &mut usize) -> Result<Value> {
    projection::parse_with(text, events, |_, text, _| Value::String(text))
}

pub(super) fn references(
    ws: &Workspace,
    path: &str,
    name: &str,
) -> Result<Vec<(Option<String>, &'static str)>> {
    let source = &ws.sources[path];
    let raw;
    let mut targets = Vec::new();
    windows(&source.document["Screens"][name], &mut targets);
    if targets
        .iter()
        .any(|target| matches!(target, Value::Bool(_) | Value::Number(_) | Value::Null))
    {
        // The projection needs typed properties, but screen names use the YAML
        // scalar spelling (e.g. True, NULL or ~). Revisit only affected screens
        // from the same bytes already admitted under the workspace event limit.
        let text = decode_text(&source.bytes).context("Could not decode the SIMATIC SD text.")?;
        raw = scalar_document(&text, &mut 2_000_000)?;
        targets.clear();
        windows(&raw["Screens"][name], &mut targets);
    }
    let mut references = Vec::new();
    for target in targets {
        match target {
            Value::String(name) if !name.is_empty() => {
                references.push((Some(name.clone()), "Screen window"))
            }
            Value::Array(_) | Value::Object(_) => references.push((None, "Screen window")),
            _ => {}
        }
    }
    for module in ws.packages[path].companions[2..].iter().flatten() {
        let text = String::from_utf8_lossy(&ws.sources[module].bytes);
        references.extend(projection::script_targets(&text));
    }
    Ok(references)
}

fn windows<'a>(node: &'a Value, out: &mut Vec<&'a Value>) {
    if node["ObjectType"] == "HmiScreenWindow"
        && let Some(target) = node.get("Screen")
    {
        out.push(target);
    }
    for key in ["Layers", "Items"] {
        if let Some(children) = node[key].as_object() {
            for child in children.values() {
                windows(child, out);
            }
        }
    }
}

impl Workspace {
    pub(super) fn ordered_screen_paths(&self) -> Vec<String> {
        let mut paths: Vec<_> = self.screens.keys().cloned().collect();
        paths.sort_unstable_by(|a, b| ordinal(a, b));
        paths
    }

    pub fn plan(&self, selected: &[String], excluded: &[String]) -> Result<Value> {
        Ok(json!({"screens": self.select(selected, excluded)?}))
    }

    fn lookup(&self, value: &str) -> Result<&Screen> {
        ensure!(
            !value.trim().is_empty(),
            "Choose a screen name or a workspace-relative screen path."
        );
        let requested = value.replace('\\', "/");
        if let Some(path) = self.indexed_path(&requested)
            && self.packages.contains_key(path)
        {
            return self.screens.get(path).ok_or_else(|| {
                anyhow::anyhow!(
                    "The selected screen '{requested}' is invalid. See the workspace diagnostics."
                )
            });
        }
        let key = ordinal_path_key(value);
        let mut matches = self
            .screens
            .values()
            .filter(|screen| ordinal_path_key(&screen.name) == key);
        let Some(screen) = matches.next() else {
            bail!(
                "A selected screen was not found in the workspace catalog. See the workspace diagnostics for invalid sources."
            );
        };
        ensure!(
            matches.next().is_none(),
            "A selected screen name is ambiguous. Use its workspace-relative path."
        );
        Ok(screen)
    }

    pub(super) fn select(
        &self,
        selected: &[String],
        excluded: &[String],
    ) -> Result<Vec<Selected<'_>>> {
        let mut order = vec![];
        let mut positions = HashMap::new();
        for name in selected {
            let screen = self.lookup(name)?;
            if !positions.contains_key(screen.path.as_str()) {
                positions.insert(screen.path.as_str(), order.len());
                order.push(Selected {
                    path: &screen.path,
                    name: &screen.name,
                    explicit: true,
                    reasons: vec![],
                });
            }
        }
        // Resolve all explicit arguments first so the first invalid selection
        // takes precedence over any invalid exclusions, as in the desktop.
        let excluded = excluded
            .iter()
            .map(|name| Ok(self.lookup(name)?.path.as_str()))
            .collect::<Result<HashSet<_>>>()?;
        // Breadth first, one record per path. Explicit choices override exclusions.
        let mut pos = 0;
        while pos < order.len() {
            let source_path = order[pos].path;
            for dep in &self.screens[source_path].dependencies {
                if excluded.contains(dep.path.as_str()) {
                    continue;
                }
                let index = *positions.entry(dep.path.as_str()).or_insert_with(|| {
                    let target = &self.screens[&dep.path];
                    order.push(Selected {
                        path: &target.path,
                        name: &target.name,
                        explicit: false,
                        reasons: vec![],
                    });
                    order.len() - 1
                });
                if !order[index].explicit {
                    order[index].reasons.push(Reason {
                        source_path,
                        reason: dep.reason,
                    });
                }
            }
            pos += 1;
        }
        Ok(order)
    }
}
