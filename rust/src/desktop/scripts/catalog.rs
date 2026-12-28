//! Read-only script discovery. Keep the approved source, module names and
//! bindings in a single snapshot. Never infer a handler from its suffix, load
//! undeclared archive entries or evaluate project code during discovery.
use super::plate;
use deifinu::bundle::{Document, array};
use deifinu::edits::{module_name, parse_module};
use deifinu::render::{Address, Route, Step, child_definition};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};

const FILE_LIMIT: usize = 16 * 1024 * 1024;
const SOURCE_LIMIT: usize = 64 * 1024 * 1024;
const MAX_BINDINGS: usize = 16_384;
const EVENT: &str = "VirtualEventModule";
const TRIGGER: &str = "VirtualTriggerModule";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub(super) enum Trigger {
    Event(String),
    Automatic(String),
    Tags(String, Vec<String>),
    Cyclic(String, u64),
}
#[derive(Clone, Debug, Serialize)]
pub(super) struct Faceplate {
    pub name: String,
    pub aliases: BTreeMap<String, String>,
    pub route: Route,
    pub element: String,
    pub locals: BTreeMap<String, (usize, usize)>,
    root: bool,
}
impl Faceplate {
    pub(super) fn root(&self) -> bool {
        self.root
    }
}
#[derive(Clone, Debug, Serialize)]
pub(super) struct Binding {
    pub screen: usize,
    pub item: String,
    pub name: String,
    pub module: String,
    pub function: String,
    pub trigger: Trigger,
    pub faceplate: Option<Faceplate>,
}

impl Binding {
    /// Only a captured faceplate instance may raise a non-scene event.
    pub(super) fn interface_event(&self) -> bool {
        matches!(&self.trigger, Trigger::Event(name) if event_name(name).is_none())
    }

    pub(super) fn address(&self, window: &Route) -> Address {
        let mut route = window.clone();
        let id = match &self.faceplate {
            None => self.item.clone(),
            Some(fp) => {
                route.extend_from_slice(&fp.route);
                fp.element.clone()
            }
        };
        Address { route, id }
    }

    /// An emitted event crosses one container boundary per relay. Siblings
    /// and other instances of the same captured definition cannot receive it.
    pub(super) fn receiver_for(&self, source: &Binding) -> bool {
        if self.screen != source.screen || self.item != source.item || !self.interface_event() {
            return false;
        }
        let Some((container, parent)) = source
            .faceplate
            .as_ref()
            .and_then(|fp| fp.route.split_last())
        else {
            return false;
        };
        match &self.faceplate {
            None => parent.is_empty() && container.item_id == self.item,
            Some(fp) => fp.route == parent && fp.element == container.item_id,
        }
    }
}

#[derive(Default)]
pub(super) struct Catalog {
    pub modules: BTreeMap<String, String>,
    pub bindings: Vec<Binding>,
    pub problems: Vec<String>,
    pub digest: String,
    devices: Vec<Option<String>>,
    // Device -> exact declared alias -> approved module path.
    globals: BTreeMap<String, BTreeMap<String, String>>,
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn clean(s: &str) -> &str {
    s.strip_prefix('.').unwrap_or(s)
}
fn usable(s: &str) -> bool {
    !s.is_empty() && s.len() <= 1024 && s.trim() == s && !s.chars().any(char::is_control)
}
fn module_alias(name: &str) -> bool {
    usable(name) && !name.contains(['/', '\\', ':']) && !name.starts_with('.')
}
fn records(v: &Value) -> &[Value] {
    match v {
        Value::Array(values) => values,
        Value::Object(_) => std::slice::from_ref(v),
        _ => &[],
    }
}

/// A root-level Screens, Scripts or HMI tags folder belongs to device ".".
/// Unknown and nested ownership must never resolve to the root device.
pub fn device(path: &str, marker: &str) -> Option<String> {
    let path = path.replace('\\', "/").to_lowercase();
    let relative = path.strip_prefix("source/").unwrap_or(&path);
    let mut parts = vec![];
    for part in relative.rsplit_once('/')?.0.split('/') {
        if part.eq_ignore_ascii_case(marker) {
            return Some(if parts.is_empty() {
                ".".to_owned()
            } else {
                parts.join("/")
            });
        }
        if matches!(part, "screens" | "scripts" | "hmi tags" | "." | ".." | "") {
            return None;
        }
        parts.push(part);
    }
    None
}

#[derive(Default)]
struct Module {
    // Keep an exact simple parameter list for typed interface handlers.
    // Ordinary scene handlers need only a verified exported declaration.
    functions: BTreeMap<String, Option<String>>,
    imports: BTreeSet<String>,
}

impl Module {
    fn inspect(source: &str) -> Option<Self> {
        let tree = parse_module(source).ok()?;
        let root = tree.root_node();
        let mut result = Self::default();
        for statement in root.named_children(&mut root.walk()) {
            if !matches!(statement.kind(), "import_statement" | "export_statement") {
                continue;
            }
            if let Some(specifier) = statement.child_by_field_name("source") {
                let name = module_name(specifier, source);
                if !module_alias(&name) {
                    return None;
                }
                result.imports.insert(name);
            }
            if statement.kind() == "export_statement"
                && !statement
                    .children(&mut statement.walk())
                    .any(|n| n.kind() == "default")
                && let Some(decl) = statement
                    .child_by_field_name("declaration")
                    .filter(|n| n.kind() == "function_declaration")
                && let Some(id) = decl.child_by_field_name("name")
            {
                let ident = module_name(id, source);
                let params = decl.child_by_field_name("parameters")?;
                let names = params
                    .named_children(&mut params.walk())
                    .filter(|n| !n.is_extra())
                    .map(|n| (n.kind() == "identifier").then(|| module_name(n, source)))
                    .collect::<Option<Vec<_>>>()
                    .map(|names| names.join(", "));
                if !usable(&ident) || result.functions.insert(ident, names).is_some() {
                    return None;
                }
            }
        }
        // The authorized import graph must be statically enumerable.
        let mut cursor = root.walk();
        loop {
            let node = cursor.node();
            if node.kind() == "call_expression"
                && node
                    .child_by_field_name("function")
                    .is_some_and(|f| f.kind() == "import")
            {
                let args = node.child_by_field_name("arguments")?;
                let mut walk = args.walk();
                let mut params = args.named_children(&mut walk).filter(|n| !n.is_extra());
                let literal = params.next()?;
                if literal.kind() != "string" || params.next().is_some() {
                    return None;
                }
                let name = module_name(literal, source);
                if !module_alias(&name) {
                    return None;
                }
                result.imports.insert(name);
            }
            if node.kind() == "meta_property" && source[node.byte_range()].starts_with("import") {
                return None;
            }
            if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    return Some(result);
                }
            }
        }
    }
}

struct Read<'a> {
    doc: &'a Document,
    result: Catalog,
    parsed: BTreeMap<String, Module>,
    sources: BTreeMap<String, Option<&'a str>>,
    resources: BTreeSet<&'a str>,
    remaining: usize,
    binding_bytes: usize,
    remaining_items: usize,
}

impl Catalog {
    pub fn read(doc: &Document) -> Self {
        let mut reader = Read {
            doc,
            result: Self::default(),
            parsed: BTreeMap::new(),
            sources: BTreeMap::new(),
            resources: BTreeSet::new(),
            remaining: SOURCE_LIMIT,
            binding_bytes: 0,
            remaining_items: 262_144,
        };
        let contents = &doc.manifest["contents"];
        for path in array(&contents["sources"]).iter().filter_map(Value::as_str) {
            index(&mut reader.sources, path);
        }
        reader.resources.extend(
            array(&contents["resources"])
                .iter()
                .filter_map(Value::as_str),
        );
        reader.globals();
        let mut faceplates = BTreeMap::new();
        for declaration in array(&contents["faceplates"]) {
            let path = string(&declaration["path"]);
            if let Some(def) = doc.definitions.get(path)
                && let Some(compiled) = reader.faceplate(path, def)
            {
                faceplates.insert(path, compiled);
            }
        }
        let mut screens = BTreeSet::new();
        let mut collisions = BTreeSet::new();
        for screen in &doc.screens {
            let key = string(&screen["sourcePath"]).to_lowercase();
            if !screens.insert(key.clone()) {
                collisions.insert(key);
            }
        }
        for (index, screen) in doc.screens.iter().enumerate() {
            let path = string(&screen["sourcePath"]);
            let owner = device(path, "screens");
            reader.result.devices.push(owner.clone());
            if collisions.contains(&path.to_lowercase()) {
                reader.warn(format!("Ambiguous script owner {path}."));
                continue;
            }
            reader.screen(index, screen, owner.as_deref(), &faceplates);
        }
        reader.finish()
    }

    pub fn globals(&self, screen: usize) -> BTreeMap<String, String> {
        self.devices
            .get(screen)
            .and_then(Option::as_ref)
            .and_then(|d| self.globals.get(d))
            .into_iter()
            .flatten()
            .filter_map(|(name, path)| {
                self.modules
                    .get(path)
                    .map(|source| (name.clone(), source.clone()))
            })
            .collect()
    }

    fn fingerprint(&self, doc: &Document) -> String {
        let mut hash = Sha256::new();
        let mut frame = |data: &[u8]| {
            hash.update((data.len() as u64).to_be_bytes());
            hash.update(data);
        };
        frame(b"deifinu-native-script-approval-v1");
        // Length-framed names and exact bytes distinguish changes to both
        // source and ownership. Alias maps and event links are part of trust.
        frame(&(self.modules.len() as u64).to_be_bytes());
        for (path, text) in &self.modules {
            frame(path.as_bytes());
            frame(text.as_bytes());
        }
        // A scriptless wrapper can still own the local tag addressed by
        // a child. Pin these declarations as well as compiled handlers.
        let definitions = self
            .bindings
            .iter()
            .filter_map(|b| b.faceplate.as_ref())
            .flat_map(|fp| fp.route.iter().map(|step| &step.target_path))
            .chain(
                self.modules
                    .keys()
                    .filter(|path| doc.definitions.contains_key(*path)),
            )
            .collect::<BTreeSet<_>>();
        frame(&(definitions.len() as u64).to_be_bytes());
        for path in definitions {
            frame(path.as_bytes());
            for key in ["interface", "interfaceEvents", "localTags"] {
                frame(&serde_json::to_vec(&doc.definitions[path][key]).unwrap());
            }
        }
        frame(&serde_json::to_vec(&self.globals).unwrap());
        for screen in &doc.screens {
            frame(string(&screen["sourcePath"]).as_bytes());
            frame(string(&screen["name"]).as_bytes());
        }
        frame(&serde_json::to_vec(&self.bindings).unwrap());
        format!("{:x}", hash.finalize())
    }
}

fn index<'a>(paths: &mut BTreeMap<String, Option<&'a str>>, path: &'a str) {
    paths
        .entry(path.to_lowercase())
        .and_modify(|previous| {
            if *previous != Some(path) {
                *previous = None
            }
        })
        .or_insert(Some(path));
}

impl<'a> Read<'a> {
    fn warn(&mut self, mut message: String) {
        if self.result.problems.len() < 128 {
            if message.len() > 2048 {
                message = message.chars().take(2048).collect();
            }
            self.result.problems.push(message);
        }
    }

    fn text(&mut self, path: &str) -> Option<&'a str> {
        let bytes = self.doc.files.get(path)?;
        if bytes.len() > FILE_LIMIT.min(self.remaining) {
            return None;
        }
        self.remaining -= bytes.len();
        std::str::from_utf8(bytes).ok()
    }

    fn load(&mut self, path: &str) -> bool {
        if self.parsed.contains_key(path) {
            return true;
        }
        if path.len() <= 4096
            && let Some(source) = self.text(path)
            && let Some(module) = Module::inspect(source)
        {
            self.result.modules.insert(path.into(), source.into());
            self.parsed.insert(path.into(), module);
            return true;
        }
        self.warn(format!(
            "Cannot use invalid, unsupported or oversized script {path}."
        ));
        false
    }

    fn declaration(&mut self, path: &str, script: Option<&str>) -> Option<String> {
        let text = self.text(path)?;
        let yaml = deifinu::projection::parse(text, &mut 2_000_000).ok()?;
        let modules = yaml["ScriptModules"].as_object()?;
        if modules.len() != 1 {
            return None;
        }
        let (name, fields) = modules.iter().next()?;
        if !module_alias(name)
            || !fields.is_object()
            || fields
                .get("ObjectType")
                .is_some_and(|v| v != "HmiScriptModule")
        {
            return None;
        }
        if let Some(script) = script
            && fields
                .get("ScriptFile")
                .is_some_and(|f| f != script.rsplit('/').next().unwrap_or(""))
        {
            return None;
        }
        Some(name.clone())
    }

    fn globals(&mut self) {
        let mut paths = BTreeMap::new();
        let mut stems = BTreeSet::new();
        for &path in self.resources.iter().chain(self.sources.values().flatten()) {
            let key = path.to_lowercase();
            if device(path, "scripts").is_none() {
                continue;
            }
            if let Some(stem) = key
                .strip_suffix(".hmi.js")
                .or_else(|| key.strip_suffix(".hmi.yml"))
            {
                index(&mut paths, path);
                stems.insert(stem.to_owned());
            }
        }
        let mut reserved = HashSet::new();
        let mut incomplete = HashSet::new();
        for stem in stems {
            let Some(owner) = device(&stem, "scripts") else {
                continue;
            };
            let script = paths.get(&format!("{stem}.hmi.js")).copied().flatten();
            let metadata = paths.get(&format!("{stem}.hmi.yml")).copied().flatten();
            let Some(alias) = metadata.and_then(|m| self.declaration(m, script)) else {
                // An unreadable declaration can hide an alias collision. Do
                // not fall back to another device or a guessed filename.
                self.warn(format!(
                    "Missing or invalid global module declaration at {stem}."
                ));
                incomplete.insert(owner);
                continue;
            };
            let canonical = alias.to_lowercase();
            if !reserved.insert((owner.clone(), canonical.clone())) {
                self.warn(format!("Ambiguous global module {alias} on {owner}."));
                if let Some(scope) = self.result.globals.get_mut(&owner) {
                    scope.retain(|name, _| name.to_lowercase() != canonical);
                }
                continue;
            }
            // Source-only entries reserve a name but cannot grant executable
            // access. Only the exact JS file listed as a resource is eligible.
            if let Some(script) = script.filter(|s| self.resources.contains(*s))
                && self.load(script)
            {
                self.result
                    .globals
                    .entry(owner)
                    .or_default()
                    .insert(alias, script.into());
            }
        }
        for owner in incomplete {
            self.result.globals.remove(&owner);
        }
        self.resolve_imports();
    }

    fn resolve_imports(&mut self) {
        // Remove unresolved dependencies transitively without recursively
        // walking untrusted import chains or rejecting valid static cycles.
        for (owner, scope) in &mut self.result.globals {
            let mut callers: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
            let mut broken = BTreeSet::new();
            let mut todo = vec![];
            for (name, path) in scope.iter() {
                for imported in &self.parsed[path].imports {
                    if scope.contains_key(imported) {
                        callers.entry(imported).or_default().push(name);
                    } else {
                        todo.push(name.as_str());
                    }
                }
            }
            while let Some(name) = todo.pop() {
                if broken.insert(name)
                    && let Some(users) = callers.get(name)
                {
                    todo.extend(users)
                }
            }
            let remove: Vec<_> = broken.into_iter().map(str::to_owned).collect();
            for name in remove {
                scope.remove(&name);
                if self.result.problems.len() < 128 {
                    self.result
                        .problems
                        .push(format!("Unresolved import in {owner}/{name}."));
                }
            }
        }
    }

    fn companion(&mut self, screen: &Value, owner: Option<&str>, kind: &str) -> Option<&'a str> {
        let path = string(&screen["sourcePath"]);
        let lower = path.to_lowercase();
        let stem = lower
            .strip_suffix(".hmi.yml")
            .filter(|s| s.ends_with(".screen"))?;
        let key = format!("source/{stem}.{}.hmi.js", kind.to_lowercase());
        let actual = self.sources.get(&key).copied()?;
        let Some(actual) =
            actual.filter(|p| owner.is_some() && device(p, "screens").as_deref() == owner)
        else {
            self.warn(format!("Ambiguous {kind} companion for {path}."));
            return None;
        };
        if let Some(modules) = screen["root"]["properties"].get("ScriptModules") {
            let declaration = &modules[kind];
            if declaration["ObjectType"] != "HmiScriptModule"
                || declaration["ScriptFile"] != actual.rsplit('/').next().unwrap_or_default()
            {
                self.warn(format!("Invalid {kind} declaration in {path}."));
                return None;
            }
        }
        if !self.load(actual) {
            return None;
        }
        let scope = owner.and_then(|o| self.result.globals.get(o));
        if self.parsed[actual]
            .imports
            .iter()
            .any(|name| scope.is_none_or(|s| !s.contains_key(name)))
        {
            self.warn(format!("Unresolved global import in {actual}."));
            return None;
        }
        Some(actual)
    }

    fn bind(&mut self, b: Binding) {
        if !self
            .parsed
            .get(&b.module)
            .is_some_and(|m| m.functions.contains_key(&b.function))
        {
            self.warn(format!(
                "Missing exported function for {} on {}.",
                b.name, b.module
            ));
            return;
        }
        let size = serde_json::to_vec(&b).unwrap().len();
        if self.result.bindings.len() >= MAX_BINDINGS || self.binding_bytes + size > SOURCE_LIMIT {
            self.binding_bytes = SOURCE_LIMIT + 1;
            return;
        }
        self.binding_bytes += size;
        self.result.bindings.push(b);
    }

    fn finish(mut self) -> Catalog {
        if self.binding_bytes > SOURCE_LIMIT {
            self.result.bindings.clear();
            self.warn("Too many script bindings to review safely.".into());
        }
        let mut seen = BTreeSet::new();
        let mut duplicate = BTreeSet::new();
        let slot = |b: &Binding| {
            let (event, key) = match &b.trigger {
                Trigger::Event(s) => (true, s),
                Trigger::Automatic(s) | Trigger::Tags(s, _) | Trigger::Cyclic(s, _) => (false, s),
            };
            (b.screen, b.address(&vec![]), event, key.to_lowercase())
        };
        for b in &self.result.bindings {
            let key = slot(b);
            if !seen.insert(key.clone()) {
                duplicate.insert(key);
            }
        }
        if !duplicate.is_empty() {
            self.warn(
                "Several scripts claim the same event or property. Those bindings are disabled."
                    .into(),
            );
            self.result
                .bindings
                .retain(|b| !duplicate.contains(&slot(b)));
        }
        self.result.digest = self.result.fingerprint(self.doc);
        self.result
    }

    fn screen(
        &mut self,
        screen: usize,
        view: &Value,
        owner: Option<&str>,
        compiled: &BTreeMap<&str, Compiled>,
    ) {
        let event = self.companion(view, owner, EVENT);
        let trigger = self.companion(view, owner, TRIGGER);
        let mut nodes = vec![&view["root"]];
        let mut ids = HashSet::new();
        let mut duplicate = HashSet::new();
        let mut index = 0;
        while index < nodes.len() {
            let node = nodes[index];
            let id = string(&node["id"]);
            if !ids.insert(id) {
                duplicate.insert(id);
            }
            nodes.extend(array(&node["children"]));
            index += 1;
        }
        if !duplicate.is_empty() {
            self.warn(format!(
                "Ambiguous script item IDs on {}.",
                string(&view["name"])
            ));
        }
        for node in nodes {
            let item = string(&node["id"]);
            let name = string(&node["name"]);
            if !usable(item) || !usable(name) || duplicate.contains(item) {
                continue;
            }
            let compiled_faceplate = compiled.get(string(&node["faceplate"]["path"]));
            let mut repeated = HashSet::new();
            if compiled_faceplate.is_some() {
                let mut seen = HashSet::new();
                for (field, handler) in node["properties"]["EventHandlers"]
                    .as_object()
                    .into_iter()
                    .flatten()
                {
                    let name = clean(handler["EventName"].as_str().unwrap_or(field)).to_lowercase();
                    if !seen.insert(name.clone()) {
                        repeated.insert(name);
                    }
                }
            }
            let mut pending = vec![(&node["properties"], String::new())];
            while let Some((properties, prefix)) = pending.pop() {
                for (key, value) in properties.as_object().into_iter().flatten() {
                    if !value.is_object() {
                        continue;
                    }
                    let is_event = key == "EventHandlers";
                    if !is_event && key != "Dynamics" {
                        if usable(key) && prefix.len() + key.len() <= 1024 {
                            pending.push((value, format!("{prefix}{}.", clean(key))));
                        }
                        continue;
                    }
                    for (field, raw) in value.as_object().into_iter().flatten() {
                        if is_event {
                            if raw["ObjectType"] != "HmiScriptEventHandler" {
                                continue;
                            }
                        } else if raw["ObjectType"] != "HmiScriptDynamic" {
                            continue;
                        }
                        let reference = string(&raw["Script"]);
                        let (module, function) = match reference.split_once('.') {
                            Some((EVENT, f)) => (event, f),
                            Some((TRIGGER, f)) => (trigger, f),
                            Some(_) => (None, ""),
                            None => (if is_event { event } else { trigger }, reference),
                        };
                        let Some(module) = module.filter(|_| usable(function)) else {
                            self.warn(format!("No verified script companion for {name}.{field}."));
                            continue;
                        };
                        let target = if is_event {
                            let name = clean(raw["EventName"].as_str().unwrap_or(field));
                            if let Some(kind) = event_name(name) {
                                Some(Trigger::Event(kind.into()))
                            } else if prefix.is_empty()
                                && Some(module) == event
                                && compiled_faceplate.is_some()
                                && raw.get("EventName").is_none_or(Value::is_string)
                                && raw.get("Type").is_none_or(|t| t == "Script")
                                && !repeated.contains(&name.to_lowercase())
                                && let Some(signature) =
                                    super::interface::signature(self.doc, node, name)
                                && self.parsed[module]
                                    .functions
                                    .get(function)
                                    .and_then(Option::as_ref)
                                    == Some(&signature)
                            {
                                Some(Trigger::Event(name.into()))
                            } else {
                                None
                            }
                        } else {
                            let property = clean(raw["Property"].as_str().unwrap_or(field));
                            dynamic(format!("{prefix}{property}"), raw)
                        };
                        if let Some(trigger) = target {
                            self.bind(Binding {
                                screen,
                                item: item.into(),
                                name: name.into(),
                                module: module.into(),
                                function: function.into(),
                                trigger,
                                faceplate: None,
                            });
                        } else {
                            self.warn(format!("Unsupported script trigger for {name}.{field}."));
                        }
                    }
                }
            }

            if node["objectType"] != "HmiFaceplateContainer"
                || node["faceplate"]["status"] != "resolved"
            {
                continue;
            }
            let path = string(&node["faceplate"]["path"]);
            if compiled_faceplate.is_some() && super::interface::capture(self.doc, node).is_some() {
                let mut route = vec![Step {
                    item_id: item.to_owned(),
                    target_path: path.to_owned(),
                }];
                self.place((screen, node), node, &mut route, compiled, None);
            }
        }
    }

    /// The same definition can be reachable through many routes. Never
    /// expand a cyclic or unbounded graph even for older imported packages.
    fn place(
        &mut self,
        owner: (usize, &Value),
        container: &Value,
        route: &mut Route,
        compiled: &BTreeMap<&str, Compiled>,
        parent: Option<&plate::Links>,
    ) {
        let Some(step) = route.last() else { return };
        let path = step.target_path.clone();
        let Some(template) = compiled.get(path.as_str()) else {
            return;
        };
        if self.binding_bytes > SOURCE_LIMIT {
            return;
        }
        let def = &self.doc.definitions[&path];
        let cost = 1
            + array(&def["screenItems"]).len()
            + array(&def["localTags"]).len()
            + array(&def["interface"]).len();
        let Some(left) = self.remaining_items.checked_sub(cost) else {
            self.binding_bytes = SOURCE_LIMIT + 1;
            return;
        };
        self.remaining_items = left;
        let Some(links) = plate::Links::read(def, container, parent, route.len()) else {
            self.warn(format!("Cannot resolve faceplate tag links at {path}."));
            return;
        };
        for handler in &template.handlers {
            if self.binding_bytes > SOURCE_LIMIT {
                return;
            }
            self.bind(Binding {
                screen: owner.0,
                item: string(&owner.1["id"]).into(),
                name: string(&owner.1["name"]).into(),
                module: path.clone(),
                function: handler.function.clone(),
                trigger: handler.trigger.clone(),
                faceplate: Some(Faceplate {
                    name: handler.name.clone(),
                    element: handler.element.clone(),
                    root: handler.root,
                    route: route.clone(),
                    aliases: links.aliases.clone(),
                    locals: links.locals.clone(),
                }),
            });
        }
        for (index, child) in &template.children {
            if route.len() >= 8 || route.iter().any(|s| s.target_path == child.target_path) {
                self.warn(format!(
                    "Recursive or too deeply nested faceplate at {path}."
                ));
                continue;
            }
            route.push(child.clone());
            self.place(
                owner,
                &def["screenItems"][*index],
                route,
                compiled,
                Some(&links),
            );
            route.pop();
        }
    }

    fn faceplate(&mut self, path: &str, def: &Value) -> Option<Compiled> {
        if path.len() > 4096
            || !path.to_ascii_lowercase().starts_with("faceplates/")
            || !path.ends_with(".json")
        {
            return None;
        }
        let mut template = Compiled::default();
        let root_id = plate::element(&def["faceplate"]).unwrap_or_else(|| "0".into());
        let mut ids = HashSet::from([root_id.clone()]);
        let mut repeated = HashSet::new();
        for (index, item) in array(&def["screenItems"]).iter().enumerate() {
            let Some(id) = plate::element(item) else {
                continue;
            };
            if !ids.insert(id.clone()) {
                repeated.insert(id.clone());
            }
            if item["type"] == "HmiFaceplateContainer"
                && let Some(target) = child_definition(self.doc, path, item)
            {
                template.children.push((
                    index,
                    Step {
                        item_id: id,
                        target_path: target.to_owned(),
                    },
                ));
            }
        }
        if !repeated.is_empty() {
            template
                .children
                .retain(|(_, child)| !repeated.contains(&child.item_id));
            self.warn(format!("Ambiguous compiled item IDs at {path}."));
        }
        let mut sections = Vec::new();
        let mut declarations = Vec::new();
        let mut identities = BTreeMap::new();
        for module in records(&def["scriptModules"]) {
            if let Some(section) = module["globalSection"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            {
                sections.push(section);
            }
            for script in records(&module["scripts"]) {
                let Some(code) = script["code"].as_str() else {
                    continue;
                };
                let function = string(&script["functionName"]);
                if !usable(function) {
                    continue;
                }
                declarations.push(code);
                if let (Some(object), Some(element)) =
                    (module["objectID"].as_u64(), script["elementID"].as_u64())
                {
                    identities
                        .entry((object, element))
                        .and_modify(|v| *v = None)
                        .or_insert(Some(function));
                }
            }
        }
        if declarations.is_empty() {
            return (!template.children.is_empty()).then_some(template);
        }
        let mut seen = BTreeSet::new();
        sections.extend(declarations);
        sections.retain(|s| seen.insert(*s));
        let size = sections.iter().map(|s| s.len() + 1).sum::<usize>() - 1;
        if size > self.remaining.min(FILE_LIMIT) {
            self.warn(format!(
                "Faceplate script exceeds the source limit at {path}."
            ));
            return None;
        }
        self.remaining -= size;
        let source = sections.join("\n");
        let Some(parsed) = Module::inspect(&source).filter(|m| m.imports.is_empty()) else {
            self.warn(format!("Unsupported embedded script at {path}."));
            return None;
        };
        let linked = |handler: &Value| -> Option<&str> {
            if handler.get("flags").is_some_and(|v| v != 7)
                || handler
                    .get("systemId")
                    .is_some_and(|v| v.as_u64() != Some(u32::MAX as u64))
            {
                return None;
            }
            let key = (
                handler["objectId"].as_u64()?,
                handler["elementId"].as_u64()?,
            );
            identities
                .get(&key)
                .copied()
                .flatten()
                .filter(|f| parsed.functions.contains_key(*f))
        };
        let items = std::iter::once((&def["faceplate"], true))
            .chain(array(&def["screenItems"]).iter().map(|item| (item, false)));
        for (item, root) in items {
            let Some(element) = plate::element(item).or_else(|| root.then(|| root_id.clone()))
            else {
                continue;
            };
            if repeated.contains(&element) {
                continue;
            }
            let name = item["properties"]["Name"]
                .as_str()
                .filter(|s| usable(s))
                .unwrap_or_else(|| if root { string(&def["type"]) } else { &element });
            let mut add = |trigger: Trigger, func: &str| {
                template.handlers.push(CompiledHandler {
                    name: name.into(),
                    element: element.clone(),
                    root,
                    trigger,
                    function: func.to_owned(),
                });
            };
            for event in records(&item["events"]) {
                if event["eventType"] != "Script" {
                    continue;
                }
                let Some(function) = linked(&event["eventHandler"])
                    .filter(|_| event.get("flags").is_none_or(|v| v == 0))
                else {
                    self.warn(format!(
                        "Unsupported or ambiguous compiled event in {path}."
                    ));
                    continue;
                };
                let id = string(&event["eventId"]);
                let declared = clean(string(&event["eventName"]));
                let kind = if id.is_empty() { declared } else { clean(id) };
                if let Some(scene) = event_name(kind) {
                    add(Trigger::Event(scene.to_owned()), function);
                } else if (id.is_empty() || id == "Unknown")
                    && usable(declared)
                    && item["type"] == "HmiFaceplateContainer"
                    && let Some(child) = child_definition(self.doc, path, item)
                        .and_then(|path| self.doc.definitions.get(path))
                    && let Some(signature) =
                        deifinu::edits::interface_parameters(&child["interfaceEvents"], declared)
                    && parsed.functions[function].as_ref() == Some(&signature)
                {
                    add(Trigger::Event(declared.to_owned()), function);
                } else {
                    self.warn(format!("Unsupported compiled event in {path}."));
                }
            }
            if root {
                continue;
            }
            for (key, raw) in item["dynamics"].as_object().into_iter().flatten() {
                if !matches!(
                    raw["dynamicType"].as_str(),
                    Some("ScriptDynamic" | "HmiScriptDynamic")
                ) {
                    continue;
                }
                let script = raw.get("scriptDynamic").unwrap_or(raw);
                let handler = script.get("scriptHandler").unwrap_or(&script["script"]);
                if let Some(function) = linked(handler)
                    && let Some(trigger) = dynamic(clean(key).into(), script)
                {
                    add(trigger, function);
                } else {
                    self.warn(format!("Unsupported script dynamization in {path}."));
                }
            }
        }
        self.parsed.insert(path.into(), parsed);
        self.result.modules.insert(path.into(), source);
        Some(template)
    }
}

#[derive(Default)]
struct Compiled {
    handlers: Vec<CompiledHandler>,
    children: Vec<(usize, Step)>,
}
struct CompiledHandler {
    name: String,
    element: String,
    root: bool,
    trigger: Trigger,
    function: String,
}

fn event_name(name: &str) -> Option<&'static str> {
    [
        "Activated",
        "Deactivated",
        "Tapped",
        "ContextTapped",
        "KeyDown",
        "KeyUp",
        "Down",
        "Up",
        "InputFinished",
        "StateChanged",
        "Loaded",
        "Unloaded",
        "Initialized",
        "CommandFired",
        "Playing",
        "Paused",
        "Stopped",
        "GestureDetected",
        "AlarmStateTapped",
        "AlarmViewButtonTapped",
        "PlcCodeViewerButtonTapped",
        "TIAPortalButtonTapped",
    ]
    .into_iter()
    .find(|e| e.eq_ignore_ascii_case(name))
}

fn dynamic(property: String, binding: &Value) -> Option<Trigger> {
    if !usable(&property) {
        return None;
    }
    if binding["TagTriggerMode"] == "Automatic" || binding["tagTriggerMode"] == "Automatic" {
        return Some(Trigger::Automatic(property));
    }
    let raw = binding
        .get("Triggers")
        .or_else(|| binding.get("triggers"))?;
    let triggers = array(raw)
        .iter()
        .chain(raw.as_object().into_iter().flat_map(|m| m.values()));
    let mut tags = Vec::new();
    let mut seen = HashSet::new();
    let mut cycle = None;
    for trigger in triggers {
        if let Some(value) = trigger.get("Cycle").or_else(|| trigger.get("cycle")) {
            if cycle.is_some() || !tags.is_empty() {
                return None;
            }
            cycle = Some(match value.as_str()? {
                "T100ms" => 100,
                "T150ms" => 150,
                "T250ms" => 250,
                "T500ms" => 500,
                "T1s" => 1000,
                "T2s" => 2000,
                "T5s" => 5000,
                "T10s" => 10_000,
                "T1min" => 60_000,
                "T1h" => 3_600_000,
                _ => return None,
            });
        } else {
            let tag = ["Tag", "TagName", "tag", "tagName"]
                .into_iter()
                .find_map(|k| trigger[k].as_str())?;
            if !usable(tag) || cycle.is_some() {
                return None;
            }
            if seen.insert(tag) {
                tags.push(tag.to_owned());
            }
        }
    }
    if let Some(ms) = cycle {
        Some(Trigger::Cyclic(property, ms))
    } else if !tags.is_empty() {
        Some(Trigger::Tags(property, tags))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;

    const EVENT_PATH: &str = "source/Station/Panel/Screens/Main.screen.VirtualEventModule.hmi.js";
    const TRIGGER_PATH: &str =
        "source/Station/Panel/Screens/Main.screen.VirtualTriggerModule.hmi.js";
    const SCRIPT: &str =
        "import * as helpers from 'Declared';\r\nexport function Fire(){return helpers.run()}\r\n";
    const FP: &str = "faceplates/BitToggle/1.0/definition.json";

    fn package() -> Document {
        let mut doc = Document {
            manifest: json!({"contents":{"sources":[EVENT_PATH,TRIGGER_PATH],"resources":[]}}),
            screens: vec![
                json!({"sourcePath":"Station/Panel/Screens/Main.screen.hmi.yml","name":"Main","root":{
                    "id":"screen","name":"Main","properties":{},"children":[{"id":"btn","name":"Run","properties":{
                        "EventHandlers":{".Down":{"ObjectType":"HmiScriptEventHandler","EventName":".Down","Script":"VirtualEventModule.Fire"}},
                        "Caption":{"Dynamics":{"Text":{"ObjectType":"HmiScriptDynamic","Script":"VirtualTriggerModule.Caption","TagTriggerMode":"Automatic"}}}
                    }}]
                }}),
            ],
            ..Document::default()
        };
        doc.files
            .insert(EVENT_PATH.into(), SCRIPT.as_bytes().to_vec());
        doc.files.insert(
            TRIGGER_PATH.into(),
            b"export function Caption(){return 'ok'}".to_vec(),
        );
        global(
            &mut doc,
            "Panel",
            "Core",
            "Declared",
            "export function run(){return 1}",
            true,
        );
        doc
    }

    fn global(
        doc: &mut Document,
        owner: &str,
        stem: &str,
        alias: &str,
        source: &str,
        resource: bool,
    ) {
        let dir = format!("source/Station/{owner}/Scripts");
        let body = format!("{dir}/{stem}.hmi.js");
        let meta = format!("{dir}/{stem}.hmi.yml");
        let entry = if resource { "resources" } else { "sources" };
        doc.manifest["contents"][entry]
            .as_array_mut()
            .unwrap()
            .extend([json!(body), json!(meta)]);
        let name = stem.rsplit('/').next().unwrap();
        let declaration = format!(
            "#Version: 2.0\nScriptModules:\n  {alias}:\n    ObjectType: HmiScriptModule\n    ScriptFile: {name}.hmi.js\n"
        );
        doc.files.insert(body, source.as_bytes().to_vec());
        doc.files.insert(meta, declaration.into_bytes());
    }

    #[test]
    fn script_demo_links_events_dynamics_and_faceplate_instances_without_execution() {
        let doc = Document::open(Path::new("../examples/script-demo.deifinu")).unwrap();
        let catalog = Catalog::read(&doc);
        assert!(catalog.problems.is_empty(), "{:?}", catalog.problems);
        assert_eq!(catalog.modules.len(), 6);
        assert_eq!(catalog.bindings.len(), 22);
        assert!(catalog.bindings.iter().any(|b| b.function == "Loop_OnDown"));
        assert!(
            catalog
                .bindings
                .iter()
                .any(|b| b.trigger == Trigger::Tags("Text".into(), vec!["Setpoint".into()]))
        );
        assert!(
            catalog
                .bindings
                .iter()
                .any(|b| b.trigger == Trigger::Cyclic("Text".into(), 1_000))
        );
        let aliases: BTreeMap<_, _> = catalog
            .bindings
            .iter()
            .filter_map(|b| {
                let instance = b.faceplate.as_ref()?;
                assert_eq!(b.module, FP);
                assert_eq!(b.function, "Toggle_OnDown");
                assert_eq!(instance.name, "Toggle bit");
                Some((b.item.as_str(), instance.aliases["Bits"].as_str()))
            })
            .collect();
        assert_eq!(
            aliases,
            BTreeMap::from([("toggle-left", "LeftBits"), ("toggle-right", "RightBits")])
        );
        assert!(catalog.modules[FP].starts_with("let toggleCount = 0;\n"));
    }

    #[test]
    fn preserves_exact_module_and_device_scope_and_digests_authorized_state() {
        let mut doc = package();
        global(
            &mut doc,
            "Other",
            "Different",
            "Declared",
            "export function run(){return 2}",
            true,
        );
        let catalog = Catalog::read(&doc);
        assert!(catalog.problems.is_empty(), "{:?}", catalog.problems);
        assert_eq!(catalog.modules[EVENT_PATH], SCRIPT);
        assert_eq!(catalog.bindings.len(), 2);
        assert_eq!(
            catalog.globals(0)["Declared"],
            "export function run(){return 1}"
        );
        assert!(catalog.globals(2).is_empty());
        assert!(
            catalog
                .bindings
                .iter()
                .any(|b| b.trigger == Trigger::Automatic("Caption.Text".into()))
        );
        assert_eq!(catalog.digest, Catalog::read(&doc).digest);
        doc.files.get_mut(EVENT_PATH).unwrap().push(b'\n');
        let changed = Catalog::read(&doc);
        assert_ne!(catalog.digest, changed.digest);
        doc.screens[0]["root"]["children"][0]["properties"]["EventHandlers"][".Down"]["EventName"] =
            json!("Up");
        assert_ne!(changed.digest, Catalog::read(&doc).digest);
    }

    #[test]
    fn ambiguous_and_incomplete_module_names_do_not_authorize_an_import() {
        for resource in [false, true] {
            let mut doc = package();
            global(
                &mut doc,
                "Panel",
                "Area/Shadow",
                "declared",
                "export function run(){}",
                resource,
            );
            let catalog = Catalog::read(&doc);
            assert!(catalog.globals(0).is_empty());
            assert!(catalog.bindings.iter().all(|b| b.module != EVENT_PATH));
        }
        let mut doc = package();
        global(
            &mut doc,
            "Panel",
            "Broken",
            "Other",
            "export function f(){}",
            true,
        );
        doc.files.insert(
            "source/Station/Panel/Scripts/Broken.hmi.yml".into(),
            b"ScriptModules: [".to_vec(),
        );
        assert!(Catalog::read(&doc).globals(0).is_empty());
    }

    #[test]
    fn unknown_and_indirect_imports_cannot_reach_a_handler() {
        for module in [
            "import 'Other';export function run(){}",
            "import './Core';export function run(){}",
            "export function run(){return import('Other')}",
            "export function run(){return import('Declared' + '')}",
            "export function run(name){return import(name)}",
            "export function run(){return import.meta.url}",
        ] {
            let mut doc = package();
            doc.files.insert(
                "source/Station/Panel/Scripts/Core.hmi.js".into(),
                module.as_bytes().to_vec(),
            );
            global(
                &mut doc,
                "Other",
                "Other",
                "Other",
                "export function unrelated(){}",
                true,
            );
            let catalog = Catalog::read(&doc);
            assert!(
                catalog.bindings.iter().all(|b| b.module != EVENT_PATH),
                "{module}"
            );
        }
    }

    #[test]
    fn unknown_exports_undeclared_files_and_duplicate_items_are_inert() {
        for source in [
            "function Fire(){}",
            "export const Fire=1;",
            "export default function Fire(){}",
            "export function Fire(",
        ] {
            let mut doc = package();
            doc.files
                .insert(EVENT_PATH.into(), source.as_bytes().to_vec());
            assert!(
                Catalog::read(&doc)
                    .bindings
                    .iter()
                    .all(|b| b.module != EVENT_PATH)
            );
        }
        let mut doc = package();
        doc.manifest["contents"]["sources"] = json!([TRIGGER_PATH]);
        assert!(!Catalog::read(&doc).modules.contains_key(EVENT_PATH));
        let mut doc = package();
        doc.screens[0]["root"]["properties"]["ScriptModules"] = json!({"VirtualEventModule":{"ObjectType":"HmiScriptModule","ScriptFile":"Other.hmi.js"}});
        assert!(Catalog::read(&doc).bindings.is_empty());
        let mut doc = package();
        doc.screens[0]["root"]["id"] = json!("btn");
        assert!(Catalog::read(&doc).bindings.is_empty());
    }

    #[test]
    fn broken_faceplate_links_never_fall_back_to_function_names() {
        let mut doc = Document::open(Path::new("../examples/script-demo.deifinu")).unwrap();
        let approved = Catalog::read(&doc).digest;
        let item = doc.screens[0]["root"]["children"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|i| i["id"] == "toggle-left")
            .unwrap();
        item["properties"][".CustomProperties"][".InputBits"]["Tag"] = json!("RightBits");
        assert_ne!(Catalog::read(&doc).digest, approved);
        doc.definitions.get_mut(FP).unwrap()["screenItems"][0]["events"][0]["eventHandler"]["elementId"] =
            json!(99);
        assert!(
            Catalog::read(&doc)
                .bindings
                .iter()
                .all(|b| b.faceplate.is_none())
        );
    }

    #[test]
    fn editor_function_list_actions_use_the_exact_authored_companion() {
        let yaml = "#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    Width: 240
    Height: 120
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Button:
            ObjectType: HmiButton
            Left: 5
            Top: 10
            Width: 80
            Height: 30
";
        let request = json!({"source":yaml,"sourceStem":"Main","batch":{"screen":"Main","operations":[
            {"op":"setEvent","item":"Button","event":"Down","action":{"kind":"setTag","tag":"Selected","value":"\"quoted\"\nvalue"}},
            {"op":"setEvent","item":"Button","event":"Tapped","action":{"kind":"changeScreen","screen":"Details"}}
        ]}});
        let edited = deifinu::edits::edit_screen(&request).unwrap();
        assert_eq!(edited["diagnostics"], json!([]));
        let source = string(&edited["eventModule"]);
        assert!(
            source.contains(
                r#"HMIRuntime.Tags.SysFct.SetTagValue("Selected", "\"quoted\"\nvalue");"#
            )
        );
        assert!(source.contains(r#"HMIRuntime.UI.SysFct.ChangeScreen("Details", "~");"#));
        let document =
            deifinu::projection::parse(string(&edited["source"]), &mut 2_000_000).unwrap();
        let screen =
            deifinu::projection::project("Station/Panel/Screens/Main.screen.hmi.yml", &document)
                .unwrap();
        let mut doc = Document {
            manifest: json!({"contents":{"sources":[EVENT_PATH]}}),
            screens: vec![screen],
            ..Document::default()
        };
        doc.files
            .insert(EVENT_PATH.into(), source.as_bytes().to_vec());
        let catalog = Catalog::read(&doc);
        assert!(catalog.problems.is_empty(), "{:?}", catalog.problems);
        assert_eq!(catalog.modules[EVENT_PATH], source);
        assert_eq!(catalog.bindings.len(), 2);
        for event in ["Down", "Tapped"] {
            assert!(catalog.bindings.iter().any(|b| b.module == EVENT_PATH
                && b.trigger == Trigger::Event(event.into())
                && b.function == format!("Deifinu_{event}_1")));
        }
        // ESOrigin is descriptive only. Removing the reviewed JS entry
        // leaves both FunctionList actions unavailable.
        doc.files.clear();
        assert!(Catalog::read(&doc).bindings.is_empty());
    }

    #[test]
    fn devices_are_case_insensitive_and_unknown_ownership_stays_unresolved() {
        assert_eq!(
            device(
                "source/Station/Panel/Screens/Main.screen.hmi.yml",
                "screens"
            )
            .as_deref(),
            Some("station/panel")
        );
        assert_eq!(device("Scripts/A.hmi.js", "scripts").as_deref(), Some("."));
        assert_eq!(
            device("source/HMI tags/Test.hmi.yml", "hmi tags").as_deref(),
            Some(".")
        );
        for path in [
            "unknown.hmi.js",
            "source/../Scripts/Main.hmi.js",
            "source/Screens/Scripts/Probe.hmi.js",
        ] {
            assert!(device(path, "scripts").is_none());
        }
    }
}
