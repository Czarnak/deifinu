//! Recover the common screen from undo bytes, never by assuming that the
//! original TIA baseline was the user's last save. Keep requests indivisible.
use super::*;
use deifinu::projection;
use sha2::{Digest, Sha256};

type Key = (String, String);
type Items = BTreeMap<Key, Value>;
struct Snapshot {
    shell: Vec<u8>,
    items: Items,
}

// Accept the same screen, layers, z-order, names and object types only.
// Keep grouped subtrees as units. An unaddressable child cannot be merged.
fn split(bytes: &[u8], name: &str) -> Result<Snapshot> {
    ensure!(
        bytes.len() <= 4 * 1024 * 1024,
        "Screen too large for object comparison"
    );
    let mut budget = 200_000;
    let mut doc = projection::parse(std::str::from_utf8(bytes)?, &mut budget)?;
    let screens = doc["Screens"].as_object_mut().context("Missing screens")?;
    ensure!(screens.len() == 1, "Ambiguous screen");
    let layers = screens.get_mut(name).context("Changed screen")?["Layers"]
        .as_object_mut()
        .context("Missing layers")?;
    let mut items = Items::new();
    let mut names = BTreeSet::new();
    for (layer, body) in layers {
        if let Some(children) = body.get_mut("Items") {
            for (name, item) in children.as_object_mut().context("Invalid items")? {
                ensure!(names.insert(name.to_lowercase()), "Ambiguous item");
                let kind = item["ObjectType"]
                    .as_str()
                    .context("Invalid type")?
                    .to_owned();
                let original = std::mem::replace(item, Value::String(kind));
                items.insert((layer.clone(), name.clone()), original);
            }
        }
    }
    // Serialized mapping order matters, including layer and sibling order.
    Ok(Snapshot {
        shell: serde_json::to_vec(&doc)?,
        items,
    })
}

struct Choice {
    steps: BTreeSet<usize>,
    conflict: bool,
    local: Option<bool>,
    preview: Vec<(String, String, String)>,
}

pub(super) struct Merge {
    screen: String,
    pub source: String,
    view: String,
    choices: BTreeMap<Key, Choice>,
    pub adjusted: BTreeMap<usize, Value>,
}

fn preview(v: &Value) -> String {
    let value = v.to_string();
    if value.chars().count() > 128 {
        format!("{}…", value.chars().take(128).collect::<String>())
    } else {
        value
    }
}

impl Merge {
    pub fn inspect(
        current: &Project,
        disk: &Project,
        steps: &[Step],
        overlap: &BTreeSet<usize>,
        changed: &BTreeMap<String, &'static str>,
    ) -> Result<Self> {
        ensure!(
            !overlap.is_empty() && overlap.len() <= 50 && steps.iter().all(|s| s.reverse.is_some()),
            "Missing undo history"
        );
        let first = &steps[*overlap.first().unwrap()];
        let screen = first.request["screen"]
            .as_str()
            .context("Not a screen edit")?;
        let old = current.screen(screen)?;
        let new = disk.screen(screen)?;
        ensure!(
            old.name == new.name
                && old.source_path == new.source_path
                && old.view_path == new.view_path,
            "Changed screen"
        );
        let source = format!("source/{}", old.source_path);
        let view = old.view_path.clone();
        let package = source.to_lowercase();
        let stem = package.strip_suffix(".hmi.yml").context("Unknown source")?;
        ensure!(
            changed.get(&source) == Some(&"Changed")
                && changed.get(&view) == Some(&"Changed")
                && !changed
                    .keys()
                    .any(|p| p != &source && p.to_lowercase().starts_with(stem)),
            "Changed companion or projection"
        );
        let before = first
            .reverse
            .as_ref()
            .and_then(|r| r.get(&source))
            .and_then(Option::as_ref)
            .context("No common source")?;
        ensure!(
            current
                .saved_files()
                .get(&source)
                .context("Unknown source")?
                .version
                == format!("{:X}", Sha256::digest(before)),
            "Invalid base"
        );
        let base = split(before, &old.name)?;
        let local = split(&current.read(&source)?, &old.name)?;
        let disk = split(&disk.read(&source)?, &old.name)?;
        ensure!(
            base.shell == local.shell && base.shell == disk.shell,
            "Changed screen structure"
        );
        let mut choices = BTreeMap::<Key, Choice>::new();
        for index in overlap {
            let step = &steps[*index];
            let rev = step.reverse.as_ref().unwrap();
            ensure!(
                rev.len() == 2
                    && rev.contains_key(&view)
                    && rev.contains_key(&source)
                    && current.screen(text(&step.request["screen"]))?.source_path
                        == old.source_path,
                "Mixed package"
            );
            let mut selected = None;
            for op in array(&step.request["operations"]) {
                ensure!(
                    matches!(
                        text(&op["op"]),
                        "setProperty"
                            | "setTypedProperty"
                            | "moveItem"
                            | "resizeItem"
                            | "moveItemBy"
                            | "setItemPoints"
                    ),
                    "Unsupported edit"
                );
                let item = op["item"].as_str().context("Missing item")?;
                let key = base
                    .items
                    .keys()
                    .find(|(layer, n)| n == item && op["layer"].as_str().is_none_or(|l| l == layer))
                    .context("Ambiguous item")?;
                ensure!(selected.is_none_or(|k| k == key), "Mixed batch");
                selected = Some(key);
            }
            let key = selected.context("Missing edit")?;
            let a = &base.items[key];
            let b = &local.items[key];
            let c = &disk.items[key];
            ensure!(
                a != b && b != c && a["ObjectType"] != "HmiGroup",
                "Unsupported target"
            );
            let choice = choices.entry(key.clone()).or_insert_with(|| Choice {
                steps: BTreeSet::new(),
                conflict: a != c,
                local: (a == c).then_some(true),
                preview: vec![],
            });
            choice.steps.insert(*index);
        }
        let mut adjusted = BTreeMap::new();
        for (key, original) in &base.items {
            let draft = &local.items[key];
            let remote = &disk.items[key];
            if let Some(choice) = choices.get_mut(key) {
                // A relative drag must end at the reviewed coordinates even
                // when the same object was moved on disk. Correct only the
                // first relative delta on a simple box. The final document
                // must still match the selected objects exactly.
                if choice.conflict
                    && let Some(&first) = choice.steps.first()
                {
                    let mut request = steps[first].request.clone();
                    let op = &mut request["operations"][0];
                    if op["op"] == "moveItemBy" {
                        for (key, delta) in [("Left", "dx"), ("Top", "dy")] {
                            let read = |v: &Value| {
                                number(&v[key])
                                    .filter(|n| n.fract() == 0. && n.abs() <= (i32::MAX as f64))
                                    .map(|n| n as i64)
                                    .context("Not a simple box")
                            };
                            let distance = op[delta].as_i64().context("Unsupported distance")?
                                + read(original)?
                                - read(remote)?;
                            op[delta] = Value::from(distance);
                        }
                        adjusted.insert(first, request);
                    }
                }
                let keys: BTreeSet<_> = [original, draft, remote]
                    .iter()
                    .flat_map(|v| v.as_object().unwrap().keys())
                    .collect();
                for k in keys {
                    if draft.get(k) != original.get(k) || remote.get(k) != original.get(k) {
                        ensure!(choice.preview.len() < 64, "Too many changed properties");
                        choice
                            .preview
                            .push((k.clone(), preview(&draft[k]), preview(&remote[k])));
                    }
                }
            } else {
                ensure!(original == draft, "Unidentified edit");
            }
        }
        Ok(Self {
            screen: old.name.clone(),
            source,
            view,
            choices,
            adjusted,
        })
    }

    pub fn ready(&self) -> bool {
        self.choices.values().all(|c| c.local.is_some())
    }
    pub fn retained(&self, index: usize) -> bool {
        self.choices
            .values()
            .any(|c| c.local == Some(true) && c.steps.contains(&index))
    }
    pub fn member(&self, path: &str) -> bool {
        path == self.source || path == self.view
    }

    pub fn validate(&self, current: &Project, next: &Project, saved: &[u8]) -> Result<()> {
        let local = split(&current.read(&self.source)?, &self.screen)?;
        let mut expected = split(saved, &self.screen)?;
        for (key, choice) in &self.choices {
            if choice.local == Some(true) {
                expected.items.insert(key.clone(), local.items[key].clone());
            }
        }
        let result = split(&next.read(&self.source)?, &self.screen)?;
        ensure!(
            result.shell == expected.shell && result.items == expected.items,
            "The selected operations cannot reproduce these objects exactly. Nothing was changed. Keep disk versions or export the current draft."
        );
        Ok(())
    }

    pub fn show(&mut self, ui: &mut egui::Ui) {
        section(ui, "Changes by object");
        ui.label("Choose a version for each conflict. Independent edits are retained. The app will check the resulting objects again before replacing the recovery copy.");
        for ((layer, item), choice) in &mut self.choices {
            ui.group(|ui| {
                ui.strong(format!("{} / {layer} / {item}", self.screen));
                for (field, local, remote) in &choice.preview {
                    ui.monospace(format!("{field}   Draft {local}   Disk {remote}"));
                }
                if choice.conflict {
                    ui.horizontal_wrapped(|ui| {
                        ui.selectable_value(&mut choice.local, Some(true), "Keep my edit");
                        ui.selectable_value(&mut choice.local, Some(false), "Keep disk version");
                    });
                } else {
                    ui.weak("Independent draft edit");
                }
            });
        }
    }
}

#[cfg(test)]
impl Merge {
    pub fn pick(&mut self, local: bool) {
        for choice in self.choices.values_mut().filter(|c| c.conflict) {
            choice.local = Some(local);
        }
    }
}
