//! Join VCI names to compiled object IDs only where the screen, item, property
//! and converter slot all agree. Compiled names remain authoritative.
use super::graphic_screen::Compiled;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[cfg(test)]
mod tests;

#[derive(Default)]
pub(super) struct Joined {
    pub names: HashMap<u32, String>,
    pub diagnostics: Vec<Value>,
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
struct Property<'a> {
    item: &'a str,
    property: &'static str,
}

struct Binding<'a> {
    key: Property<'a>,
    kind: u8,
    default: Option<&'a str>,
    entries: Vec<Option<&'a str>>,
}

#[derive(Default)]
struct Vci<'a> {
    statics: Vec<(Property<'a>, &'a str)>,
    converters: Vec<Binding<'a>>,
}

fn property(name: &str) -> Option<&'static str> {
    match name {
        "Graphic" => Some("Graphic"),
        "AlternateGraphic" => Some("AlternateGraphic"),
        _ => None,
    }
}

fn name(value: &Value) -> Option<&str> {
    value
        .as_str()?
        .strip_prefix("GraphicCollection.")
        .filter(|s| !s.is_empty())
}

impl<'a> Vci<'a> {
    fn read(screen: &'a str, root: &'a Value, slots: &mut usize) -> Result<Self> {
        let mut refs = Self::default();
        let definitions = &root["ValueConverters"];
        refs.item(screen, root, definitions, slots)?;
        for (_, layer) in root["Layers"].as_object().into_iter().flatten() {
            refs.children(layer, definitions, slots)?;
        }
        Ok(refs)
    }

    fn children(
        &mut self,
        node: &'a Value,
        definitions: &'a Value,
        slots: &mut usize,
    ) -> Result<()> {
        for (item, child) in node["Items"].as_object().into_iter().flatten() {
            if !item.is_empty() && child.is_object() {
                self.item(item, child, definitions, slots)?;
            }
        }
        Ok(())
    }

    fn item(
        &mut self,
        item: &'a str,
        node: &'a Value,
        definitions: &'a Value,
        slots: &mut usize,
    ) -> Result<()> {
        for (field, value) in node.as_object().into_iter().flatten() {
            if let Some(property) = property(field)
                && let Some(graphic) = name(value)
            {
                self.statics.push((Property { item, property }, graphic));
            }
        }
        for (key, dynamic) in node["Dynamics"].as_object().into_iter().flatten() {
            let kind = match dynamic["ObjectType"].as_str() {
                Some("HmiTagDynamic") => 1,
                Some("HmiExpressionDynamic") => 7,
                _ => continue,
            };
            let target = dynamic["Property"]
                .as_str()
                .map_or(key.as_str(), |s| s.trim_start_matches('.'));
            let Some(property) = property(target) else {
                continue;
            };
            let source = &dynamic["ValueConverter"];
            let converter = source.as_str().map_or(source, |s| &definitions[s]);
            let default = name(&converter["Default AS Ref"]);
            let rows = converter["Entries"].as_object();
            // A large converter may be shared by many dynamic properties.
            let count = rows.map_or(0, |r| r.len());
            ensure!(
                *slots >= count,
                "Graphic converter expansion exceeds the workspace limit."
            );
            *slots -= count;
            let entries: Vec<_> = rows
                .into_iter()
                .flat_map(|r| r.values())
                .map(|row| name(&row["Value AS Ref"]))
                .collect();
            if default.is_some() || entries.iter().any(Option::is_some) {
                self.converters.push(Binding {
                    key: Property { item, property },
                    kind,
                    default,
                    entries,
                });
            }
        }
        self.children(node, definitions, slots)
    }
}

struct Candidates<'a> {
    pairs: HashSet<(u32, &'a str)>,
    diagnostics: Vec<Value>,
    remaining: usize,
}

impl<'a> Candidates<'a> {
    fn candidate(&mut self, id: u32, name: &'a str) -> Result<()> {
        if self.pairs.insert((id, name)) {
            // A shared VCI converter can associate a long name with many IDs.
            // Reserve room for the name and its potential conflict diagnostic.
            let size = 2 * name.len() + 128;
            ensure!(
                size <= self.remaining,
                "Compiled graphic references exceed the bundle size limit."
            );
            self.remaining -= size;
        }
        Ok(())
    }

    fn unjoined(
        &mut self,
        screen: &str,
        key: Property<'_>,
        name: &str,
        reason: &str,
    ) -> Result<()> {
        let Property { item, property } = key;
        let size = screen.len() + item.len() + 2 * name.len() + reason.len() + 128;
        ensure!(
            size <= self.remaining,
            "Compiled graphic diagnostics exceed the bundle size limit."
        );
        self.remaining -= size;
        self.diagnostics.push(json!({
            "code":"graphic-reference-unjoined",
            "message":format!("Could not join graphic '{name}' on {screen} / {item} / {property} because {reason}."),
            "name":name,
        }));
        Ok(())
    }

    fn match_screen(
        &mut self,
        screen: &str,
        refs: Vci<'a>,
        compiled: Result<Compiled, &str>,
    ) -> Result<()> {
        let mut seen = HashSet::new();
        let duplicates: HashSet<_> = refs
            .statics
            .iter()
            .filter_map(|&(key, _)| (!seen.insert(key)).then_some(key))
            .collect();
        for (key, name) in refs.statics {
            let reason = match &compiled {
                Err(reason) => *reason,
                Ok(data) => {
                    let id = data.statics.get(&(key.item.to_owned(), key.property));
                    if data.ambiguous.contains(key.item) {
                        "the item and property pair is ambiguous"
                    } else if let Some(&id) = id {
                        if !duplicates.contains(&key) {
                            self.candidate(id, name)?;
                            continue;
                        }
                        "the item and property pair is ambiguous"
                    } else {
                        "the compiled property has no graphic reference"
                    }
                }
            };
            self.unjoined(screen, key, name, reason)?;
        }
        seen.clear();
        let duplicates: HashSet<_> = refs
            .converters
            .iter()
            .filter_map(|c| (!seen.insert(c.key)).then_some(c.key))
            .collect();
        for binding in refs.converters {
            let key = binding.key;
            let target = compiled.as_ref().map_err(|s| *s).and_then(|data| {
                if data.ambiguous.contains(key.item) {
                    return Err("the item and property converter is ambiguous");
                }
                let table = data
                    .converters
                    .get(&(key.item.to_owned(), key.property))
                    .ok_or("the compiled property has no graphic value converter")?;
                if duplicates.contains(&key) {
                    return Err("the item and property converter is ambiguous");
                }
                if table.kind != binding.kind {
                    return Err("the converter binding types differ");
                }
                Ok(table)
            });
            let table = match target {
                Ok(table) => table,
                Err(reason) => {
                    for name in binding
                        .default
                        .into_iter()
                        .chain(binding.entries.into_iter().flatten())
                    {
                        self.unjoined(screen, key, name, reason)?;
                    }
                    continue;
                }
            };
            if let Some(name) = binding.default {
                if let Some(id) = table.default {
                    self.candidate(id, name)?;
                } else {
                    self.unjoined(
                        screen,
                        key,
                        name,
                        "the compiled converter has no graphic default",
                    )?;
                }
            }
            let aligned = binding.entries.len() == table.entries.len();
            for (index, name) in binding.entries.into_iter().enumerate() {
                let Some(name) = name else { continue };
                if !aligned {
                    self.unjoined(screen, key, name, "the converter entry counts differ")?;
                } else if let Some(id) = table.entries[index] {
                    self.candidate(id, name)?;
                } else {
                    self.unjoined(
                        screen,
                        key,
                        name,
                        &format!(
                            "the compiled converter entry {} has no graphic reference",
                            index + 1
                        ),
                    )?;
                }
            }
        }
        Ok(())
    }

    fn resolve(self, authoritative: &HashMap<u32, String>, neutral: &HashSet<u32>) -> Joined {
        // The probe already reports conflicts and unreadable authoritative IDs.
        let mut joined = Joined {
            diagnostics: self.diagnostics,
            ..Joined::default()
        };
        let mut compiled_names = HashMap::new();
        // Even a blank label reserves the compiled ID. Only the filename
        // sanitizer may replace such a label with a generated stem.
        for name in authoritative.values() {
            *compiled_names.entry(name.as_str()).or_insert(0) += 1;
        }
        for (&id, name) in authoritative {
            if compiled_names.get(name.as_str()) == Some(&1) && neutral.contains(&id) {
                joined.names.insert(id, name.clone());
            }
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        let mut duplicate_ids = HashSet::new();
        let mut duplicate_names = HashSet::new();
        for &(id, name) in &self.pairs {
            if !ids.insert(id) {
                duplicate_ids.insert(id);
            }
            if !names.insert(name) {
                duplicate_names.insert(name);
            }
        }
        let mut pairs: Vec<_> = self.pairs.into_iter().collect();
        pairs.sort_unstable_by(|(a, x), (b, y)| {
            a.cmp(b)
                .then_with(|| x.encode_utf16().cmp(y.encode_utf16()))
        });
        for (id, name) in pairs {
            let known = authoritative.get(&id);
            if known.is_some_and(|s| s == name) {
                continue;
            }
            let reason = if known.is_some() || compiled_names.contains_key(name) {
                "the VCI association disagrees with the compiled name map"
            } else if duplicate_ids.contains(&id) || duplicate_names.contains(name) {
                "the joined references have more than one association"
            } else if neutral.contains(&id) {
                joined.names.insert(id, name.to_owned());
                continue;
            } else {
                joined.diagnostics.push(json!({
                    "code":"graphic-reference-unreadable",
                    "message":format!("Graphic '{name}' points to image {id}, which is missing or unreadable in the neutral library."),
                    "id":id, "name":name
                }));
                continue;
            };
            joined.diagnostics.push(json!({
                "code":"graphic-name-conflict",
                "message":format!("Could not associate graphic '{name}' with compiled image {id} because {reason}."),
                "id":id, "name":name
            }));
        }
        joined
    }
}

pub(super) fn join(
    screens: &[(&str, &Value)],
    screen_names: &HashMap<u32, String>,
    authoritative: &HashMap<u32, String>,
    neutral: &HashSet<u32>,
    mut read: impl FnMut(u32) -> Result<Option<Compiled>>,
) -> Result<Joined> {
    let mut candidates = Candidates {
        pairs: HashSet::new(),
        diagnostics: Vec::new(),
        remaining: 16 * 1024 * 1024,
    };
    let mut vci_names = HashSet::new();
    let mut duplicates = HashSet::new();
    for (name, _) in screens {
        if !vci_names.insert(*name) {
            duplicates.insert(*name);
        }
    }
    let mut ids = HashMap::new();
    for (&id, name) in screen_names {
        if ids.insert(name.as_str(), id).is_some() {
            duplicates.insert(name.as_str());
        }
    }
    let mut slots = 2_000_000;
    for &(name, root) in screens {
        let refs = Vci::read(name, root, &mut slots)?;
        if refs.statics.is_empty() && refs.converters.is_empty() {
            continue;
        }
        let compiled = if duplicates.contains(name) {
            Err("the screen name is ambiguous")
        } else if let Some(&id) = ids.get(name) {
            read(id)?.ok_or("the compiled screen could not be decoded")
        } else {
            Err("the screen is absent from the compiled device")
        };
        candidates.match_screen(name, refs, compiled)?;
    }
    Ok(candidates.resolve(authoritative, neutral))
}
