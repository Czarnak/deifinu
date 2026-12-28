//! Build the browser from the current projection and retained sources. Names
//! in bindings and JavaScript are lookup keys, never file paths to open.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Kind {
    Tag,
    Script,
    Faceplate,
    Screen,
    Item,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Role {
    Definition,
    Use,
    Dynamic,
    Uncertain,
}

#[derive(Clone, Default)]
pub(super) struct Source {
    pub path: Arc<str>,
    pub device: Arc<str>,
    pub screen: Option<usize>,
    pub object: String,
    pub id: String,
    pub line: Option<usize>,
    pub excerpt: String,
}

impl Source {
    fn new(path: &str, folder: &str) -> Self {
        Self {
            path: path.into(),
            device: scripts::device(path, folder)
                .map(Arc::from)
                .unwrap_or_default(),
            ..Default::default()
        }
    }
    pub fn scope(&self, kind: Kind, name: &str) -> String {
        match kind {
            Kind::Faceplate => "Faceplates".into(),
            Kind::Item if self.screen.is_some() => format!("Object {:?}", self.screen),
            Kind::Item => String::new(),
            Kind::Script
                if name.starts_with("VirtualEventModule.")
                    || name.starts_with("VirtualTriggerModule.") =>
            {
                format!("Screen {:?}", self.screen)
            }
            _ => self.device.to_string(),
        }
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Symbol {
    pub kind: Kind,
    pub name: String,
    pub(super) scope: String,
}

pub(super) struct Row {
    pub symbol: Symbol,
    pub role: Role,
    pub source: Source,
    pub detail: String,
    pub search: String,
}

#[derive(Default)]
pub(super) struct Index {
    pub rows: Vec<Row>,
    pub limited: bool,
    definitions: BTreeMap<Symbol, Option<usize>>,
    pub handlers: BTreeMap<(usize, String), Option<Source>>,
    bytes: usize,
    pub parsed: usize,
}

impl Index {
    pub fn add(&mut self, source: &Source, kind: Kind, role: Role, name: &str, detail: &str) {
        if name.is_empty() && matches!(role, Role::Definition | Role::Use) {
            return;
        }
        self.bytes = self.bytes.saturating_add(
            name.len()
                + detail.len()
                + source.object.len()
                + source.path.len()
                + source.excerpt.len(),
        );
        if self.rows.len() >= 50_000
            || self.bytes > 12 * 1024 * 1024
            || name.len() > 2048
            || detail.len() > 2048
            || source.object.len() > 2048
        {
            self.limited = true;
            return;
        }
        let symbol = Symbol {
            kind,
            name: name.into(),
            scope: source.scope(kind, name),
        };
        if role == Role::Definition {
            self.definitions
                .entry(symbol.clone())
                .and_modify(|v| *v = None)
                .or_insert(Some(self.rows.len()));
        }
        if kind == Kind::Script
            && role == Role::Use
            && source.line.is_none()
            && let Some(screen) = source.screen
        {
            self.handlers
                .entry((screen, name.into()))
                .and_modify(|v| {
                    if v.as_ref().is_some_and(|p| p.id != source.id) {
                        *v = None
                    }
                })
                .or_insert_with(|| Some(source.clone()));
        }
        let search = format!(
            "{name} {detail} {} {} {}",
            source.device, source.path, source.object
        )
        .to_lowercase();
        self.rows.push(Row {
            symbol,
            role,
            source: source.clone(),
            detail: detail.into(),
            search,
        });
    }

    pub fn definition(&self, row: &Row) -> Option<usize> {
        if row.symbol.scope.is_empty() || matches!(row.role, Role::Dynamic | Role::Uncertain) {
            return None;
        }
        self.definitions.get(&row.symbol).copied().flatten()
    }

    fn properties(&mut self, source: &Source, value: &Value, path: &str, depth: usize) {
        if depth > 64 || path.len() > 2048 {
            self.limited = true;
            return;
        }
        for (key, field) in value.as_object().into_iter().flatten() {
            let detail = if path.is_empty() {
                key.clone()
            } else {
                format!("{path}.{key}")
            };
            match key.split(" AS ").next().unwrap_or(key) {
                "Tag" | "TagName" if field.is_string() => {
                    self.add(source, Kind::Tag, Role::Use, text(field), &detail)
                }
                "Script" if field.is_string() => {
                    self.add(source, Kind::Script, Role::Use, text(field), &detail)
                }
                "Screen" if field.is_string() => {
                    self.add(source, Kind::Screen, Role::Use, text(field), &detail)
                }
                "Expression" if field.is_string() => {
                    if let Some(tags) = deifinu::render::expression_tags(text(field)) {
                        for tag in tags {
                            self.add(source, Kind::Tag, Role::Use, &tag, &detail);
                        }
                    } else {
                        self.add(source, Kind::Tag, Role::Uncertain, text(field), &detail);
                    }
                }
                _ if field.is_object() || field.is_array() => {
                    self.properties(source, field, &detail, depth + 1)
                }
                _ => {}
            }
        }
        for item in array(value) {
            self.properties(source, item, path, depth + 1);
        }
    }

    fn node(&mut self, source: &Source, node: &Value, depth: usize) {
        if depth > 64 {
            self.limited = true;
            return;
        }
        let mut current = source.clone();
        let name = text(&node["name"]);
        if depth != 0 {
            current.id = text(&node["id"]).into();
            current.object = format!("{} / {}", source.object, name);
            if matches!(text(&node["kind"]), "item" | "group") {
                self.add(
                    &current,
                    Kind::Item,
                    Role::Definition,
                    name,
                    text(&node["objectType"]),
                );
            }
        }
        if let Some(plate) = node["faceplateType"]
            .as_str()
            .or_else(|| node["properties"]["ContainedType"].as_str())
        {
            self.add(&current, Kind::Faceplate, Role::Use, plate, "Container");
        }
        self.properties(&current, &node["properties"], "", 0);
        for child in array(&node["children"]) {
            self.node(&current, child, depth + 1);
        }
    }

    fn faceplate(&mut self, path: &str, definition: &Value) {
        let source = Source {
            path: path.into(),
            device: format!("Local · {path}").into(),
            object: text(&definition["type"]).into(),
            ..Default::default()
        };
        self.add(
            &source,
            Kind::Faceplate,
            Role::Definition,
            text(&definition["compiledName"]),
            "Compiled definition",
        );
        for local in array(&definition["localTags"]) {
            self.add(
                &source,
                Kind::Tag,
                Role::Definition,
                text(&local["name"]),
                "Faceplate local tag",
            );
        }
        for item in array(&definition["screenItems"]) {
            let mut item_source = source.clone();
            item_source.object =
                format!("{} / {}", source.object, text(&item["properties"]["Name"]));
            self.properties(&item_source, &item["properties"], "", 0);
        }
        for module in array(&definition["scriptModules"]) {
            let name = text(&module["name"]);
            for script in array(&module["scripts"]) {
                let mut origin = source.clone();
                origin.object = format!("{} / {}", source.object, text(&script["functionName"]));
                self.module(&origin, name, text(&script["code"]));
            }
            if let Some(section) = module["globalSection"].as_str() {
                self.module(&source, name, section);
            }
        }
    }

    pub fn read(doc: &Document) -> Self {
        let mut index = Self::default();
        let mut scripts = BTreeMap::<String, Option<(Source, &str)>>::new();
        for (i, screen) in doc.screens.iter().enumerate() {
            let path = format!(
                "source/{}",
                text(&screen["sourcePath"]).trim_start_matches("source/")
            );
            let mut source = Source::new(&path, "screens");
            source.screen = Some(i);
            source.object = text(&screen["name"]).into();
            index.add(
                &source,
                Kind::Screen,
                Role::Definition,
                &source.object,
                "Screen",
            );
            index.node(&source, &screen["root"], 0);
            let stem = path.trim_end_matches(".hmi.yml");
            for module in ["VirtualEventModule", "VirtualTriggerModule"] {
                let script = format!("{stem}.{module}.hmi.js").to_lowercase();
                scripts
                    .entry(script)
                    .and_modify(|v| *v = None)
                    .or_insert(Some((source.clone(), module)));
            }
        }
        let mut globals = BTreeMap::new();
        fn declare(
            index: &mut Index,
            source: &Source,
            table: &str,
            tag: &deifinu::bundle::tags::Tag,
        ) {
            index.add(
                source,
                Kind::Tag,
                Role::Definition,
                &tag.path,
                &format!("{table} · {}", tag.kind),
            );
            for child in &tag.children {
                declare(index, source, table, child);
            }
        }
        let inventory = deifinu::bundle::tags::Inventory::read(doc, None);
        index.limited |= inventory.limited;
        for table in &inventory.tables {
            let source = Source::new(&table.source, "hmi tags");
            if !source.device.is_empty() {
                for tag in &table.tags {
                    declare(&mut index, &source, &table.name, tag);
                }
            }
        }
        for (path, yaml) in &doc.libraries {
            let source = Source::new(path, "scripts");
            if !source.device.is_empty()
                && let Some(modules) = yaml["ScriptModules"].as_object()
                && modules.len() == 1
                && let Some((name, _)) = modules.iter().next()
            {
                index.add(
                    &source,
                    Kind::Script,
                    Role::Definition,
                    name,
                    "Global module",
                );
                let script = format!("{}.js", path.trim_end_matches(".yml")).to_lowercase();
                globals.insert(script, name.as_str());
            }
        }
        for (path, def) in &doc.definitions {
            index.faceplate(path, def);
        }
        let contents = &doc.manifest["contents"];
        for path in ["sources", "resources"]
            .into_iter()
            .flat_map(|key| array(&contents[key]))
            .filter_map(Value::as_str)
            .filter(|s| s.to_ascii_lowercase().ends_with(".hmi.js"))
            .collect::<BTreeSet<_>>()
        {
            let key = path.to_lowercase();
            let (mut source, module) = if let Some(Some((screen, name))) = scripts.get(&key) {
                (screen.clone(), *name)
            } else {
                let origin = Source::new(path, "scripts");
                (origin, globals.get(&key).copied().unwrap_or(""))
            };
            source.path = path.into();
            if let Some(code) = doc
                .files
                .get(path)
                .and_then(|b| std::str::from_utf8(b).ok())
            {
                index.module(&source, module, code.trim_start_matches('\u{feff}'));
            } else {
                index.add(
                    &source,
                    Kind::Script,
                    Role::Uncertain,
                    module,
                    "Script bytes unavailable",
                );
            }
        }
        index
    }
}
