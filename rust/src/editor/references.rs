//! Validate destinations against the captured device before publishing a batch.
//! The editor engine plans text changes. Only the host knows which tags,
//! screens and compiled resources belong to this particular project.
use super::*;
use crate::bundle::array;
use inventory::device;

fn field<'a>(item: &'a Value, key: &str) -> &'a str {
    item[key].as_str().unwrap_or_default()
}

fn bits(kind: &str) -> u64 {
    match kind {
        "BOOL" => 1,
        "SINT" | "USINT" | "BYTE" => 8,
        "INT" | "UINT" | "WORD" => 16,
        "DINT" | "UDINT" | "DWORD" => 32,
        "LINT" | "ULINT" | "LWORD" => 64,
        _ => 0,
    }
}

fn scalar(kind: &str) -> bool {
    bits(kind) > 0
        || matches!(
            kind,
            "REAL" | "LREAL" | "CHAR" | "WCHAR" | "STRING" | "WSTRING" | "COLOR"
        )
}

fn direct(kind: &str, property: &str) -> bool {
    if matches!(property, "Visible" | "Enabled" | "IsAlternateState") {
        kind == "BOOL"
    } else {
        scalar(kind)
    }
}

fn one<T>(mut values: impl Iterator<Item = T>) -> Option<T> {
    let value = values.next()?;
    values.next().is_none().then_some(value)
}

// Use the same content check for interface assignments and event
// signatures. Either operation relies on the captured type declarations.
fn verify_capture(root: &Path, path: &str, entry: &Value) -> Result<()> {
    let file = resolve(root, path)?;
    let dir = file.parent().context("Missing faceplate directory.")?;
    ensure!(
        crate::registry::definition_matches(dir, entry)?,
        Problem(
            "stale_faceplate",
            "The captured faceplate changed. Reopen the project.".into()
        )
    );
    Ok(())
}

struct Catalog<'a> {
    project: &'a Project,
    screen: &'a Screen,
    tables: Vec<Value>,
    scripts: Vec<Value>,
    lists: Value,
    graphics: Value,
    issues: Vec<Value>,
}

impl Project {
    pub fn check_references(
        &self,
        screen: &Screen,
        batch: &Value,
        result: &Value,
        changes: &Changes,
    ) -> Result<Vec<Value>> {
        let ops = array(&batch["operations"]);
        if ops.iter().all(|op| {
            !matches!(
                field(op, "op"),
                "addItem"
                    | "setEvent"
                    | "setItemBinding"
                    | "bindTag"
                    | "setProperty"
                    | "setTypedProperty"
                    | "pasteItems"
                    | "duplicateSeries"
                    | "setFaceplateInterface"
            )
        }) {
            return Ok(vec![]);
        }
        let (tables, scripts) = self.resource_inventory(Some(screen), changes)?;
        let index = |name: &str| {
            self.manifest()["contents"][name]
                .as_str()
                .map(|path| self.json(path))
                .transpose()
        };
        let mut catalog = Catalog {
            project: self,
            screen,
            tables,
            scripts,
            issues: Vec::new(),
            lists: index("lists")?.unwrap_or_default(),
            graphics: index("graphics")?.unwrap_or_default(),
        };
        for op in ops {
            let item = field(op, "item");
            let property = field(op, "property");
            match field(op, "op") {
                "addItem" => {
                    for key in [
                        "Screen",
                        "ContainedType",
                        "ResourceList",
                        "Graphic",
                        "AlternateGraphic",
                    ] {
                        catalog.resource(field(op, "name"), key, field(&op["set"], key), false)?;
                    }
                }
                "setProperty" => catalog.resource(item, property, field(op, "value"), false)?,
                "setTypedProperty" => {
                    if let [Value::String(key)] = array(&op["path"]) {
                        catalog.resource(item, key, field(op, "value"), true)?;
                    }
                }
                "setEvent" => catalog.event(item, &op["action"], &result["eventImports"])?,
                "setItemBinding" => catalog.binding(item, property, &op["binding"]),
                "bindTag" => catalog.tag(item, property, field(op, "tag"), false, |kind| {
                    property != "IsAlternateState" || kind == "BOOL"
                }),
                _ => (),
            }
        }
        for (key, series) in [("pastedTags", false), ("seriesTags", true)] {
            for reference in array(&result[key]) {
                let property = reference["property"].as_str().unwrap_or("Tag");
                catalog.tag(
                    field(reference, "item"),
                    property,
                    field(reference, "tag"),
                    series,
                    |kind| {
                        if series {
                            direct(kind, property)
                        } else {
                            property != "IsAlternateState" || kind == "BOOL"
                        }
                    },
                );
            }
        }
        for assignment in array(&result["faceplateBindings"]) {
            catalog.faceplate(assignment)?;
        }
        Ok(catalog.issues)
    }
}

impl Catalog<'_> {
    fn reject(&mut self, code: &str, item: &str, property: &str, value: &str, message: &str) {
        self.issues.push(json!({"severity":"error","code":code,"screen":self.screen.name,"item":item,"property":property,
            "value":value,"message":message,"suggestion":"Choose a compatible captured resource from project inspect."}));
    }

    fn tag(
        &mut self,
        item: &str,
        property: &str,
        name: &str,
        exact: bool,
        compatible: impl FnOnce(&str) -> bool,
    ) {
        let found = one(self
            .tables
            .iter()
            .flat_map(|t| array(&t["tags"]))
            .filter(|tag| {
                ["name", "exportName"]
                    .iter()
                    .any(|key| field(tag, key).eq_ignore_ascii_case(name))
            }));
        let Some(tag) =
            found.filter(|tag| !exact || tag["name"] == name || tag["exportName"] == name)
        else {
            return self.reject(
                "tag_not_found",
                item,
                property,
                name,
                "Choose a unique tag on the selected screen's device.",
            );
        };
        let kind = field(tag, "dataType").to_ascii_uppercase();
        if !compatible(&kind) {
            self.reject(
                "tag_type_incompatible",
                item,
                property,
                name,
                "The captured tag type is incompatible with this binding.",
            );
        }
    }

    fn binding(&mut self, item: &str, property: &str, binding: &Value) {
        let method = field(binding, "kind");
        let mut by_value = false;
        if matches!(method, "graphicList" | "textList") {
            let list = field(binding, "list");
            let name = list.strip_prefix("@Default.").unwrap_or(list);
            let record = &self.lists[format!("{method}s")][name];
            let anonymous = record["id"].as_i64().is_some_and(|id| {
                name == format!("list-{id}")
                    || record["objectId"]
                        .as_i64()
                        .is_some_and(|oid| name == format!("list-{oid}-{id}"))
            });
            if anonymous || !matches!(field(record, "mode"), "value" | "bit" | "bit-number") {
                return self.reject(
                    "list_not_found",
                    item,
                    property,
                    list,
                    "Choose a named list of the requested kind.",
                );
            }
            by_value = record["mode"] == "value";
        }
        self.tag(item, property, field(binding, "tag"), false, |kind| {
            let width = bits(kind);
            let real = matches!(kind, "REAL" | "LREAL");
            match method {
                "tag" => direct(kind, property),
                "range" if binding["inputType"] == "DInt" => matches!(
                    kind,
                    "SINT" | "USINT" | "BYTE" | "INT" | "UINT" | "WORD" | "DINT"
                ),
                "range" => (2..=32).contains(&width) || real,
                "bit" => binding["bit"].as_u64().is_some_and(|bit| bit < width),
                "graphicList" | "textList" => width > 0 || (real && by_value),
                _ => false,
            }
        });
    }

    fn event(&mut self, item: &str, action: &Value, aliases: &Value) -> Result<()> {
        match field(action, "kind") {
            "changeScreen" => self.resource(item, "Screen", field(action, "screen"), false)?,
            "setTag" => self.tag(item, "tag", field(action, "tag"), false, |_| true),
            "script" => {
                for import in array(&action["imports"]) {
                    let name = aliases[field(import, "alias")]
                        .as_str()
                        .unwrap_or_else(|| field(import, "module"));
                    if one(self
                        .scripts
                        .iter()
                        .filter(|s| s["name"] == name && s["modulePath"].is_string()))
                    .is_none()
                    {
                        self.reject(
                            "script_not_found",
                            item,
                            "imports",
                            name,
                            "Choose a unique global script on this device.",
                        );
                    }
                }
            }
            _ => (),
        }
        Ok(())
    }

    fn resource(&mut self, item: &str, property: &str, value: &str, typed: bool) -> Result<()> {
        if value.is_empty() {
            return Ok(());
        }
        let (kind, found) = match property {
            "Screen" => {
                let device_name = |s: &Screen| {
                    device(&s.source_path, "Screens")
                        .unwrap_or_default()
                        .to_lowercase()
                };
                let selected = device_name(self.screen);
                (
                    "screen",
                    one(self
                        .project
                        .screens()
                        .iter()
                        .filter(|s| s.name == value && device_name(s) == selected))
                    .is_some(),
                )
            }
            "ContainedType" => ("faceplate", self.definition(value)?.is_some()),
            "ResourceList" => {
                let name = value.strip_prefix("@Default.").unwrap_or(value);
                (
                    "list",
                    ["graphicLists", "textLists"]
                        .iter()
                        .any(|key| self.lists[*key].get(name).is_some()),
                )
            }
            "Graphic" | "AlternateGraphic" => {
                let name = value.strip_prefix("GraphicCollection.");
                let paths: BTreeSet<_> = array(&self.graphics["graphics"])
                    .iter()
                    .filter(|g| g["name"] == name.unwrap_or(value))
                    .filter_map(|g| g["file"].as_str())
                    .collect();
                (
                    "graphic",
                    if typed {
                        name.is_some()
                            && paths.len() == 1
                            && paths.iter().all(|p| self.project.files().contains_key(*p))
                    } else {
                        !paths.is_empty()
                    },
                )
            }
            _ => return Ok(()),
        };
        if !found {
            self.reject(
                &format!("{kind}_not_found"),
                item,
                property,
                value,
                "This reference has no matching resource on the selected device.",
            );
        }
        Ok(())
    }

    fn definition(&self, token: &str) -> Result<Option<Value>> {
        let entries = array(&self.project.manifest()["contents"]["faceplates"]);
        let Some(entry) = one(entries
            .iter()
            .filter(|entry| entry["containedType"] == token))
        else {
            return Ok(None);
        };
        if !paths::is_hash(field(entry, "contentHash")) {
            return Ok(None);
        }
        let path = field(entry, "path");
        let doc = self.project.json(path)?;
        verify_capture(self.project.root(), path, entry)?;
        Ok((doc["compiledName"] == token).then_some(doc))
    }

    fn faceplate(&mut self, assignment: &Value) -> Result<()> {
        let (item, port, token) = (
            field(assignment, "item"),
            field(assignment, "interfaceName"),
            field(assignment, "faceplateType"),
        );
        let kind = field(assignment, "bindingKind");
        if kind == "structureTag" {
            self.reject(
                "faceplate_structure_unverified",
                item,
                port,
                port,
                "Connect structured interfaces in TIA Portal.",
            );
            return Ok(());
        }
        let Some(doc) = self.definition(token)? else {
            self.reject(
                "faceplate_not_found",
                item,
                port,
                token,
                "Choose a unique captured faceplate definition.",
            );
            return Ok(());
        };
        let Some(member) = one(array(&doc["interface"])
            .iter()
            .filter(|v| v["name"] == port))
        else {
            self.reject(
                "faceplate_interface_not_found",
                item,
                port,
                port,
                "Choose a unique interface in the captured definition.",
            );
            return Ok(());
        };
        let declared = match (field(member, "$type"), field(member, "tagPropertyType")) {
            ("" | "VCS20FaceplateTagProperty", "SimpleTag") | ("VCS20FaceplateTagProperty", "") => {
                "tag"
            }
            ("", "") if !field(member, "localTagName").is_empty() => "tag",
            ("" | "VCS20FaceplateProperty", "") => "simple",
            _ => "unsupported",
        };
        let data_type = ["tagType", "dataType", "typeSpecifier"]
            .iter()
            .find_map(|k| member[*k].as_str())
            .unwrap_or_default();
        let expected = data_type
            .split(',')
            .next()
            .unwrap()
            .trim()
            .trim_start_matches("ChromDataType_")
            .to_ascii_uppercase();
        if member.get("isArray").is_some_and(|a| a != false)
            || kind != declared
            || !scalar(&expected)
            || (kind == "simple" && !field(assignment, "dataType").eq_ignore_ascii_case(&expected))
        {
            self.reject(
                "faceplate_interface_incompatible",
                item,
                port,
                port,
                "The assignment does not match the captured interface kind or scalar type.",
            );
        } else if let Some(tag) = assignment["tag"].as_str() {
            self.tag(item, port, tag, false, |kind| kind == expected);
        }
        Ok(())
    }
}

impl Project {
    // Resolve only actual event targets. A caller cannot supply an event
    // declaration in a batch: it must come from the captured package.
    pub(crate) fn faceplate_events(&self, screen: &Screen, operations: &[Value]) -> Result<Value> {
        let entries = array(&self.manifest()["contents"]["faceplates"]);
        let mut names = BTreeSet::new();
        let mut tokens = BTreeSet::new();
        let mut events = json!({});
        for op in operations.iter().rev() {
            match field(op, "op") {
                "setEvent" if !matches!(field(op, "event"), "Activated" | "Deactivated") => {
                    names.insert(field(op, "item"));
                }
                "renameItem" | "copyItem" if names.remove(field(op, "name")) => {
                    names.insert(field(op, "item"));
                }
                "addItem"
                    if names.remove(field(op, "name")) && op["type"] == "HmiFaceplateContainer" =>
                {
                    tokens.insert(field(&op["set"], "ContainedType"));
                }
                _ => (),
            }
        }
        if entries.is_empty() || (names.is_empty() && tokens.is_empty()) {
            return Ok(events);
        }
        let view = self.json(&screen.view_path)?;
        let mut stack = vec![&view["root"]];
        let mut pins = Vec::new();
        while let Some(node) = stack.pop() {
            if let Some(token) = node["faceplateType"].as_str() {
                if names.contains(field(node, "name")) {
                    tokens.insert(token);
                }
                if node["faceplate"].is_object() {
                    pins.push((token, &node["faceplate"]));
                }
            }
            stack.extend(array(&node["children"]));
        }
        let mut budget = 128 * 1024 * 1024u64;
        for token in tokens {
            let Some(entry) = one(entries.iter().filter(|fp| fp["containedType"] == token)) else {
                continue;
            };
            let path = field(entry, "path");
            if !path.starts_with("faceplates/")
                || !path.ends_with("/definition.json")
                || !paths::is_hash(field(entry, "contentHash"))
                || pins.iter().any(|(t, pin)| {
                    *t == token
                        && (pin["status"] != "resolved"
                            || pin["path"] != path
                            || !field(pin, "contentHash")
                                .eq_ignore_ascii_case(field(entry, "contentHash")))
                })
            {
                continue;
            }
            let size = self
                .files()
                .get(path)
                .context("Missing faceplate definition.")?
                .size;
            budget = budget
                .checked_sub(size)
                .context("Faceplate declarations exceed the capture budget.")?;
            let definition = self.json(path)?;
            if definition["interfaceEvents"].is_array() {
                verify_capture(self.root(), path, entry)?;
                events[token] = definition["interfaceEvents"].clone();
            }
        }
        Ok(events)
    }
}
