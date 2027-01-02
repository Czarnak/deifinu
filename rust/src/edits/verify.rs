//! Semantic comparison of a requested screen package and a fresh TIA export.
//! Keep identity paths, but resolve generated converter, translation and script
//! identifiers before comparing. Unresolved data always fails verification.
mod compare;
mod script;
#[cfg(test)]
mod tests;

use super::check::read;
use crate::projection::{Geometry, Transform};
use anyhow::{Context, Result};
pub(super) use script::js_string;
use script::{Handler, Module};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::rc::Rc;

type Fields = BTreeMap<String, Field>;
type Owners = BTreeMap<String, Owner>;
const MODULES: [(&str, &str); 2] = [
    ("VirtualEventModule", "eventModule"),
    ("VirtualTriggerModule", "triggerModule"),
];

struct Localized {
    kind: &'static str,
    fallback: Option<String>,
    values: BTreeMap<String, String>,
}

enum Field {
    Scalar(Value),
    Map(Fields),
    Array(Vec<Field>),
    Localized(Localized),
    Script(Rc<Handler>),
}

impl Field {
    fn printable(&self) -> Value {
        match self {
            Self::Scalar(v) => v.clone(),
            Self::Map(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(k, v)| (k.clone(), v.printable()))
                    .collect(),
            ),
            Self::Array(list) => list.iter().map(Self::printable).collect(),
            Self::Script(handler) => json!(handler.binding()),
            Self::Localized(value) => {
                let mut out = json!({"values":value.values});
                if let Some(language) = &value.fallback {
                    out["defaultLanguage"] = json!(language);
                }
                out
            }
        }
    }

    fn scalar(&self) -> Option<&Value> {
        if let Self::Scalar(v) = self {
            Some(v)
        } else {
            None
        }
    }
}

struct Owner {
    name: String,
    kind: &'static str,
    object_type: String,
    properties: Fields,
    bindings: Fields,
    events: Fields,
    bounds: Option<Geometry>,
    children: Vec<String>,
}

fn layer_index(name: &str) -> Option<u64> {
    let s = name.strip_prefix("Layer_")?;
    s.bytes()
        .all(|c| c.is_ascii_digit())
        .then(|| s.parse().ok())
        .flatten()
}

struct Screen {
    name: String,
    owners: Owners,
    context: BTreeMap<&'static str, script::Shape>,
}

struct Library {
    languages: Vec<String>,
    fallback: Option<String>,
    entries: Value,
}

fn entries(data: &Value) -> impl Iterator<Item = (&String, &Value)> {
    data.as_object().into_iter().flatten()
}

fn strings(data: &Value) -> Option<Vec<String>> {
    data.as_array()?
        .iter()
        .map(|s| Some(s.as_str()?.to_owned()))
        .collect()
}

fn scalar(field: &str, value: &str, datatype: Option<&str>) -> Value {
    if (field.ends_with("Color") || (field == "Value" && datatype == Some("Color")))
        && let Some(n) = crate::values::argb(&json!(value))
    {
        let input = value.trim();
        return if n >> 24 == 0xff && !(input.starts_with('#') && input.len() == 9) {
            json!(format!("#{:06x}", n & 0xffffff))
        } else {
            json!(format!("#{:08x}", n.rotate_left(8)))
        };
    }
    if matches!(
        field,
        "Left"
            | "Top"
            | "Width"
            | "Height"
            | "Radius"
            | "RadiusX"
            | "RadiusY"
            | "CenterX"
            | "CenterY"
            | "StartAngle"
            | "EndAngle"
            | "RotationAngle"
            | "RotationCenterX"
            | "RotationCenterY"
            | "BorderWidth"
            | "LineWidth"
            | "Opacity"
            | "Layer"
            | "ZOrder"
            | "Minimum"
            | "Maximum"
            | "MinimumValue"
            | "MaximumValue"
            | "CheckRangeHigh"
            | "CheckRangeLow"
    ) && let Ok(n) = value.trim().parse::<f64>()
        && n.is_finite()
    {
        return if n.fract() == 0. && n.abs() < 9_007_199_254_740_992. {
            json!(n as i64)
        } else {
            json!(n)
        };
    }
    if matches!(
        field,
        "Visible"
            | "Enabled"
            | "Indirect"
            | "ShowFocusVisual"
            | "UseDesign"
            | "IsActive"
            | "Enable"
            | "IsSelected"
            | "IsAlternateState"
            | "ShowDate"
            | "ShowSeconds"
            | "ShowValue"
    ) && (value.eq_ignore_ascii_case("true") || value.eq_ignore_ascii_case("false"))
    {
        return json!(value.eq_ignore_ascii_case("true"));
    }
    json!(value)
}

struct Builder<'a, 'b> {
    side: &'static str,
    stem: &'a str,
    diagnostics: &'b mut Vec<Value>,
    owners: Owners,
    modules: BTreeMap<&'static str, Module<'a>>,
    libraries: BTreeMap<&'static str, Library>,
    converters: &'a Value,
    // Converter references can form a graph. Bound their expansion even if
    // the original YAML was small and all references are acyclic.
    remaining: usize,
}

impl<'a> Builder<'a, '_> {
    fn invalid(&mut self, path: &str, message: impl Into<String>) {
        invalid(self.diagnostics, self.side, path, message);
    }

    fn load(&mut self, files: &'a Value, screen: &Value) {
        for (prefix, kind, root, key) in [
            ("TextLibrary", "Text", "TextLibraries", "textLibrary"),
            (
                "FontLibrary",
                "FontDescription",
                "FontDescLibraries",
                "fontLibrary",
            ),
        ] {
            let Some(source) = files[key].as_str() else {
                continue;
            };
            let mut raw = read(source).unwrap_or_else(|e| {
                self.invalid(prefix, e.to_string());
                Value::Null
            });
            let value = &raw[root][prefix];
            let Some(languages) = strings(&value["Languages"]).filter(|languages| {
                !languages.is_empty()
                    && languages.iter().all(|s| !s.is_empty())
                    && languages.iter().collect::<HashSet<_>>().len() == languages.len()
                    && value["Entries"].is_object()
            }) else {
                self.invalid(
                    prefix,
                    format!(
                        "Cannot resolve {kind} values without a valid language and entry list."
                    ),
                );
                continue;
            };
            let fallback = value["DefaultLanguage"].as_str().map(str::to_owned);
            self.libraries.insert(
                prefix,
                Library {
                    languages,
                    fallback,
                    entries: raw[root][prefix]["Entries"].take(),
                },
            );
        }
        for (name, key) in MODULES {
            let declared = screen["ScriptModules"].get(name);
            if let Some(raw) = declared
                && raw["ScriptFile"] != self.filename(name)
            {
                self.invalid(
                    name,
                    format!(
                        "The {name} declaration does not reference its screen companion filename."
                    ),
                );
            }
            if let Some(source) = files[key].as_str() {
                match Module::parse(name, source) {
                    Ok(module) => {
                        self.modules.insert(name, module);
                    }
                    Err(_) => self.invalid(
                        name,
                        format!("The {name} companion cannot be parsed as JavaScript."),
                    ),
                }
            } else if declared.is_some() {
                self.invalid(name, format!("The {name} companion is missing."));
            }
        }
    }

    fn filename(&self, name: &str) -> String {
        format!("{}.screen.{name}.hmi.js", self.stem)
    }

    fn localized(&self, prefix: &str, id: &str) -> Option<Field> {
        let library = self.libraries.get(prefix)?;
        let (kind, key) = if prefix == "TextLibrary" {
            ("text", "Text")
        } else {
            ("font", "FontDescription")
        };
        let values = strings(&library.entries[id][key])?;
        if values.len() != library.languages.len() {
            return None;
        }
        Some(Field::Localized(Localized {
            kind,
            fallback: library.fallback.clone(),
            values: library.languages.iter().cloned().zip(values).collect(),
        }))
    }

    fn script(&mut self, raw: &Value, path: &str) -> Field {
        let Some(reference) = raw
            .as_str()
            .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("null") && *s != "~")
        else {
            self.invalid(path, "Expected a script function reference.");
            return Field::Scalar(Value::Null);
        };
        if let Some((module, name)) = reference.split_once('.')
            && MODULES.iter().any(|&(m, _)| m == module)
            && !name.is_empty()
            && !name.contains(['\n', '\r'])
        {
            if let Some(handler) = self
                .modules
                .get_mut(module)
                .and_then(|module| module.bind(name, path))
            {
                return Field::Script(handler);
            }
            self.invalid(
                path,
                format!("Cannot uniquely resolve the declared script function {reference}."),
            );
        } else if MODULES.iter().any(|&(m, _)| {
            reference.trim().strip_prefix(m).is_some_and(|s| {
                s.chars()
                    .next()
                    .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
            })
        }) {
            self.invalid(
                path,
                "The virtual module reference must name an exported function.",
            );
        }
        Field::Scalar(raw.clone())
    }

    fn normalize(&mut self, raw: &Value, field: &str, path: &str) -> Field {
        self.nested(raw, field, path, &mut Vec::new(), None, 0)
    }

    fn nested(
        &mut self,
        raw: &Value,
        field: &str,
        path: &str,
        parents: &mut Vec<String>,
        datatype: Option<&str>,
        depth: usize,
    ) -> Field {
        if self.remaining == 0 {
            return Field::Scalar(Value::Null);
        }
        self.remaining = self
            .remaining
            .saturating_sub(1 + raw.as_str().map_or(0, str::len));
        if self.remaining == 0 || depth >= 120 {
            self.invalid(
                path,
                "The expanded property is too large or deeply nested to compare.",
            );
            return Field::Scalar(Value::Null);
        }
        if field == "Script" {
            return self.script(raw, path);
        }
        if let Some(map) = raw.as_object() {
            let datatype = raw["DataType"].as_str();
            let mut children = Fields::new();
            for (key, value) in map {
                if self.remaining == 0 {
                    break;
                }
                children.insert(
                    key.clone(),
                    self.nested(
                        value,
                        key,
                        &format!("{path}.{key}"),
                        parents,
                        datatype,
                        depth + 1,
                    ),
                );
            }
            return Field::Map(children);
        }
        if let Some(array) = raw.as_array() {
            let mut list = Vec::new();
            for (i, item) in array.iter().enumerate() {
                if self.remaining == 0 {
                    break;
                }
                list.push(self.nested(
                    item,
                    field,
                    &format!("{path}[{i}]"),
                    parents,
                    datatype,
                    depth + 1,
                ));
            }
            return Field::Array(list);
        }
        let Some(value) = raw.as_str() else {
            return Field::Scalar(raw.clone());
        };
        if !matches!(
            field,
            "Name"
                | "Tag"
                | "Source"
                | "Property"
                | "Screen"
                | "ContainedType"
                | "Graphic"
                | "AlternateGraphic"
                | "ResourceList"
                | "ScriptFile"
        ) && let Some((prefix, id)) = value.split_once('.')
            && matches!(prefix, "TextLibrary" | "FontLibrary")
            && !id.is_empty()
            && !id.contains(['\n', '\r'])
        {
            if let Some(localized) = self.localized(prefix, id) {
                return localized;
            }
            self.invalid(
                path,
                format!("Cannot resolve {prefix}.{id} to a value for every declared language."),
            );
            return Field::Scalar(raw.clone());
        }
        if field == "ValueConverter" {
            let converter = &self.converters[value];
            if !converter.is_object()
                || parents.iter().any(|name| name == value)
                || parents.len() >= 100
            {
                self.invalid(path, format!("Cannot resolve the value converter {value}."));
                return Field::Scalar(raw.clone());
            }
            parents.push(value.to_owned());
            let result = self.nested(converter, field, path, parents, None, depth + 1);
            parents.pop();
            return result;
        }
        Field::Scalar(scalar(field, value, datatype))
    }

    fn definitions(&mut self, data: &Value, field: &str, path: &str) -> Fields {
        let mut grouped: BTreeMap<String, Vec<Field>> = BTreeMap::new();
        let mut scripted = HashSet::new();
        for (key, raw) in entries(data) {
            let label = raw[field].as_str().unwrap_or(key);
            let path = format!("{path}.{label}");
            let values = grouped.entry(label.to_owned()).or_default();
            if raw.get("Script").is_some() {
                scripted.insert(label);
            }
            if !values.is_empty() && scripted.contains(label) {
                self.invalid(
                    &path,
                    "The same binding has multiple definitions involving a script.",
                );
            }
            values.push(self.normalize(raw, key, &path));
        }
        grouped
            .into_iter()
            .map(|(key, mut list)| {
                list.sort_by_cached_key(|field| field.printable().to_string());
                (key, Field::Array(list))
            })
            .collect()
    }

    fn traverse(&mut self, name: &str, data: &Value, kind: &'static str, path: &str) {
        let object_type = data["ObjectType"].as_str().unwrap_or_default();
        match object_type {
            "" => self.invalid(path, "The object has no ObjectType."),
            "HmiGridContainer" => self.invalid(
                path,
                "TIA exports responsive grid geometry but omits the grid layout.",
            ),
            _ => {}
        }
        let mut properties = Fields::new();
        for (field, raw) in entries(data) {
            if !matches!(
                field.as_str(),
                "ObjectType"
                    | "Layers"
                    | "Items"
                    | "Dynamics"
                    | "EventHandlers"
                    | "ValueConverters"
                    | "ScriptModules"
            ) {
                properties.insert(
                    field.clone(),
                    self.normalize(raw, field, &format!("{path}.{field}")),
                );
            }
        }
        if object_type == "HmiGroup"
            && properties
                .get("RotationAngle")
                .and_then(Field::scalar)
                .is_none_or(|v| v == 0 || v.is_null())
        {
            properties.remove("RotationAngle");
            if properties
                .get("RotationCenterPlacement")
                .and_then(Field::scalar)
                .is_some_and(|v| v == "AbsoluteFromCenter")
            {
                properties.remove("RotationCenterPlacement");
            }
        }
        if kind == "layer"
            && let Some(index) = layer_index(name)
        {
            if properties
                .get("Layer")
                .and_then(Field::scalar)
                .is_some_and(|v| v == index)
            {
                properties.remove("Layer");
            }
            if properties
                .get("Visible")
                .and_then(Field::scalar)
                .is_some_and(|v| v == true)
            {
                properties.remove("Visible");
            }
        }
        if kind == "screen" {
            let mut declarations = Fields::new();
            for (key, raw) in entries(&data["ScriptModules"]) {
                let mut value = self.normalize(raw, key, &format!("{path}.ScriptModules.{key}"));
                if let Field::Map(ref mut map) = value
                    && MODULES.iter().any(|&(m, _)| m == key)
                {
                    if key == "VirtualTriggerModule"
                        && self.modules.get(key.as_str()).is_some_and(Module::empty)
                        && map.len() == 2
                        && raw["ObjectType"] == "HmiScriptModule"
                        && raw["ScriptFile"] == self.filename(key)
                    {
                        continue;
                    }
                    map.remove("ScriptFile");
                }
                declarations.insert(key.clone(), value);
            }
            if !declarations.is_empty() {
                properties.insert("ScriptModules".to_owned(), Field::Map(declarations));
            }
        }
        if ["Dynamics", "EventHandlers"]
            .iter()
            .any(|&key| data.get(key).is_some_and(|v| !v.is_object()))
        {
            self.invalid(path, "The object has malformed dynamics or event handlers.");
        }
        if self.owners.contains_key(path) {
            self.invalid(path, "More than one object has the same path.");
            return;
        }
        let bounds = if kind == "object" {
            let (transform, geometry) = Transform::IDENTITY.place(data, object_type);
            geometry.and_then(|shape| shape.on_screen(transform))
        } else {
            None
        };
        let bindings = self.definitions(&data["Dynamics"], "Property", &format!("{path}.Dynamics"));
        let events = self.definitions(
            &data["EventHandlers"],
            "EventName",
            &format!("{path}.EventHandlers"),
        );
        let owner = Owner {
            name: name.to_owned(),
            kind,
            object_type: object_type.to_owned(),
            properties,
            bindings,
            events,
            bounds,
            children: vec![],
        };
        self.owners.insert(path.to_owned(), owner);
        let collection = if kind == "screen" { "Layers" } else { "Items" };
        if data.get(collection).is_some_and(|v| !v.is_object()) {
            self.invalid(path, format!("The {collection} section is malformed."));
        }
        let mut children = Vec::new();
        for (key, child) in entries(&data[collection]) {
            let child_path = format!("{path}.{collection}.{key}");
            if !child.is_object() {
                self.invalid(&child_path, "Expected a named object mapping.");
                continue;
            }
            self.traverse(
                key,
                child,
                if kind == "screen" { "layer" } else { "object" },
                &child_path,
            );
            if collection == "Items" {
                children.push(child_path);
            }
        }
        self.owners.get_mut(path).unwrap().children = children;
    }
}

fn invalid(differences: &mut Vec<Value>, side: &str, path: &str, message: impl Into<String>) {
    differences.push(json!({"code":format!("{side}_verification_unavailable"),"path":path,"message":message.into()}));
}

fn canonical(files: &Value, side: &'static str, diagnostics: &mut Vec<Value>) -> Option<Screen> {
    let doc = match read(files["source"].as_str().unwrap_or_default()) {
        Ok(data) => data,
        Err(error) => {
            invalid(diagnostics, side, "Screens", error.to_string());
            return None;
        }
    };
    let Some((name, screen)) = entries(&doc["Screens"]).next().filter(|(_, s)| {
        s["ObjectType"] == "HmiScreen" && doc["Screens"].as_object().is_some_and(|m| m.len() == 1)
    }) else {
        invalid(
            diagnostics,
            side,
            "Screens",
            "Expected one named HmiScreen mapping.",
        );
        return None;
    };
    let mut builder = Builder {
        side,
        stem: files["sourceStem"].as_str().unwrap_or(name),
        diagnostics,
        owners: Owners::new(),
        modules: BTreeMap::new(),
        libraries: BTreeMap::new(),
        converters: &screen["ValueConverters"],
        remaining: 64 * 1024 * 1024,
    };
    builder.load(files, screen);
    builder.traverse(name, screen, "screen", "Screen");
    let mut context = BTreeMap::new();
    for (name, module) in &builder.modules {
        match module.finish() {
            Ok(Some(shape)) => {
                context.insert(*name, shape);
            }
            Ok(None) => {}
            Err(_) => invalid(
                builder.diagnostics,
                side,
                name,
                "The module is too deeply nested to compare.",
            ),
        }
    }
    Some(Screen {
        name: name.to_owned(),
        owners: builder.owners,
        context,
    })
}

pub(super) fn verify(input: &Value) -> Result<Value> {
    let expected = input
        .get("expected")
        .context("Missing expected screen package.")?;
    let mut differences = Vec::new();
    let before = canonical(expected, "expected", &mut differences);
    if input["expectedOnly"] != true {
        if input["actual"].is_null() {
            differences.push(json!({"code":"screen_missing","path":"Screen","message":"The expected screen is absent from the fresh export."}));
        } else {
            let after = canonical(&input["actual"], "actual", &mut differences);
            if let (Some(left), Some(right)) = (&before, &after) {
                compare::screens(left, right, &mut differences);
            }
        }
    }
    let mut result = json!({"equal":differences.is_empty()});
    result["differences"] = Value::Array(differences);
    if let Some(screen) = before {
        result["screen"] = json!(screen.name);
    }
    Ok(result)
}
