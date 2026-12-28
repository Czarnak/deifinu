//! Build editor operations from the retained document. Opening a form never
//! evaluates a module or writes any project files.
use super::*;
use deifinu::edits::{catalogue, module_name, parse_module};
use serde_json::json;
mod api;
mod assist;
#[cfg(test)]
mod assist_tests;
mod completion;
mod diagnostics;
mod facts;
mod lexical;
mod navigation;
mod syntax;

use assist::code;
use facts::Scope;

fn source_text(bytes: &[u8]) -> Option<&str> {
    // The batch writer restores the original BOM when saving a retained file.
    std::str::from_utf8(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)).ok()
}

fn module_body<'a>(source: &'a str, name: &str) -> Option<&'a str> {
    let tree = parse_module(source).ok()?;
    let root = tree.root_node();
    for export in root.named_children(&mut root.walk()) {
        if export.kind() != "export_statement"
            || source[export.byte_range()]
                .trim_start_matches("export")
                .trim_start()
                .starts_with("default")
        {
            continue;
        }
        let Some(function) = export.child_by_field_name("declaration") else {
            continue;
        };
        if function.kind() != "function_declaration"
            || module_name(function.child_by_field_name("name")?, source) != name
        {
            continue;
        }
        let node = function.child_by_field_name("body")?;
        let body = &source[node.start_byte() + 1..node.end_byte() - 1];
        // The editor wraps each authored body with one newline on each side.
        for newline in ["\r\n", "\n", "\r"] {
            if let Some(inner) = body
                .strip_prefix(newline)
                .and_then(|b| b.strip_suffix(newline))
            {
                return Some(inner);
            }
        }
        return Some(body);
    }
    None
}

fn retained_body<'a>(doc: &'a Document, screen: &Value, reference: &str) -> Option<&'a str> {
    let (module, function) = reference.split_once('.')?;
    if !matches!(module, "VirtualEventModule" | "VirtualTriggerModule") {
        return None;
    }
    let source = text(&screen["sourcePath"]);
    let stem = source.get(..source.len().checked_sub(".hmi.yml".len())?)?;
    let path = format!("source/{stem}.{module}.hmi.js");
    let bytes = doc.files.get(&path).or_else(|| {
        doc.files
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(&path))
            .map(|(_, v)| v)
    })?;
    module_body(source_text(bytes)?, function)
}

// Recover structured actions only for the single, generated function-list call.
// Parse its arguments as data so extra statements cannot be discarded.
fn function_list(body: &str) -> Option<Value> {
    let body = body.trim().strip_suffix(");")?;
    if let Some(args) = body.strip_prefix("HMIRuntime.UI.SysFct.ChangeScreen(") {
        let (screen, target): (String, String) = serde_json::from_str(&format!("[{args}]")).ok()?;
        return (target == "~").then(|| json!({"kind":"changeScreen","screen":screen}));
    }
    let args = body.strip_prefix("HMIRuntime.Tags.SysFct.SetTagValue(")?;
    let (tag, value): (String, Value) = serde_json::from_str(&format!("[{args}]")).ok()?;
    (value.is_string() || value.is_boolean() || value.is_number())
        .then(|| json!({"kind":"setTag","tag":tag,"value":value}))
}

fn event_handler<'a>(item: &'a Value, event: &str) -> Option<&'a Value> {
    item["properties"]["EventHandlers"]
        .as_object()?
        .iter()
        .find(|(key, h)| {
            h["EventName"]
                .as_str()
                .unwrap_or(key)
                .trim_start_matches('.')
                == event
        })
        .map(|(_, v)| v)
}

fn event_op(doc: &Document, screen: &Value, item: &Value, event: &str) -> Value {
    let action = if let Some(handler) = event_handler(item, event) {
        let reference = text(&handler["Script"]);
        let body = retained_body(doc, screen, reference);
        if let Some(body) = body {
            if handler["ESOrigin"] == "FunctionList"
                && let Some(action) = function_list(body)
            {
                action
            } else {
                json!({"kind":"script","script":body})
            }
        } else {
            let name = reference
                .strip_prefix("VirtualEventModule.")
                .unwrap_or(reference);
            json!({"kind":"existing","functionName":name})
        }
    } else {
        json!({"kind":"script","script":""})
    };
    json!({"op":"setEvent","item":item["name"],"event":event,"action":action})
}

fn dynamic<'a>(item: &'a Value, property: &str) -> Option<&'a Value> {
    item["properties"]["Dynamics"]
        .as_object()?
        .iter()
        .find(|(key, d)| *key == property || d["Property"] == property)
        .map(|(_, v)| v)
}

fn property_op(doc: &Document, screen: &Value, item: &Value, property: &str) -> Option<Value> {
    let script = match dynamic(item, property) {
        Some(d) => retained_body(doc, screen, text(&d["Script"]))?,
        None => match property {
            "Text" => "return \"\";",
            "BackColor" => "return 0xFF00786C;",
            _ => "return true;",
        },
    };
    Some(json!({"op":"setPropertyScript","item":item["name"],"property":property,"script":script}))
}

fn binding_op(item: &Value, property: &str) -> Value {
    // Retargeting an existing tag must preserve the direction and converter.
    if let Some(d) = dynamic(item, property) {
        return json!({"op":"bindTag","item":item["name"],"property":property,"tag":d["Tag"]});
    }
    json!({"op":"setItemBinding","item":item["name"],"property":property,
        "binding":{"kind":"tag","tag":""}})
}

fn interface_events<'a>(doc: &'a Document, item: &Value) -> &'a [Value] {
    doc.definitions
        .get(text(&item["faceplate"]["path"]))
        .map_or(&[], |definition| array(&definition["interfaceEvents"]))
}

pub(super) fn object_actions(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: &Value,
    item: &Value,
) -> Option<Value> {
    let kind = text(&item["objectType"]);
    let info = catalogue(kind)?;
    let mut op = None;
    ui.horizontal_wrapped(|ui| {
        let events = array(&info["events"]);
        let interface = interface_events(doc, item);
        if !events.is_empty() || !interface.is_empty() {
            ui.menu_button("Events", |ui| {
                for e in events.iter().chain(interface) {
                    let event = text(&e["name"]);
                    let label = if event_handler(item, event).is_some() {
                        format!("{event} · Edit…")
                    } else {
                        format!("{event}…")
                    };
                    if ui.button(label).clicked() {
                        op = Some(event_op(doc, screen, item, event));
                        ui.close();
                    }
                }
            });
        }
        let properties: &[&str] = match kind {
            "HmiRectangle" => &["BackColor", "Visible"],
            "HmiTextItem" => &["Text"],
            _ => &[],
        };
        if !properties.is_empty() {
            ui.menu_button("Property script", |ui| {
                for &key in properties {
                    // Parse only on click, never on every repaint.
                    if let Some(d) = dynamic(item, key) {
                        if d["ObjectType"] != "HmiScriptDynamic" {
                            ui.add_enabled(false, egui::Button::new(format!("{key} · Bound")));
                            continue;
                        }
                        if ui.button(format!("{key} · Edit…")).clicked() {
                            op = property_op(doc, screen, item, key);
                            if op.is_none() {
                                ui.data_mut(|data| data.insert_temp(ui.id().with(key), true));
                            }
                        }
                        if ui.data(|data| {
                            data.get_temp::<bool>(ui.id().with(key)).unwrap_or_default()
                        }) {
                            ui.label("The current script could not be read.");
                        }
                    } else if ui.button(format!("{key}…")).clicked() {
                        op = property_op(doc, screen, item, key);
                    }
                    if op.is_some() {
                        ui.close();
                    }
                }
            });
        }

        let keys = array(&info["properties"])
            .iter()
            .filter_map(|p| {
                let [Value::String(key)] = array(&p["vciPath"]) else {
                    return None;
                };
                let key = key.as_str();
                let permitted = matches!(
                    (kind, key),
                    ("HmiIOField" | "HmiSymbolicIOField", "ProcessValue")
                        | ("HmiToggleSwitch", "IsAlternateState")
                ) || matches!(key, "Visible" | "Enabled") && p["kind"] == "boolean";
                let existing = dynamic(item, key);
                let editable = existing.map_or(permitted, |d| {
                    d["ObjectType"] == "HmiTagDynamic" && d["Tag"].is_string()
                });
                editable.then_some(key)
            })
            .collect::<Vec<_>>();
        if !keys.is_empty() {
            ui.menu_button("Bind tag", |ui| {
                for key in keys {
                    let label = dynamic(item, key).map_or_else(
                        || format!("{key}…"),
                        |d| format!("{key} · {}…", text(&d["Tag"])),
                    );
                    if ui.button(label).clicked() {
                        op = Some(binding_op(item, key));
                        ui.close();
                    }
                }
            });
        }
    });
    op
}

pub(super) fn device_dir(screen: Option<&Value>, folder: &str) -> String {
    let mut parts = vec!["source"];
    if let Some(screen) = screen {
        for dir in text(&screen["sourcePath"]).split('/') {
            if dir.eq_ignore_ascii_case("Screens") {
                break;
            }
            if dir.ends_with(".yml") {
                break;
            }
            parts.push(dir);
        }
    }
    parts.push(folder);
    parts.join("/")
}

fn new_global(screen: Option<&Value>) -> Value {
    json!({"op":"createGlobalScript","directory":device_dir(screen,"Scripts"),"name":"Shared",
        "source":"export function example() {\n    return true;\n}\n"})
}

fn globals(doc: &Document) -> impl Iterator<Item = (&str, &str)> {
    array(&doc.manifest["contents"]["resources"])
        .iter()
        .filter_map(|v| {
            let path = v.as_str()?;
            let stem = path.strip_suffix(".hmi.yml")?;
            if !stem.starts_with("source/")
                || !stem.split('/').any(|s| s.eq_ignore_ascii_case("Scripts"))
            {
                return None;
            }
            let js = doc.files.get(&format!("{stem}.hmi.js"))?;
            Some((path, source_text(js)?))
        })
}

pub(super) fn global_actions(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: Option<&Value>,
) -> Option<Value> {
    let mut op = None;
    ui.menu_button("Global scripts", |ui| {
        if ui.button("New module…").clicked() {
            op = Some(new_global(screen));
            ui.close();
        }
        egui::ScrollArea::vertical()
            .max_height(280.)
            .show(ui, |ui| {
                for (path, source) in globals(doc) {
                    let name = path
                        .trim_start_matches("source/")
                        .trim_end_matches(".hmi.yml");
                    if ui.button(name).clicked() {
                        op = Some(json!({"op":"setGlobalScript","path":path,"source":source}));
                        ui.close();
                    }
                }
            });
    });
    op
}

fn input(ui: &mut egui::Ui, value: &mut Value, label: &str) {
    ui.label(label);
    if let Value::String(s) = value {
        ui.text_edit_singleline(s);
    }
}

fn tag_input(ui: &mut egui::Ui, tag: &mut Value, doc: &Document) {
    ui.horizontal_wrapped(|ui| {
        input(ui, tag, "Tag");
        if !doc.start.is_empty() {
            egui::ComboBox::from_id_salt("tag names")
                .selected_text("Choose tag")
                .show_ui(ui, |ui| {
                    for name in doc.start.keys() {
                        ui.selectable_value(tag, json!(name), name);
                    }
                });
        }
    });
}

fn tag_value(ui: &mut egui::Ui, value: &mut Value) {
    ui.horizontal_wrapped(|ui| {
        ui.label("Value");
        if ui.selectable_label(value.is_boolean(), "Boolean").clicked() && !value.is_boolean() {
            *value = json!(true);
        }
        if ui.selectable_label(value.is_number(), "Number").clicked() && !value.is_number() {
            *value = json!(0);
        }
        if ui.selectable_label(value.is_string(), "Text").clicked() && !value.is_string() {
            *value = json!("");
        }
    });
    match value {
        Value::Bool(v) => {
            ui.checkbox(v, "True");
        }
        Value::String(s) => {
            ui.text_edit_singleline(s);
        }
        Value::Number(n) => {
            let mut v = n.as_f64().unwrap_or_default();
            if ui.add(egui::DragValue::new(&mut v).speed(0.1)).changed() {
                *value = json!(v);
            }
        }
        _ => {}
    }
}

fn binding_fields(ui: &mut egui::Ui, op: &mut Value, doc: &Document) {
    section(ui, "Tag binding");
    if op["op"] == "bindTag" {
        ui.label("Keep the existing converter and direction.");
        tag_input(ui, &mut op["tag"], doc);
        return;
    }
    let boolean = matches!(text(&op["property"]), "Visible" | "Enabled");
    let binding = &mut op["binding"];
    if !matches!(text(&binding["kind"]), "tag" | "bit") {
        ui.label("Edit this binding in the advanced batch.");
        return;
    }
    tag_input(ui, &mut binding["tag"], doc);
    if boolean {
        ui.horizontal(|ui|{
            let bit = binding["kind"]=="bit";
            if ui.selectable_label(!bit,"Direct").clicked() && bit {
                *binding = json!({"kind":"tag","tag":binding["tag"]});
            }
            if ui.selectable_label(bit,"Single bit").clicked() && !bit {
                *binding = json!({"kind":"bit","tag":binding["tag"],"bit":0,"on":true,"off":false,"fallback":false});
            }
        });
        if binding["kind"] == "bit" {
            ui.horizontal_wrapped(|ui| {
                ui.label("Bit");
                let mut bit = binding["bit"].as_u64().unwrap_or_default();
                if ui
                    .add(egui::DragValue::new(&mut bit).range(0..=63))
                    .changed()
                {
                    binding["bit"] = json!(bit);
                }
                for (field, label) in [
                    ("off", "When clear"),
                    ("on", "When set"),
                    ("fallback", "Fallback"),
                ] {
                    if let Value::Bool(v) = &mut binding[field] {
                        ui.checkbox(v, label);
                    }
                }
            });
        }
    }
}

fn event_params(doc: &Document, screen: Option<&Value>, item_name: &str, event: &str) -> String {
    let mut params = match event {
        "Tapped" | "ContextTapped" | "Down" | "Up" => "item, x, y, modifiers, trigger",
        "KeyDown" | "KeyUp" => "item, keyCode, modifiers",
        "InputFinished" => "item, value",
        "StateChanged" => "item, isAlternate",
        "CommandFired" => "item, commandId, custom",
        "GestureDetected" => "item, gesture",
        _ => "item",
    }
    .to_owned();
    if params == "item"
        && let Some(data) = screen
            .into_iter()
            .flat_map(nodes)
            .find(|item| item["name"] == item_name && item["objectType"] == "HmiFaceplateContainer")
            .and_then(|item| {
                interface_events(doc, item)
                    .iter()
                    .find(|e| e["name"] == event)
            })
    {
        for param in array(&data["params"]) {
            params.push_str(", ");
            params.push_str(text(&param["name"]));
        }
    }

    params
}

// Alternative action bodies live only in this modal. Only the currently
// visible action goes into the batch or its subsequent review.
fn switch_action(ui: &egui::Ui, id: egui::Id, current: &Value, kind: &str) -> Value {
    ui.data_mut(|d| {
        let drafts = d.get_temp_mut_or_default::<BTreeMap<String, Value>>(id);
        if let Some(old) = current["kind"].as_str() {
            drafts.insert(old.to_owned(), current.clone());
        }
        drafts.remove(kind).unwrap_or_else(|| match kind {
            "script" => json!({"kind":kind,"script":""}),
            "setTag" => json!({"kind":kind,"tag":"","value":true}),
            "changeScreen" => json!({"kind":kind,"screen":""}),
            "existing" => json!({"kind":kind,"functionName":""}),
            _ => Value::Null,
        })
    })
}

fn event_exports(doc: &Document, screen: &Value, params: &str) -> Vec<String> {
    let stem = text(&screen["sourcePath"]).trim_end_matches(".hmi.yml");
    let path = format!("source/{stem}.VirtualEventModule.hmi.js");
    let Some(source) = doc.files.get(&path).and_then(|b| source_text(b)) else {
        return vec![];
    };
    syntax::exports(source)
        .into_iter()
        .filter(|(_, args)| {
            args.trim_start_matches('(')
                .trim_end_matches(')')
                .split(',')
                .map(str::trim)
                .eq(params.split(", "))
        })
        .map(|(name, _)| name)
        .collect()
}

fn event_fields(ui: &mut egui::Ui, op: &mut Value, doc: &Document, screen: Option<&Value>) {
    section(ui, "Event action");
    let event = text(&op["event"]).to_owned();
    let item_name = text(&op["item"]).to_owned();
    // Missing and null have different meanings. Rendering a partially edited
    // batch must never turn a missing action into an instruction to detach.
    let Some(action) = op.get_mut("action") else {
        return;
    };
    let mut kind = if action.is_null() {
        "remove"
    } else {
        text(&action["kind"])
    };
    let initial = kind;
    let choices = [
        ("script", "JavaScript"),
        ("changeScreen", "Change screen"),
        ("setTag", "Set tag"),
        ("existing", "Link exported function"),
        ("remove", "Remove handler"),
    ];
    let current = choices
        .iter()
        .find(|(k, _)| *k == kind)
        .map_or("Choose action", |(_, v)| *v);
    egui::ComboBox::from_id_salt("action")
        .width(240.)
        .selected_text(current)
        .show_ui(ui, |ui| {
            for (k, v) in choices {
                ui.selectable_value(&mut kind, k, v);
            }
        });
    if initial != kind {
        let id = ui.make_persistent_id((
            "action drafts",
            screen.map(|s| text(&s["sourcePath"])),
            &item_name,
            &event,
        ));
        *action = switch_action(ui, id, action, kind);
    }
    match text(&action["kind"]) {
        "script" => {
            let params = event_params(doc, screen, &item_name, &event);
            let imports = action["imports"].clone();
            code(
                ui,
                doc,
                &mut action["script"],
                &format!("Handler body for {event}({params})"),
                Scope::handler(screen, &item_name, &params, &imports),
            );
            let candidates = assist::modules(ui);
            ui.collapsing("Add module imports", |ui| {
                ui.small(
                    "Existing imports are retained. Enter a global module and its namespace alias.",
                );
                if let Some(imports) = action.get_mut("imports").and_then(Value::as_array_mut) {
                    let mut remove = None;
                    for (i, entry) in imports
                        .iter_mut()
                        .enumerate()
                        .filter(|(_, e)| e.is_object())
                    {
                        ui.horizontal_wrapped(|ui| {
                            input(ui, &mut entry["module"], "Module");
                            if !candidates.is_empty() {
                                egui::ComboBox::from_id_salt(("import", i))
                                    .selected_text("Choose module")
                                    .show_ui(ui, |ui| {
                                        for name in &candidates {
                                            ui.selectable_value(
                                                &mut entry["module"],
                                                json!(name),
                                                name,
                                            );
                                        }
                                    });
                            }
                            input(ui, &mut entry["alias"], "Alias");
                            if ui.button("Remove").clicked() {
                                remove = Some(i);
                            }
                        });
                    }
                    if let Some(i) = remove {
                        imports.remove(i);
                    }
                }
                if ui.button("Add import").clicked() {
                    if action.get("imports").is_none() {
                        action["imports"] = json!([]);
                    }
                    if let Some(imports) = action["imports"].as_array_mut() {
                        imports.push(json!({"module":"","alias":""}));
                    }
                }
            });
        }
        "existing" => {
            ui.horizontal(|ui| {
                input(
                    ui,
                    &mut action["functionName"],
                    "VirtualEventModule function",
                );
            });
            if let Some(screen) = screen {
                let params = event_params(doc, Some(screen), &item_name, &event);
                egui::ComboBox::from_id_salt("matching handlers")
                    .selected_text("Choose compatible handler")
                    .show_ui(ui, |ui| {
                        let names = event_exports(doc, screen, &params);
                        if names.is_empty() {
                            ui.small(format!("No exported handler matches ({params})."));
                        }
                        for name in &names {
                            ui.selectable_value(&mut action["functionName"], json!(name), name);
                        }
                    });
            }
        }
        "changeScreen" => {
            ui.horizontal_wrapped(|ui| {
                input(ui, &mut action["screen"], "Target");
                egui::ComboBox::from_id_salt("destination")
                    .selected_text("Choose screen")
                    .show_ui(ui, |ui| {
                        let directory = device_dir(screen, "Screens");
                        for screen in doc.screens.iter().filter(|s| {
                            screen.is_none()
                                || device_dir(Some(s), "Screens").eq_ignore_ascii_case(&directory)
                        }) {
                            ui.selectable_value(
                                &mut action["screen"],
                                screen["name"].clone(),
                                text(&screen["name"]),
                            );
                        }
                    });
            });
        }
        "setTag" => {
            tag_input(ui, &mut action["tag"], doc);
            tag_value(ui, &mut action["value"]);
        }
        _ if action.is_null() => {
            ui.label("This detaches the handler. Its function stays in the module.");
        }
        _ => {}
    }
}

pub(super) fn fields(ui: &mut egui::Ui, op: &mut Value, doc: &Document, screen: Option<&Value>) {
    if let Some(item) = op["item"].as_str() {
        let field = op["event"].as_str().unwrap_or(text(&op["property"]));
        ui.strong(format!("{item} · {field}"));
    }
    match text(&op["op"]) {
        "setEvent" => event_fields(ui, op, doc, screen),
        "setPropertyScript" => {
            section(ui, "Property script");
            let item = text(&op["item"]).to_owned();
            let property = text(&op["property"]).to_owned();
            code(
                ui,
                doc,
                &mut op["script"],
                &format!(
                    "Synchronous body (item, triggerDataSet) · Return {}.",
                    match property.as_str() {
                        "Visible" => "a boolean",
                        "Text" => "a string",
                        "BackColor" => "a 32-bit color",
                        _ => "a property value",
                    }
                ),
                Scope::property_script(screen, &item, &property),
            );
        }
        "bindTag" | "setItemBinding" => binding_fields(ui, op, doc),
        "createGlobalScript" | "setGlobalScript" => {
            section(ui, "Global script");
            if op["op"] == "createGlobalScript" {
                ui.horizontal(|ui| input(ui, &mut op["directory"], "Directory"));
                ui.horizontal(|ui| input(ui, &mut op["name"], "Module name"));
            } else {
                ui.monospace(text(&op["path"]));
            }
            let path = op["path"].as_str().map(str::to_owned).unwrap_or_else(|| {
                format!("{}/{}.hmi.yml", text(&op["directory"]), text(&op["name"]))
            });
            code(
                ui,
                doc,
                &mut op["source"],
                "JavaScript module source",
                Scope::module(&path),
            );
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};

    fn save(project: &Project, ops: Value) -> Result<Project> {
        let batch = json!({"screen":"Main", "operations":ops});
        let plan = batch::apply(project, &batch)?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        project.save(plan.changes)
    }

    #[test]
    fn prefill_and_reapply_scripts_from_a_saved_project() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Form.deifinu");
        editor::create(&root, None)?;
        let project = Project::open(&root)?;
        let project = save(
            &project,
            json!([{"op":"createScreen","name":"Main","width":800,"height":480}]),
        )?;
        let project = save(
            &project,
            json!([{"op":"addItem","type":"HmiRectangle","name":"Box"}]),
        )?;
        let doc = Document::from_project(&project)?;
        let screen = &doc.screens[0];
        let item = nodes(screen)[0];
        let mut event = event_op(&doc, screen, item, "Tapped");
        event["action"]["script"] = json!("const text = 'a } brace';\nHMIRuntime.Trace(text);");
        let mut property = property_op(&doc, screen, item, "Visible").unwrap();
        property["script"] = json!("return item.Name !== 'Hidden';");
        let global = new_global(Some(screen));
        assert_eq!(global["directory"], "source/Scripts");
        let project = save(&project, json!([event, property, global]))?;
        let doc = Document::from_project(&project)?;
        let screen = &doc.screens[0];
        let item = nodes(screen)[0];
        assert_eq!(event_op(&doc, screen, item, "Tapped"), event);
        assert_eq!(
            property_op(&doc, screen, item, "Visible").unwrap(),
            property
        );
        let (path, source) = globals(&doc).next().unwrap();
        assert_eq!(path, "source/Scripts/Shared.hmi.yml");
        assert!(source.contains("export function example()"));
        let global = json!({"op":"setGlobalScript","path":path,"source":source});
        let plan = batch::apply(
            &project,
            &json!({"screen":"Main","operations":[event,property,global]}),
        )?;
        assert!(
            plan.success() && plan.changes.is_empty(),
            "{:?}",
            plan.diagnostics
        );
        event["action"] = json!({"kind":"changeScreen","screen":"Main"});
        let mut global = global;
        global["source"] = json!(source.replace("return true;", "return false;"));
        let project = save(&project, json!([event, global]))?;
        let doc = Document::from_project(&project)?;
        let screen = &doc.screens[0];
        assert_eq!(event_op(&doc, screen, nodes(screen)[0], "Tapped"), event);
        assert!(globals(&doc).next().unwrap().1.contains("return false;"));
        event["action"] = json!({"kind":"script","script":"return )"});
        let plan = batch::apply(&project, &json!({"screen":"Main","operations":[event]}))?;
        assert!(!plan.success() && plan.changes.is_empty());
        Ok(())
    }

    #[test]
    fn prefill_only_exact_generated_actions_and_retarget_converted_tags() {
        assert_eq!(source_text(b"\xef\xbb\xbfexport {}"), Some("export {}"));
        let source = "export async function Tap(item) {\r\n  const x = '}' ;\r\n}\r\n";
        assert_eq!(module_body(source, "Tap"), Some("  const x = '}' ;"));
        assert_eq!(
            function_list(r#"HMIRuntime.Tags.SysFct.SetTagValue("A,B", false);"#),
            Some(json!({"kind":"setTag","tag":"A,B","value":false}))
        );
        assert!(
            function_list(r#"HMIRuntime.Tags.SysFct.SetTagValue("A", false); extra();"#).is_none()
        );
        let item = json!({"name":"Button","properties":{"Dynamics":{"D":{"Property":"Visible","Tag":"Flag","ValueConverter":"Bit3"}}}});
        assert_eq!(
            binding_op(&item, "Visible"),
            json!({"op":"bindTag","item":"Button","property":"Visible","tag":"Flag"})
        );
        assert_eq!(binding_op(&item, "Enabled")["binding"]["kind"], "tag");
        assert_eq!(
            device_dir(
                Some(&json!({"sourcePath":"Line/Pc/Screens/Area/Main.screen.hmi.yml"})),
                "Scripts"
            ),
            "source/Line/Pc/Scripts"
        );
    }

    #[test]
    fn form_repaints_never_change_a_draft() {
        let ctx = egui::Context::default();
        let doc = Document::default();
        let _ = ctx.run(Default::default(), |ctx| {
            egui::CentralPanel::default().show(ctx,|ui|{
                for (idx,op) in [
                    new_global(None),
                    json!({"op":"setPropertyScript","item":"Name","script":"return true;","property":"Visible"}),
                    json!({"op":"setEvent","event":"Tapped","action":{"kind":"script","script":"item.Name;"}}),
                    json!({"op":"setEvent","event":"Tapped","action":{"kind":"setTag","tag":"A","value":3}}),
                    json!({"op":"setEvent","event":"Tapped","action":null}),
                    json!({"op":"setItemBinding","property":"Visible","binding":{"kind":"bit","bit":2,"off":true,"on":false,"fallback":false,"tag":"Flag"}}),
                    json!({"op":"setEvent","action":123}),
                    json!({"op":"setEvent","item":"Box","event":"Tapped"}),
                ].into_iter().enumerate() {
                    let mut input = json!({"operations":[op]}).to_string();
                    ui.push_id(idx,|ui|assert!(!form::form(ui,&mut input,"en-US",&doc,None)));
                }
            });
        });
    }
}
