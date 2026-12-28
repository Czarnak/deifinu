//! Offline SIMATIC SD import preflight. Unknown object types and incomplete
//! library inventories are deliberately left for TIA Portal to resolve.
use super::{catalogue, yaml};
use anyhow::{Context, Result, anyhow, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) fn tia_name(name: &str) -> Option<&'static str> {
    if name.trim().is_empty() {
        Some("A TIA name must contain a non-whitespace character.")
    } else if name
        .chars()
        .any(|c| c < ' ' || r#"|/\.,;:"'<>~#$*?"#.contains(c))
    {
        Some("This name contains a character reserved in WinCC Unified object names.")
    } else {
        None
    }
}

pub(super) fn file_stem(name: &str) -> Option<&'static str> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|s| {
                matches!(
                    s,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
    {
        return Some("This name resolves to a Windows device when used as a VCI filename.");
    }
    if name.ends_with([' ', '.']) {
        return Some("A VCI file stem must not end in a space or a period.");
    }
    tia_name(name)
}

pub(super) fn read(source: &str) -> Result<Value> {
    ensure!(
        source.len() <= 32 * 1024 * 1024,
        "SIMATIC SD source exceeds the 32 MiB file limit."
    );
    let version = source
        .trim_start_matches('\u{feff}')
        .split(['\n', '\r'])
        .map(str::trim)
        .take_while(|line| line.is_empty() || line.starts_with('#'))
        .filter_map(|line| line.strip_prefix("#Version:"))
        .map(str::trim)
        .last();
    ensure!(
        version == Some("2.0"),
        "Expected the SIMATIC SD header #Version: 2.0."
    );
    let document = yaml::failsafe(source).map_err(|error| {
        let message = error.to_string();
        match message.as_str() {
            "Expected one YAML mapping document."
            | "YAML aliases are unsupported."
            | "SIMATIC SD YAML nesting is too deep."
            | "SIMATIC SD YAML has too many nodes." => error,
            _ => anyhow!("Could not read SIMATIC SD YAML syntax."),
        }
    })?;
    ensure!(document.is_object(), "Expected one YAML mapping document.");
    Ok(document)
}

fn entries(data: &Value) -> impl Iterator<Item = (&str, &Value)> {
    data.as_object()
        .into_iter()
        .flatten()
        .filter(|(_, value)| value.is_object())
        .map(|(name, data)| (name.as_str(), data))
}

fn strings(data: &Value) -> Option<HashSet<&str>> {
    Some(data.as_array()?.iter().filter_map(Value::as_str).collect())
}

#[derive(Clone, Copy, Default)]
struct Location<'a> {
    screen: Option<&'a str>,
    item: Option<&'a str>,
}

impl<'a> Location<'a> {
    fn at(self, item: &'a str) -> Self {
        Self {
            item: Some(item),
            ..self
        }
    }

    fn issue(
        self,
        code: &str,
        message: impl Into<String>,
        property: Option<&str>,
        value: Option<&str>,
    ) -> Value {
        let severity = if matches!(
            code,
            "value_converter_default_ignored" | "unverified_item_event"
        ) {
            "warning"
        } else {
            "error"
        };
        let mut result = json!({"severity":severity,"code":code,"message":message.into()});
        for (field, part) in [
            ("screen", self.screen),
            ("item", self.item),
            ("property", property),
            ("value", value),
        ] {
            if let Some(part) = part {
                result[field] = json!(part);
            }
        }
        result
    }
}

struct Item<'a> {
    name: &'a str,
    data: &'a Value,
    path: String,
    parent: Option<&'a str>,
    skipped: Option<usize>,
    lost: Vec<&'a str>,
}

fn collect<'a>(
    items: &mut Vec<Item<'a>>,
    owner: &'a Value,
    base: &str,
    parent: Option<&'a str>,
    skipped: Option<usize>,
) {
    for (name, data) in entries(&owner["Items"]) {
        let index = items.len();
        let group = data["ObjectType"] == "HmiGroup";
        if let Some(outer) = skipped {
            items[outer].lost.push(name);
        }
        let skipped = skipped.or_else(|| (group && parent.is_some()).then_some(index));
        let path = format!("{base}.Items.{name}");
        items.push(Item {
            name,
            data,
            path: path.clone(),
            parent,
            skipped,
            lost: vec![],
        });
        collect(items, data, &path, group.then_some(name), skipped);
    }
}

fn scripts(modules: &Value, location: Location, options: &Value, issues: &mut Vec<Value>) {
    let retained = strings(&options["retainedFiles"]);
    for (name, data) in entries(modules) {
        let value = data["ScriptFile"].as_str();
        let at = location.at(name);
        let file = value.unwrap_or_default();
        if file.len() <= ".hmi.js".len()
            || file.contains(['/', '\\', ':'])
            || !file.to_ascii_lowercase().ends_with(".hmi.js")
        {
            issues.push(at.issue("invalid_script_companion", format!("Script module \"{name}\" needs a .hmi.js companion filename in its source directory."),Some("ScriptFile"),value));
        } else if retained.as_ref().is_some_and(|files| !files.contains(file)) {
            issues.push(at.issue(
                "missing_script_companion",
                format!("Script module \"{name}\" references missing companion \"{file}\"."),
                Some("ScriptFile"),
                value,
            ));
        }
    }
}

struct Screen<'a> {
    name: &'a str,
    paths: HashSet<&'a str>,
    by_name: HashMap<&'a str, Vec<&'a str>>,
    converters: &'a Value,
}

impl Screen<'_> {
    fn dynamics(
        &self,
        owner: &Value,
        at: Location,
        skipped: Option<&str>,
        issues: &mut Vec<Value>,
    ) {
        let screen = self.name;
        for (property, dynamic) in entries(&owner["Dynamics"]) {
            let prop = Some(property);
            if dynamic["ObjectType"] == "HmiPropertyLinkDynamic" {
                let value = dynamic["Source"].as_str();
                let source = value.unwrap_or_default();
                if source.is_empty() {
                    issues.push(at.issue(
                        "missing_property_source",
                        "The property link has no source.",
                        prop,
                        value,
                    ));
                } else if let Some((name, field)) = source.split_once('.')
                    && !name.is_empty()
                    && !field.is_empty()
                    && !field.contains(['.', '#'])
                    && let Some(paths) = self.by_name.get(name)
                {
                    let mut issue=at.issue("unqualified_property_source",format!("Source \"{source}\" needs the full screen item path and a #Property suffix."),prop,value);
                    if let [path] = paths.as_slice() {
                        issue["suggestion"] = json!(format!("{path}#{field}"));
                    }
                    issues.push(issue);
                } else if let Some((path, field)) = source.split_once('#')
                    && !field.is_empty()
                    && !field.contains('#')
                    && path
                        .strip_prefix(screen)
                        .is_some_and(|s| s.starts_with(".Layers."))
                    && !self.paths.contains(path)
                {
                    issues.push(at.issue("missing_property_source",format!("Source \"{source}\" does not resolve to an object on screen \"{screen}\"."),prop,value));
                }
            }
            if let Some(value) = dynamic["ValueConverter"].as_str() {
                if self.converters[value]["ObjectType"] != "HmiValueConverter" {
                    issues.push(at.issue("missing_value_converter",format!("Embedded value converter \"{value}\" is not defined on screen \"{screen}\"."),prop,Some(value)));
                } else if let Some(group) = skipped {
                    issues.push(at.issue("nested_group_converter",format!("TIA can fail to resolve value converter \"{value}\" when it skips nested group \"{group}\"."),prop,Some(value)));
                }
            }
        }
    }
}

fn events(item: &Item, profile: bool, at: Location, issues: &mut Vec<Value>) {
    let kind = item.data["ObjectType"].as_str().unwrap_or_default();
    if kind == "HmiFaceplateContainer" || (kind != "HmiGroup" && !profile) {
        return;
    }
    let description = catalogue(kind);
    let known = description.and_then(|d| d["events"].as_array());
    if kind != "HmiGroup" && known.is_none() {
        return;
    }
    for (handler, raw) in entries(&item.data["EventHandlers"]) {
        let Some(event) = raw["EventName"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if known.is_some_and(|events| events.iter().any(|e| e["name"] == event)) {
            continue;
        }
        let (code, message) = if description.is_some_and(|d| d["group"] == "event-only") {
            (
                "unverified_item_event",
                format!(
                    "Event \"{event}\" in \"{handler}\" is unverified for {kind}. Review it in TIA Portal."
                ),
            )
        } else {
            (
                "unsupported_item_event",
                format!(
                    "Event \"{event}\" in \"{handler}\" is not supported on {kind} for this profile."
                ),
            )
        };
        issues.push(at.issue(code, message, Some("EventName"), Some(event)));
    }
}

fn screen(source: &Value, options: &Value, issues: &mut Vec<Value>) {
    let selected = options["screen"].as_str();
    let mapping = &source["Screens"];
    let Some((name, data)) = entries(mapping).next().filter(|(name, data)| {
        mapping.as_object().is_some_and(|m| m.len() == 1)
            && selected.is_none_or(|s| s == *name)
            && data["ObjectType"] == "HmiScreen"
    }) else {
        issues.push(
            Location {
                screen: selected,
                item: None,
            }
            .issue(
                "invalid_screen_import_source",
                "The package must contain exactly one matching HmiScreen mapping.",
                None,
                None,
            ),
        );
        return;
    };
    let location = Location {
        screen: Some(name),
        item: None,
    };
    if let Some(issue) = file_stem(name) {
        issues.push(location.issue("invalid_screen_name", issue, None, Some(name)));
    }
    let mut items = Vec::new();
    for (layer, raw) in entries(&data["Layers"]) {
        collect(
            &mut items,
            raw,
            &format!("{name}.Layers.{layer}"),
            None,
            None,
        );
    }
    let mut context = Screen {
        name,
        paths: HashSet::new(),
        by_name: HashMap::new(),
        converters: &data["ValueConverters"],
    };
    for item in &items {
        context.paths.insert(&item.path);
        context
            .by_name
            .entry(item.name)
            .or_default()
            .push(&item.path);
    }
    for (name, converter) in entries(context.converters) {
        if converter["ObjectType"] == "HmiValueConverter" && converter.get("Default").is_some() {
            issues.push(location.at(name).issue("value_converter_default_ignored",format!("TIA can ignore \"{name}.Default\" and use the owning dynamized property's value instead."),Some("Default"),None));
        }
    }
    scripts(&data["ScriptModules"], location, options, issues);
    context.dynamics(data, location, None, issues);
    let known = strings(&options["knownFaceplateTypes"]);
    let pc = options["profile"]["tiaVersion"] == "V21.1"
        && options["profile"]["deviceType"] == "PcRuntime";
    for (index, item) in items.iter().enumerate() {
        let at = location.at(item.name);
        if let Some(issue) = tia_name(item.name) {
            issues.push(at.issue("invalid_item_name", issue, None, Some(item.name)));
        }
        if item.skipped == Some(index) {
            let lost = if item.lost.is_empty() {
                String::new()
            } else {
                format!(
                    " Its contained objects will also be lost: {}.",
                    item.lost.join(", ")
                )
            };
            issues.push(at.issue(
                "nested_group_import_loss",
                format!(
                    "TIA skips nested group \"{}\" inside group \"{}\".{lost}",
                    item.name,
                    item.parent.unwrap_or_default()
                ),
                None,
                None,
            ));
        }
        events(item, pc, at, issues);
        if item.data["ObjectType"] == "HmiFaceplateContainer"
            && let Some(value) = item.data["ContainedType"]
                .as_str()
                .filter(|s| !s.is_empty())
            && known.as_ref().is_some_and(|types| !types.contains(value))
        {
            issues.push(at.issue(
                "missing_faceplate_type",
                format!("Faceplate type \"{value}\" is missing from the destination library."),
                Some("ContainedType"),
                Some(value),
            ));
        }
        context.dynamics(item.data, at, item.skipped.map(|i| items[i].name), issues);
    }
}

fn mappings(data: &Value) -> bool {
    data.as_object()
        .is_some_and(|m| m.values().all(Value::is_object))
}

fn tag_groups(data: &Value, at: Location, issues: &mut Vec<Value>) -> bool {
    let mut found = false;
    for key in ["SimpleTags", "StructureTags", "ArrayTags"] {
        if let Some(tags) = data.get(key) {
            found = true;
            if !mappings(tags) {
                issues.push(at.issue(
                    "invalid_tag_table_source",
                    format!("\"{key}\" needs named tag mappings."),
                    Some(key),
                    None,
                ));
            }
        }
    }
    found
}

fn one(request: &Value) -> Value {
    let kind = request["kind"].as_str().unwrap_or_default();
    let options = &request["options"];
    let mut issues = vec![];
    let location = Location::default();
    let source = match read(request["files"]["source"].as_str().unwrap_or_default()) {
        Ok(source) => source,
        Err(error) => {
            let (code, screen) = match kind {
                "screen" => ("invalid_screen_import_source", options["screen"].as_str()),
                "script" => ("invalid_script_import_source", None),
                _ => ("invalid_tag_table_source", None),
            };
            return json!([Location { screen, item: None }.issue(
                code,
                error.to_string(),
                None,
                None
            )]);
        }
    };
    match kind {
        "screen" => screen(&source, options, &mut issues),
        "script" => {
            let modules = &source["ScriptModules"];
            if !mappings(modules) || entries(modules).next().is_none() {
                issues.push(location.issue(
                    "invalid_script_import_source",
                    "A global script source needs named ScriptModules mappings.",
                    None,
                    None,
                ));
            } else {
                scripts(modules, location, options, &mut issues);
            }
        }
        _ => {
            if let Some(tables) = source.get("TagTables") {
                if !mappings(tables) || entries(tables).next().is_none() {
                    issues.push(location.issue(
                        "invalid_tag_table_source",
                        "A TagTables section needs named table mappings.",
                        None,
                        None,
                    ));
                }
                for (name, table) in entries(tables) {
                    tag_groups(table, location.at(name), &mut issues);
                }
            } else if !tag_groups(&source, location, &mut issues) {
                issues.push(location.issue(
                    "invalid_tag_table_source",
                    "No tag table or supported SIMATIC SD tag group was found.",
                    None,
                    None,
                ));
            }
        }
    }
    Value::Array(issues)
}

pub(super) fn check(input: &Value) -> Result<Value> {
    Ok(input
        .as_array()
        .context("Expected an array of SIMATIC SD import checks.")?
        .iter()
        .map(one)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preflight_locations_name_skipped_groups_and_offer_qualified_link_paths() {
        let source = "#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    ValueConverters:
      Map: { ObjectType: HmiValueConverter, Default: 0 }
    Layers:
      Layer_0:
        Items:
          Lamp: { ObjectType: HmiRectangle }
          Parent:
            ObjectType: HmiGroup
            Items:
              Nested:
                ObjectType: HmiGroup
                Items:
                  Button:
                    ObjectType: HmiButton
                    Dynamics:
                      BackColor: { ObjectType: HmiPropertyLinkDynamic, Source: Lamp.BackColor, ValueConverter: Map }
                  Label: { ObjectType: HmiTextItem }
";
        let result = check(&json!([{"kind":"screen","files":{"source":source}}])).unwrap();
        let issues = result[0].as_array().unwrap();
        assert_eq!(issues.len(), 4);
        assert_eq!(issues[0]["severity"], "warning");
        assert_eq!(issues[0]["code"], "value_converter_default_ignored");
        assert_eq!(issues[1]["code"], "nested_group_import_loss");
        assert!(
            issues[1]["message"]
                .as_str()
                .unwrap()
                .contains("Button, Label")
        );
        assert_eq!(
            issues[2]["suggestion"],
            "Main.Layers.Layer_0.Items.Lamp#BackColor"
        );
        assert_eq!(issues[3]["code"], "nested_group_converter");
        assert_eq!(issues[3]["item"], "Button");
    }

    #[test]
    fn preflight_distinguishes_complete_inventories_profiles_and_source_kinds() {
        let source = "#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        Items:
          Panel: { ObjectType: HmiFaceplateContainer, ContainedType: Valve_V_1_0 }
          Label: { ObjectType: HmiTextItem, EventHandlers: { H: { EventName: Down } } }
          Alarm: { ObjectType: HmiAlarmControl, EventHandlers: { H: { EventName: Unverified } } }
";
        let result=check(&json!([
            {"kind":"screen","files":{"source":source}},
            {"kind":"screen","files":{"source":source},"options":{"knownFaceplateTypes":[],"profile":{"tiaVersion":"V21.1","deviceType":"PcRuntime"}}},
            {"kind":"script","files":{"source":"#Version: 2.0\nScriptModules: { S: { ScriptFile: S.hmi.js } }"},"options":{"retainedFiles":[]}},
            {"kind":"tags","files":{"source":"#Version: 2.0\nTagTables: { Table: { SimpleTags: [] } }"}},
            {"kind":"tags","files":{"source":"#Version: 2.0\nStructureTags: { Motor: { DataType: Struct } }"}},
            {"kind":"screen","files":{"source":"Screens: {}"}}
        ])).unwrap();
        assert_eq!(result[0], json!([]));
        assert_eq!(result[1][0]["code"], "missing_faceplate_type");
        assert_eq!(result[1][1]["code"], "unsupported_item_event");
        assert_eq!(result[1][2]["code"], "unverified_item_event");
        assert_eq!(result[1][2]["severity"], "warning");
        assert_eq!(result[2][0]["code"], "missing_script_companion");
        assert_eq!(result[3][0]["code"], "invalid_tag_table_source");
        assert_eq!(result[3][0]["item"], "Table");
        assert_eq!(result[4], json!([]));
        assert_eq!(
            result[5][0]["message"],
            "Expected the SIMATIC SD header #Version: 2.0."
        );
        assert!(file_stem("Com¹").is_some());
        assert!(tia_name("Com¹").is_none());
        assert!(file_stem("Łódź 漢字").is_none());
    }
}
