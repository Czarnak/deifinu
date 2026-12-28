//! Selection lists are projections of the already opened project. The batch
//! validator rechecks every name, including any typed in advanced JSON.
use super::*;
use deifinu::bundle::tags;
use std::collections::BTreeSet;

pub(super) struct Tag {
    pub name: String,
    pub kind: String,
}

impl Tag {
    pub fn width(&self) -> u8 {
        match self.kind.as_str() {
            "BOOL" => 1,
            "SINT" | "USINT" | "BYTE" => 8,
            "INT" | "UINT" | "WORD" => 16,
            "DINT" | "UDINT" | "DWORD" => 32,
            "LINT" | "ULINT" | "LWORD" => 64,
            _ => 0,
        }
    }

    pub fn range_input(&self) -> Option<&'static str> {
        match self.kind.as_str() {
            "SINT" | "USINT" | "BYTE" | "INT" | "UINT" | "WORD" | "DINT" => Some("DInt"),
            "DWORD" | "UDINT" | "REAL" | "LREAL" => Some("LReal"),
            _ => None,
        }
    }

    pub fn usable(&self, mode: &str, key: &str) -> bool {
        let kind = self.kind.as_str();
        let real = matches!(kind, "REAL" | "LREAL");
        match mode {
            "bit" => self.width() > 0,
            "range" => self.range_input().is_some(),
            "graphicList" | "textList" => self.width() > 0 || real,
            "retarget" if key != "IsAlternateState" => true,
            "tag" | "retarget" if matches!(key, "Visible" | "Enabled" | "IsAlternateState") => {
                kind == "BOOL"
            }
            "tag" => {
                self.width() > 0
                    || real
                    || matches!(kind, "CHAR" | "WCHAR" | "STRING" | "WSTRING" | "COLOR")
            }
            _ => false,
        }
    }
}

#[derive(Default)]
pub(super) struct Choices {
    pub tags: Vec<Tag>,
    pub limited: bool,
    pub lists: Vec<(String, String)>,
}

fn collect(
    tag: &tags::Tag,
    export: &str,
    seen: &mut BTreeSet<String>,
    ambiguous: &mut BTreeSet<String>,
    out: &mut Vec<Tag>,
) {
    let name = tag.path.to_lowercase();
    let alias = export.to_lowercase();
    if !seen.insert(name.clone()) {
        ambiguous.insert(name.clone());
    }
    if name != alias && !seen.insert(alias.clone()) {
        ambiguous.insert(alias);
    }
    if tag.children.is_empty()
        && !tag.path.trim().is_empty()
        && !tag.path.chars().any(char::is_control)
    {
        let kind = tag
            .kind
            .split('[')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        if !kind.contains("STRUCT") && !kind.contains("ARRAY") {
            out.push(Tag {
                name: tag.path.clone(),
                kind,
            });
        }
    }
    for child in &tag.children {
        collect(
            child,
            &format!("{export}.{}", child.name),
            seen,
            ambiguous,
            out,
        );
    }
}

fn lists(doc: &Document, mode: &str) -> Vec<(String, String)> {
    if !matches!(mode, "textList" | "graphicList") {
        return Vec::new();
    }
    let Some(index) = doc.manifest["contents"]["lists"]
        .as_str()
        .and_then(|path| doc.files.get(path))
        .and_then(|bytes| source_text(bytes))
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
    else {
        return Vec::new();
    };
    let mut names = index[format!("{mode}s")]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, data)| {
            let mode = text(&data["mode"]);
            if !matches!(mode, "value" | "bit" | "bit-number")
                || deifinu::edits::tia_name(name).is_some()
            {
                return None;
            }
            // Compiled unnamed resources get generated lookup aliases. Those
            // aliases are not valid retained resource names for an editor write.
            if let Some(id) = data["id"].as_i64()
                && (name == &format!("list-{id}")
                    || data["objectId"]
                        .as_i64()
                        .is_some_and(|object| name == &format!("list-{object}-{id}")))
            {
                return None;
            }
            Some((format!("@Default.{name}"), mode.to_string()))
        })
        .collect::<Vec<_>>();
    names.sort();
    names
}

impl Choices {
    pub fn new(doc: &Document, screen: Option<&Value>, mode: &str) -> Self {
        let Some(device) = screen.and_then(|s| tags::device(text(&s["sourcePath"]), "screens"))
        else {
            return Self::default();
        };
        let inventory = tags::Inventory::read(doc, Some(&device));
        if inventory.limited {
            return Self {
                limited: true,
                ..Self::default()
            };
        }
        let mut tags = Vec::new();
        let mut seen = BTreeSet::new();
        let mut ambiguous = BTreeSet::new();
        for table in inventory.tables {
            if tags::device(&table.source, "hmi tags").as_deref() != Some(&device) {
                continue;
            }
            for tag in &table.tags {
                collect(tag, &tag.name, &mut seen, &mut ambiguous, &mut tags);
            }
        }
        tags.retain(|tag| !ambiguous.contains(&tag.name.to_lowercase()));
        tags.sort_by_cached_key(|tag| tag.name.to_lowercase());
        Self {
            tags,
            limited: false,
            lists: lists(doc, mode),
        }
    }

    pub fn lists_for(&self, tag: Option<&Tag>) -> impl Iterator<Item = &(String, String)> {
        let value_only = tag.is_some_and(|tag| tag.width() == 0);
        self.lists
            .iter()
            .filter(move |(_, mode)| !value_only || mode == "value")
    }
}
