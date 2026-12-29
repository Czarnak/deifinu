//! Project symbols are hints for the current editing dialog. Never load a
//! file named by the draft or use the simulation's merged tag values.
use super::*;
use std::collections::BTreeMap;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) enum Kind {
    Tag,
    Screen,
    Item,
    Module,
}

pub(super) struct Scope<'a> {
    pub screen: Option<&'a Value>,
    pub path: &'a str,
    pub item: &'a str,
    pub expected: Option<&'a str>,
    pub params: Option<&'a str>,
    pub imports: &'a Value,
    pub drafts: Vec<&'a str>,
    pub kept: Option<(&'a Document, &'a script_drafts::Drafts)>,
}

impl<'a> Scope<'a> {
    pub fn handler(
        screen: Option<&'a Value>,
        item: &'a str,
        params: &'a str,
        imports: &'a Value,
    ) -> Self {
        Self {
            screen,
            path: screen.map_or("", |s| text(&s["sourcePath"])),
            item,
            expected: None,
            params: Some(params),
            imports,
            drafts: vec![],
            kept: None,
        }
    }

    pub fn property_script(screen: Option<&'a Value>, item: &'a str, property: &'a str) -> Self {
        Self {
            expected: Some(property),
            ..Self::handler(screen, item, "item, triggerDataSet", &Value::Null)
        }
    }

    pub fn module(path: &'a str) -> Self {
        Self {
            screen: None,
            path,
            item: "",
            expected: None,
            params: None,
            imports: &Value::Null,
            drafts: vec![],
            kept: None,
        }
    }

    pub fn with_drafts(mut self, paths: impl Iterator<Item = &'a str>) -> Self {
        self.drafts = paths.collect();
        self
    }

    pub fn with_kept(mut self, doc: &'a Document, drafts: &'a script_drafts::Drafts) -> Self {
        self.kept = Some((doc, drafts));
        self.with_drafts(drafts.module_paths())
    }

    pub fn property(&self) -> bool {
        self.params == Some("item, triggerDataSet")
    }
}

#[derive(Default)]
pub(super) struct Facts {
    symbols: BTreeMap<Kind, BTreeMap<String, Target>>,
    pub aliases: BTreeMap<String, String>,
    pub clipped: bool,
    count: usize,
}

#[derive(Default)]
pub(super) struct Target {
    pub detail: String,
    pub path: String,
    pub ambiguous: bool,
    pub pending: bool,
    pub source: Option<String>,
    pub members: BTreeMap<String, String>,
}

impl Facts {
    pub fn entries(&self, kind: Kind) -> impl Iterator<Item = (&String, &Target)> {
        self.symbols.get(&kind).into_iter().flatten()
    }

    pub fn find(&self, kind: Kind, name: &str) -> Option<&Target> {
        self.symbols.get(&kind)?.get(name)
    }

    fn add(&mut self, kind: Kind, name: &str, detail: &str, path: &str) -> Option<&mut Target> {
        if name.is_empty() {
            return None;
        }
        if self.count >= 50_000 || name.len() > 1024 || path.len() > 2048 || detail.len() > 1024 {
            self.clipped = true;
            return None;
        }
        self.count += 1;
        let target = self
            .symbols
            .entry(kind)
            .or_default()
            .entry(name.into())
            .or_default();
        if !target.path.is_empty() {
            target.ambiguous = true;
            return None;
        }
        target.path = path.into();
        target.detail = detail.into();
        Some(target)
    }

    // Check only applied, device-scoped sources. A pending draft supplies
    // a path for an advisory, never replacement symbols or executable code.
    fn mark_pending(&mut self, drafts: &[&str]) {
        let Some(modules) = self.symbols.get_mut(&Kind::Module) else {
            return;
        };
        let mut parents: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut todo = vec![];
        for (name, target) in modules.iter().filter(|(_, t)| !t.ambiguous) {
            if drafts.contains(&target.path.as_str()) {
                todo.push(name.clone());
            }
            if let Some(source) = &target.source {
                for dependency in syntax::aliases(source).into_values() {
                    parents.entry(dependency).or_default().push(name.clone());
                }
            }
        }
        while let Some(name) = todo.pop() {
            if let Some(target) = modules.get_mut(&name)
                && !target.pending
                && !target.ambiguous
            {
                target.pending = true;
                todo.extend(parents.remove(&name).unwrap_or_default());
            }
        }
    }

    pub fn read(doc: &Document, scope: &Scope<'_>) -> Self {
        let mut facts = Self::default();
        let marker = if scope.params.is_some() {
            "screens"
        } else {
            "scripts"
        };
        let Some(owner) = scripts::device(scope.path, marker) else {
            facts.clipped = true;
            return facts;
        };
        let same =
            |path: &str, folder: &str| scripts::device(path, folder).as_ref() == Some(&owner);
        for screen in &doc.screens {
            let path = text(&screen["sourcePath"]);
            if same(path, "screens") {
                facts.add(Kind::Screen, text(&screen["name"]), "Screen", path);
            }
        }
        if let Some(screen) = scope.screen {
            for node in nodes(screen) {
                let name = text(&node["name"]);
                let ty = text(&node["objectType"]);
                if let Some(target) = facts.add(Kind::Item, name, ty, scope.path)
                    && name == scope.item
                    && let Some(info) = catalogue(ty)
                {
                    for p in array(&info["properties"]) {
                        if let [Value::String(key)] = array(&p["vciPath"]) {
                            target.members.insert(key.clone(), text(&p["kind"]).into());
                        }
                    }
                }
            }
        }
        for (path, yaml) in &doc.libraries {
            if same(path, "hmi tags") {
                for (_, table) in yaml["TagTables"].as_object().into_iter().flatten() {
                    for (name, tag) in table["SimpleTags"].as_object().into_iter().flatten() {
                        facts.add(Kind::Tag, name, text(&tag["DataType"]), path);
                    }
                }
            }
        }

        // Only offer declared modules with a retained script on this device.
        // Cap dependency parsing even if the project contains very large files.
        let mut budget = 512 * 1024usize;
        for (path, source) in globals(doc) {
            if !same(path, "scripts") || path.eq_ignore_ascii_case(scope.path) {
                continue;
            }
            let Some(modules) = doc
                .libraries
                .get(path)
                .and_then(|d| d["ScriptModules"].as_object())
            else {
                continue;
            };
            let Some((name, module)) = modules.iter().next() else {
                continue;
            };
            if modules.len() != 1
                || !module.is_object()
                || module
                    .get("ObjectType")
                    .is_some_and(|ty| ty != "HmiScriptModule")
                || module.get("ScriptFile").is_some_and(|file| {
                    text(file)
                        != format!(
                            "{}.js",
                            path.rsplit('/')
                                .next()
                                .unwrap_or("")
                                .trim_end_matches(".yml")
                        )
                })
            {
                continue;
            }
            let Some(target) = facts.add(Kind::Module, name, "Global module", path) else {
                continue;
            };
            if let Some(left) = budget.checked_sub(source.len()) {
                budget = left;
                target.members = syntax::exports(source);
                target.source = Some(source.to_owned());
            } else {
                facts.clipped = true;
            }
        }

        if !scope.drafts.is_empty() {
            facts.mark_pending(&scope.drafts);
        }
        if scope.params.is_some() {
            let module = if scope.property() {
                "VirtualTriggerModule"
            } else {
                "VirtualEventModule"
            };
            let stem = scope.path.trim_end_matches(".hmi.yml");
            let path = format!("source/{stem}.{module}.hmi.js");
            if let Some(source) = doc.files.get(&path).and_then(|s| source_text(s)) {
                facts.aliases = syntax::aliases(source);
            }
            for entry in array(scope.imports) {
                if let (Some(alias), Some(name)) =
                    (entry["alias"].as_str(), entry["module"].as_str())
                {
                    // A conflicting import still shadows globals, but cannot
                    // identify a module for completion or a draft preview.
                    let module = facts
                        .aliases
                        .entry(alias.into())
                        .or_insert_with(|| name.into());
                    if module != name {
                        module.clear();
                    }
                }
            }
        }
        facts
    }
}
