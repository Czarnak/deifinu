use crate::bundle::{Document, array, integer_value};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub struct Simulation<'a> {
    pub document: &'a Document,
    pub language: &'a str,
    pub tags: &'a BTreeMap<String, Value>,
    pub alternate: bool,
    pub wireframe: bool,
}

pub fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
pub fn display(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        _ => value.to_string(),
    }
}
pub fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Bool(v) => Some(i32::from(*v) as f64),
        Value::String(s) => s
            .trim()
            .parse()
            .ok()
            .or_else(|| integer_value(value).map(|n| n as f64)),
        _ => value.as_f64(),
    }
    .filter(|n| n.is_finite())
}

pub fn typed<'a>(object: &'a Value, key: &str) -> &'a Value {
    if let Some(value) = object.get(key) {
        return value;
    }
    object
        .as_object()
        .into_iter()
        .flatten()
        .find(|(k, _)| k.split(" AS ").next() == Some(key))
        .map(|(_, v)| v)
        .unwrap_or(&Value::Null)
}

/// A newly authored direct binding includes a reference to an otherwise
/// empty converter. Do not treat unresolved names or real mappings as direct.
pub fn identity_converter(reference: &Value, definitions: &Value) -> bool {
    if reference.is_null() {
        return true;
    }
    let Some(name) = reference.as_str().filter(|n| !n.is_empty()) else {
        return false;
    };
    let Some(entry) = definitions.get(name).and_then(Value::as_object) else {
        return false;
    };
    entry.len() == 2
        && entry
            .get("ObjectType")
            .is_some_and(|t| t == "HmiValueConverter")
        && entry.get("ConditionType").is_some_and(|t| t == "Undefined")
}

// Converter ranges compare floored numeric values. Keep whole-number
// bounds exact even for a 64-bit tag stored as a decimal string.
pub(super) fn range_value(value: &Value) -> Option<i128> {
    integer_value(value).or_else(|| number(value).map(|n| n.floor() as i128))
}

pub(super) fn range(n: i128, kind: &Value, from: &Value, to: &Value) -> Option<bool> {
    let kind = kind.as_str().unwrap_or("range");
    if kind.eq_ignore_ascii_case("from") {
        return Some(n >= range_value(from)?);
    }
    if kind.eq_ignore_ascii_case("to") {
        return Some(n <= range_value(to)?);
    }
    if !kind.eq_ignore_ascii_case("range") {
        return None;
    }
    Some((range_value(from)?..=range_value(to)?).contains(&n))
}

fn single_bit(input: &Value, pattern: &Value) -> Option<bool> {
    let pattern = text(pattern).strip_prefix(['b', 'B'])?;
    if pattern.len() > 64 {
        return None;
    }
    let mut matched = None;
    for (bit, expected) in pattern.bytes().rev().enumerate() {
        match expected {
            b'x' | b'X' => {}
            b'0' | b'1' if matched.is_none() => {
                let set = integer_value(input)? & (1i128 << bit) != 0;
                matched = Some(set == (expected == b'1'));
            }
            _ => return None,
        }
    }
    matched
}

impl Simulation<'_> {
    fn tag(&self, name: &str) -> Value {
        match name {
            "@CurrentLanguage" => match self.language {
                "en-US" => json!(1033),
                "pl-PL" => json!(1045),
                "de-DE" => json!(1031),
                "fr-FR" => json!(1036),
                "es-ES" => json!(3082),
                "it-IT" => json!(1040),
                _ => Value::Null,
            },
            _ => self.tags.get(name).cloned().unwrap_or_default(),
        }
    }

    fn dynamic(&self, key: &str, binding: &Value, converters: &Value) -> Option<Value> {
        let input = self.tag(text(&binding["Tag"]));
        match text(&binding["ObjectType"]) {
            "HmiFlashingDynamic" if binding["FlashingCondition"] == "Always" => {
                let key = if self.alternate {
                    "AlternateValue"
                } else {
                    "Value"
                };
                return Some(typed(binding, key).clone());
            }
            "HmiResourceListDynamic" if !input.is_null() => {
                let graphic = key.to_ascii_lowercase().ends_with("graphic");
                let value = self.document.lists.resolve(
                    &binding["ResourceList"],
                    graphic,
                    &input,
                    self.language,
                )?;
                return Some(if graphic {
                    json!(format!("GraphicCollection.{}", text(&value)))
                } else {
                    value
                });
            }
            "HmiTagDynamic"
                if binding["Indirect"] == true
                    || binding["Indirect"] == 1
                    || text(&binding["Indirect"]).eq_ignore_ascii_case("true")
                    || binding["Indirect"] == "1" =>
            {
                return None;
            }
            "HmiTagDynamic" if identity_converter(typed(binding, "ValueConverter"), converters) => {
                return (!input.is_null()).then_some(input);
            }
            "HmiExpressionDynamic" | "HmiTagDynamic" => {}
            _ => return None,
        }
        let table = match &binding["ValueConverter"] {
            Value::String(name) => converters.get(name)?,
            value => value,
        };
        let mut result = typed(table, "Default");
        for row in table["Entries"].as_object()?.values() {
            let matched = match text(&table["ConditionType"]) {
                "SingleBit" => single_bit(&input, &row["ConditionPattern"])?,
                "Range" => range(
                    range_value(&input)?,
                    &row["RangeType"],
                    typed(row, "From"),
                    typed(row, "To"),
                )?,
                "Expression" => self.expression(text(typed(row, "Condition")), 0)?,
                _ => return None,
            };
            if matched {
                let alt = self.alternate
                    && (row["Flashing"] == true
                        || text(&row["Flashing"]).eq_ignore_ascii_case("true"));
                result = typed(row, if alt { "AlternateValue" } else { "Value" });
                break;
            }
        }
        (!result.is_null()).then(|| result.clone())
    }

    // Only the supported Boolean and numeric grammar is evaluated. Never
    // evaluate imported code, or substitute tag values into program text.
    fn expression(&self, s: &str, depth: u8) -> Option<bool> {
        if depth > 20 {
            return None;
        }
        let s = s.trim();
        let mut quoted = false;
        let mut nesting = 0i32;
        let mut and = None;
        for (i, c) in s.char_indices() {
            match c {
                '\'' => quoted = !quoted,
                '(' if !quoted => nesting += 1,
                ')' if !quoted => nesting -= 1,
                ' ' if !quoted && nesting == 0 => {
                    if let Some(right) = s[i..].strip_prefix(" OR ") {
                        return Some(
                            self.expression(&s[..i], depth + 1)?
                                || self.expression(right, depth + 1)?,
                        );
                    }
                    if let Some(right) = s[i..].strip_prefix(" AND ") {
                        and = Some((&s[..i], right))
                    }
                }
                _ => {}
            }
        }
        if nesting != 0 || quoted {
            return None;
        }
        if let Some((l, r)) = and {
            return Some(self.expression(l, depth + 1)? && self.expression(r, depth + 1)?);
        }
        if let Some(inner) = s.strip_prefix('(').and_then(|v| v.strip_suffix(')')) {
            return self.expression(inner, depth + 1);
        }
        if let Some(inner) = s.strip_prefix("NOT ") {
            return Some(!self.expression(inner, depth + 1)?);
        }
        let (name, rest) = s.strip_prefix('\'')?.split_once('\'')?;
        let n = number(&self.tag(name))?;
        let rest = rest.trim();
        if rest.is_empty() {
            return Some(n != 0.);
        }
        for op in ["<=", ">=", "<>", "=", "<", ">"] {
            if let Some(rhs) = rest.strip_prefix(op) {
                let rhs = rhs.trim().parse::<f64>().ok()?;
                return Some(match op {
                    "<=" => n <= rhs,
                    ">=" => n >= rhs,
                    "<>" => n != rhs,
                    "=" => n == rhs,
                    "<" => n < rhs,
                    _ => n > rhs,
                });
            }
        }
        None
    }

    pub fn properties(&self, screen: &Value, node: &Value) -> Value {
        let mut result = node["properties"].clone();
        let converters = &screen["root"]["properties"]["ValueConverters"];
        let mut process_resolved = true;
        for (key, binding) in node["properties"]["Dynamics"]
            .as_object()
            .into_iter()
            .flatten()
        {
            let key = binding["Property"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(key)
                .trim_start_matches('.');
            if let Some(value) = self.dynamic(key, binding, converters) {
                result[key] = value;
            } else if key == "ProcessValue" {
                process_resolved = false;
            }
        }
        self.localize_labels(screen, &mut result);
        if node["objectType"] == "HmiSymbolicIOField" && process_resolved {
            self.symbolic_text(&mut result);
        }
        result
    }

    /// Text can come directly from a compiled localized map or through a
    /// screen companion. Resolve only the display fields, keeping Dynamics
    /// and selection item IDs intact for the interaction layer.
    pub(super) fn localize_labels(&self, screen: &Value, result: &mut Value) {
        let same_language = |locale: &str| {
            locale
                .split('-')
                .next()
                .unwrap_or("")
                .eq_ignore_ascii_case(self.language.split('-').next().unwrap_or(""))
        };
        let resolve = |raw: &Value, font: bool| -> Option<Value> {
            if let Some(locales) = raw.as_object() {
                let value = locales
                    .get(self.language)
                    .or_else(|| {
                        locales
                            .iter()
                            .find(|(k, _)| same_language(k))
                            .map(|(_, v)| v)
                    })
                    .or_else(|| locales.values().next())?;
                return value.is_string().then(|| value.clone());
            }
            let (kind, section, field) = if font {
                ("FontLibrary", "FontDescLibraries", "FontDescription")
            } else {
                ("TextLibrary", "TextLibraries", "Text")
            };
            let (library, entry) = raw.as_str()?.split_once('.')?;
            let source = text(&screen["sourcePath"]);
            let stem = source
                .strip_suffix(".screen.hmi.yml")
                .or_else(|| source.strip_suffix(".screen.hmi.yaml"))?;
            let path = format!("source/{stem}.screen.{kind}.hmi.yml");
            let lib = &self.document.libraries.get(&path)?[section][library];
            let lang = array(&lib["Languages"]);
            let idx = lang
                .iter()
                .position(|v| v == self.language)
                .or_else(|| lang.iter().position(|v| same_language(text(v))))
                .or_else(|| lang.iter().position(|v| v == &lib["DefaultLanguage"]))
                .unwrap_or(0);
            let translated = &lib["Entries"][entry][field];
            let value = if translated.is_string() {
                translated
            } else {
                translated.get(idx)?
            };
            value.is_string().then(|| value.clone())
        };
        let Some(properties) = result.as_object_mut() else {
            return;
        };
        for (key, v) in properties.iter_mut() {
            let key = key
                .split_once(" AS ")
                .map_or(key.as_str(), |(name, _)| name);
            if !matches!(key, "Text" | "AlternateText" | "Unit" | "Font") {
                continue;
            }
            let raw = if key == "Font" {
                v.get("Description").unwrap_or(v)
            } else {
                &*v
            };
            if let Some(localized) = resolve(raw, key == "Font") {
                *v = localized;
            } else if key == "Font" && raw.is_string() && raw != v {
                *v = raw.clone();
            }
        }
        if let Some(choices) = properties
            .get_mut("SelectionItems")
            .and_then(Value::as_object_mut)
        {
            for part in choices.values_mut() {
                if part["ObjectType"] == "HmiSelectionItemPart" {
                    if let Some(label) = resolve(&part["Text"], false) {
                        part["Text"] = label;
                    } else if text(&part["Text"]).starts_with("TextLibrary.") {
                        part["Text"] = Value::Null;
                    }
                }
            }
        }
    }

    pub(super) fn symbolic_text(&self, props: &mut Value) {
        let input = typed(props, "ProcessValue");
        let zero = json!(0);
        let input = if input.is_null() { &zero } else { input };
        if let Some(value) =
            self.document
                .lists
                .resolve(&props["ResourceList"], false, input, self.language)
        {
            props["Text"] = value;
        }
    }

    pub fn faceplate_properties(&self, container: &Value, item: &Value) -> Value {
        let mut result = item["properties"].clone();
        for (key, dynamic) in item["dynamics"].as_object().into_iter().flatten() {
            let name = text(&dynamic["propertyLinkDynamic"]["optionalName"]["name"]);
            let input = &container[".CustomProperties"][format!(".{name}")];
            let value = self.tag(text(&input["Dynamics"][name]["Tag"]));
            let value = if value.is_null() {
                typed(input, "Value")
            } else {
                &value
            };
            if !name.is_empty()
                && let Some(v) =
                    super::plate::convert(value, &dynamic["valueConverter"]["mappingTable"])
            {
                result[key] = v.clone();
            }
        }
        if item["type"] == "HmiSymbolicIOField" {
            self.symbolic_text(&mut result);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbolic_fields_use_the_resolved_process_value_and_keep_unresolved_tags_static() {
        let doc = Document {
            lists: json!({"textLists":{"Step":{"id":8,"mode":"value","entries":[
                {"value":0,"text":{"en-US":"Off"}},{"value":1,"text":{"en-US":"On"}}
            ]}}})
            .into(),
            ..Document::default()
        };
        let tags = BTreeMap::from([("Demo.Active".into(), json!(true))]);
        let sim = Simulation {
            document: &doc,
            tags: &tags,
            language: "en-US",
            wireframe: false,
            alternate: false,
        };
        let mut node = json!({"objectType":"HmiSymbolicIOField","properties":{
            "ResourceList":"@Default.list-8","ProcessValue AS Int":0,"Text":"Static",
            "Dynamics":{"row":{"Property":".ProcessValue","ObjectType":"HmiTagDynamic","Tag":"Demo.Active"}}
        }});
        assert_eq!(sim.properties(&Value::Null, &node)["Text"], "On");
        node["properties"]["Dynamics"]["row"]["Tag"] = json!("Missing");
        assert_eq!(sim.properties(&Value::Null, &node)["Text"], "Static");
        node["properties"]["Dynamics"] = Value::Null;
        assert_eq!(sim.properties(&Value::Null, &node)["Text"], "Off");
    }

    #[test]
    fn single_bit_and_open_ranges_preserve_full_width_tag_values() {
        let max = json!("18446744073709551615");
        assert_eq!(single_bit(&max, &json!("b1")), Some(true));
        assert_eq!(single_bit(&json!(-1), &json!("B1xx")), Some(true));
        assert_eq!(single_bit(&json!(1.5), &json!("b1")), None);
        assert_eq!(single_bit(&json!(1), &json!("b01")), None);
        let value = range_value(&max).unwrap();
        assert_eq!(range(value, &json!("From"), &max, &Value::Null), Some(true));
        assert_eq!(
            range(
                value,
                &json!("To"),
                &Value::Null,
                &json!("18446744073709551614")
            ),
            Some(false)
        );
        assert_eq!(range_value(&json!(-1.1)), Some(-2));
    }
}
