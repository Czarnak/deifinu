//! Text and font companions can each carry their own language profile. Submit
//! only changed fields so the native editor can preserve the other languages.
use super::*;

fn library<'a>(doc: &'a Document, screen: &Value, font: bool) -> Option<&'a Value> {
    let source = text(&screen["sourcePath"]);
    let stem = source
        .strip_suffix(".screen.hmi.yml")
        .or_else(|| source.strip_suffix(".screen.hmi.yaml"))?;
    let (library, root) = if font {
        ("FontLibrary", "FontDescLibraries")
    } else {
        ("TextLibrary", "TextLibraries")
    };
    let path = format!("source/{stem}.screen.{library}.hmi.yml");
    doc.libraries.get(&path)?.get(root)?.get(library)
}

pub(crate) fn languages(
    doc: &Document,
    screen: Option<&Value>,
    language: &str,
    font: bool,
) -> Vec<String> {
    let locales = |list: &Value| {
        array(list)
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    if let Some(screen) = screen {
        for kind in [font, !font] {
            if let Some(lib) = library(doc, screen, kind) {
                let found = locales(&lib["Languages"]);
                if !found.is_empty() {
                    return found;
                }
            }
        }
    }
    let project = locales(&doc.manifest["languages"]);
    if project.is_empty() {
        vec![if language.is_empty() {
            "en-US".into()
        } else {
            language.into()
        }]
    } else {
        project
    }
}

pub(super) fn value<'a>(
    doc: &'a Document,
    screen: &Value,
    raw: &'a str,
    locale: &str,
    font: bool,
) -> Option<&'a str> {
    let Some(key) = raw.strip_prefix(if font { "FontLibrary." } else { "TextLibrary." }) else {
        return Some(raw);
    };
    let lib = library(doc, screen, font)?;
    let index = array(&lib["Languages"]).iter().position(|v| v == locale)?;
    let field = &lib["Entries"][key][if font { "FontDescription" } else { "Text" }];
    if index == 0 && field.is_string() {
        field.as_str()
    } else {
        field.get(index)?.as_str()
    }
}

pub(super) fn parse_font(raw: &str) -> Option<Value> {
    let fields = raw.split(';').collect::<Vec<_>>();
    let [family, size, italic, underline, strikeout, weight] = fields.as_slice() else {
        return None;
    };
    let flag = |s: &str| match s.trim().to_ascii_lowercase().as_str() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    };
    let size = size
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite() && *n > 0.)?;
    let weight = weight.trim().parse::<u16>().ok().filter(|n| *n <= 1000)?;
    Some(
        json!({"family":family,"size":size,"italic":flag(italic)?,"underline":flag(underline)?,"strikeout":flag(strikeout)?,"weight":weight}),
    )
}

pub(super) fn source<'a>(
    doc: &Document,
    node: &'a Value,
    spec: &'a Value,
    key: &str,
    choice: Option<&str>,
) -> &'a str {
    let props = &node["properties"];
    if let Some(choice) = choice {
        return text(&props["SelectionItems"][choice]["Text"]);
    }
    if key != "Font" {
        return text(&props[key]);
    }
    let Some(raw) = props.get("Font") else {
        return array(&spec["properties"])
            .iter()
            .find(|p| p["name"] == "Font")
            .and_then(|p| measured(doc, spec, p))
            .map(text)
            .unwrap_or_default();
    };
    text(raw.get("Description").unwrap_or(raw))
}

struct Editor<'a> {
    doc: &'a Document,
    screen: &'a Value,
    node: &'a Value,
    spec: &'a Value,
    language: &'a str,
}

impl Editor<'_> {
    fn draft(&self, key: &str, choice: Option<&str>) -> Value {
        let font = key == "Font";
        let locales = languages(self.doc, Some(self.screen), self.language, font);
        let mut op = json!({"op":if font{"setItemFonts"}else{"setItemTexts"},"item":self.node["name"],"languages":locales,"values":{}});
        if !font {
            op["property"] = json!(key);
        }
        if let Some(name) = choice {
            op["selectionItem"] = json!(name);
        }
        if font && self.node["properties"].get("Font").is_none() {
            let raw = source(self.doc, self.node, self.spec, key, None);
            if let Some(default) = parse_font(raw) {
                for locale in &locales {
                    op["values"][locale] = default.clone();
                }
            }
        }
        op
    }

    fn row(
        &self,
        ui: &mut egui::Ui,
        label: &str,
        key: &str,
        choice: Option<&str>,
    ) -> Option<Value> {
        let path = match choice {
            Some(part) => vec!["SelectionItems", part, key],
            None if key == "Font" => vec!["Font", "Description"],
            None => vec![key],
        };
        if dynamic(&self.node["properties"], &path) {
            row(ui, label, "Driven by a binding", false);
            return None;
        }
        let raw = source(self.doc, self.node, self.spec, key, choice);
        let summary = value(self.doc, self.screen, raw, self.language, key == "Font")
            .filter(|s| !s.is_empty())
            .unwrap_or("Unset");
        let summary = summary
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(24)
            .collect::<String>();
        row(ui, label, &summary, true).then(|| self.draft(key, choice))
    }
}

pub(super) fn show(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: &Value,
    node: &Value,
    spec: &Value,
    language: &str,
) -> Option<Value> {
    let fields = array(&spec["properties"])
        .iter()
        .filter(|p| matches!(text(&p["name"]), "Text" | "AlternateText" | "Font"))
        .collect::<Vec<_>>();
    let choices = &node["properties"]["SelectionItems"];
    let checkbox = node["objectType"] == "HmiCheckBoxGroup";
    if fields.is_empty() && !checkbox {
        return None;
    }
    let editor = Editor {
        doc,
        screen,
        node,
        spec,
        language,
    };
    let mut op = None;
    ui.collapsing("Text and fonts", |ui| {
        for p in fields {
            let key = text(&p["name"]);
            let label = if key == "AlternateText" {
                "Alternate text"
            } else {
                key
            };
            if let Some(change) = editor.row(ui, label, key, None) {
                op = Some(change);
            }
        }
        if checkbox {
            let entries = choices
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(_, part)| part["ObjectType"] == "HmiSelectionItemPart");
            for (i, (key, part)) in entries.enumerate() {
                let label = format!("Choice {}", i + 1);
                let path = ["SelectionItems", key, "IsSelected"];
                let mut selected = part["IsSelected"] == true
                    || text(&part["IsSelected"]).eq_ignore_ascii_case("true");
                let title = format!("{label} initially selected");
                let control = egui::Checkbox::new(&mut selected, title);
                if ui
                    .add_enabled(!dynamic(&node["properties"], &path), control)
                    .changed()
                {
                    op = Some(json!({
                        "op":"setTypedProperty","item":node["name"],"path":path,"value":selected
                    }));
                }
                if let Some(change) = editor.row(ui, &label, "Text", Some(key)) {
                    op = Some(change);
                }
            }
        }
    });
    op
}

fn font_fields(ui: &mut egui::Ui, raw: &str, patch: &mut Value, first: bool) {
    let before = parse_font(raw).unwrap_or_else(|| json!({}));
    let field = |key: &str| patch.get(key).unwrap_or(&before[key]);
    let mut family = text(field("family")).to_owned();
    let mut size = number(field("size")).unwrap_or(14.);
    let mut weight = number(field("weight")).unwrap_or(400.) as u16;
    let styles = ["italic", "underline", "strikeout"].map(|key| (key, field(key) == true));
    let mut updates = json!({});
    ui.horizontal_wrapped(|ui| {
        ui.label("Family");
        if ui
            .add(
                egui::TextEdit::singleline(&mut family)
                    .hint_text("Font family")
                    .desired_width(178.),
            )
            .changed()
        {
            updates["family"] = json!(family);
            if first && patch.get("size").is_none() {
                updates["size"] = json!(size);
            }
        }
        ui.label("Size");
        if ui
            .add(
                egui::DragValue::new(&mut size)
                    .speed(0.1)
                    .range(0.01..=10000.)
                    .clamp_existing_to_range(false),
            )
            .changed()
        {
            updates["size"] = json!(size);
        }
        ui.label("Weight");
        if ui
            .add(egui::DragValue::new(&mut weight).range(0..=1000))
            .changed()
        {
            updates["weight"] = json!(weight);
        }
    });
    ui.horizontal(|ui| {
        for (key, mut yes) in styles {
            if ui.checkbox(&mut yes, key).changed() {
                updates[key] = json!(yes);
            }
        }
    });
    if let Some(map) = patch.as_object_mut() {
        map.extend(updates.as_object().unwrap().clone());
    }
}

pub(super) fn fields(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: &Value,
    node: &Value,
    spec: &Value,
    op: &mut Value,
) {
    let font = op["op"] == "setItemFonts";
    let key = if font {
        "Font"
    } else {
        op["property"].as_str().unwrap_or("Text")
    };
    let choice = op["selectionItem"].as_str();
    let raw = source(doc, node, spec, key, choice);
    section(ui, choice.unwrap_or(key));
    let mut locales = languages(doc, Some(screen), "en-US", font);
    if doc.manifest["languages"]
        .as_array()
        .is_none_or(Vec::is_empty)
        && library(doc, screen, false).is_none()
        && library(doc, screen, true).is_none()
        && !array(&op["languages"]).is_empty()
    {
        locales = array(&op["languages"])
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
    }
    let Some(values) = op.get_mut("values").and_then(Value::as_object_mut) else {
        return;
    };
    let first = font && raw.is_empty();
    if first {
        ui.label("Enter a family and size for every language to create the first font.");
    }
    for locale in locales {
        let before = value(doc, screen, raw, &locale, font).unwrap_or_default();
        ui.push_id(&locale, |ui| {
            ui.strong(&locale);
            if font {
                let mut patch = values.get(&locale).cloned().unwrap_or_else(|| json!({}));
                font_fields(ui, before, &mut patch, first);
                if patch.as_object().is_some_and(|p| !p.is_empty()) {
                    values.insert(locale.clone(), patch);
                }
            } else {
                let mut draft = values
                    .get(&locale)
                    .and_then(Value::as_str)
                    .unwrap_or(before)
                    .to_owned();
                if ui
                    .add(
                        egui::TextEdit::multiline(&mut draft)
                            .desired_rows(2)
                            .desired_width(f32::INFINITY),
                    )
                    .changed()
                {
                    values.insert(locale.clone(), Value::String(draft));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};

    fn stage(project: &Project, operations: Value) -> Result<Project> {
        let plan = batch::apply(project, &json!({"screen":"Main","operations":operations}))?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        project.stage(plan.changes)
    }

    fn panel<'a>(doc: &'a Document, name: &str) -> Editor<'a> {
        let screen = &doc.screens[0];
        let node = nodes(screen)
            .into_iter()
            .find(|node| node["name"] == name)
            .unwrap();
        let spec = catalogue(text(&node["objectType"])).unwrap();
        Editor {
            doc,
            screen,
            node,
            spec,
            language: "en-US",
        }
    }

    #[test]
    fn text_alternate_font_and_checkbox_drafts_preserve_other_languages() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Labels.deifinu");
        editor::create(&root, None)?;
        let p = stage(
            &Project::open(&root)?,
            json!([{"op":"createScreen","name":"Main","width":640,"height":480}]),
        )?;
        let p = stage(
            &p,
            json!([
                {"op":"addItem","name":"Pump","type":"HmiButton","text":{"en-US":"Run","pl-PL":"Start"}},
                {"op":"addItem","name":"Options","type":"HmiCheckBoxGroup"}
            ]),
        )?;
        let doc = Document::from_project(&p)?;
        let button = panel(&doc, "Pump");
        let choices = panel(&doc, "Options");
        let mut caption = button.draft("Text", None);
        assert_eq!(caption["languages"], json!(["en-US", "pl-PL"]));
        caption["values"]["pl-PL"] = json!("Uruchom");
        let mut alternate = button.draft("AlternateText", None);
        alternate["values"]["en-US"] = json!("Stop");
        let mut font = button.draft("Font", None);
        for lang in ["en-US", "pl-PL"] {
            font["values"][lang] =
                json!({"family":"Example Sans","size":17,"weight":700,"italic":true});
        }
        let mut label = choices.draft("Text", Some("SelectionItems_0"));
        label["values"]["pl-PL"] = json!("Alarm");
        let p = stage(&p, json!([caption, alternate, font, label]))?;
        let doc = Document::from_project(&p)?;
        let button = panel(&doc, "Pump");
        let choices = panel(&doc, "Options");
        let read = |editor: &Editor<'_>, key: &str, choice: Option<&str>, locale: &str| {
            let raw = source(&doc, editor.node, editor.spec, key, choice);
            value(&doc, editor.screen, raw, locale, key == "Font")
                .unwrap()
                .to_owned()
        };
        assert_eq!(read(&button, "Text", None, "en-US"), "Run");
        assert_eq!(read(&button, "Text", None, "pl-PL"), "Uruchom");
        assert_eq!(read(&button, "AlternateText", None, "en-US"), "Stop");
        assert_eq!(
            read(&choices, "Text", Some("SelectionItems_0"), "pl-PL"),
            "Alarm"
        );
        assert_eq!(
            read(&choices, "Text", Some("SelectionItems_0"), "en-US"),
            "Text 1"
        );
        let after = parse_font(&read(&button, "Font", None, "pl-PL")).unwrap();
        assert_eq!(after["size"], 17.);
        assert_eq!(after["italic"], true);
        assert_eq!(after["weight"], 700);
        Ok(())
    }

    #[test]
    fn inspector_drafts_use_typed_paths_alpha_and_dynamic_protection() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Properties.deifinu");
        editor::create(&root, None)?;
        let p = stage(
            &Project::open(&root)?,
            json!([{"op":"createScreen","name":"Main","width":640,"height":480}]),
        )?;
        let p = stage(
            &p,
            json!([{"op":"addItem","name":"Pump","type":"HmiButton"}]),
        )?;
        let doc = Document::from_project(&p)?;
        let editor = panel(&doc, "Pump");
        let prop = |name: &str| {
            array(&editor.spec["properties"])
                .iter()
                .find(|p| p["name"] == name)
                .unwrap()
        };
        let draft = |node: &Value, name: &str| {
            typed_operation(&doc, editor.screen, node, editor.spec, prop(name))
        };
        let mut background = draft(editor.node, "BackColor").unwrap();
        background["value"] = json!("#1a2b3c70");
        let mut mode = draft(editor.node, "ContentMode").unwrap();
        assert_eq!(mode["path"], json!(["Content", "ContentMode"]));
        mode["value"] = json!("Text");
        let mut enabled = draft(editor.node, "Enabled").unwrap();
        enabled["value"] = json!(false);
        let mut blocked = editor.node.clone();
        blocked["properties"]["Dynamics"]["x"] =
            json!({"Property":".Content.ContentMode","Tag":"Source"});
        assert!(draft(&blocked, "ContentMode").is_err());
        let p = stage(&p, json!([background, mode, enabled]))?;
        let next = Document::from_project(&p)?;
        let button = panel(&next, "Pump");
        let props = &button.node["properties"];
        assert_eq!(argb(&props["BackColor"]), Some(0x701a2b3c));
        assert_eq!(props["Content"]["ContentMode"], "Text");
        assert_eq!(props["Enabled"], false);
        Ok(())
    }
}
