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

#[path = "expression.rs"]
pub(super) mod expression;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Text,
    Integer,
    Real,
    Other,
}

impl Kind {
    pub(super) fn of(data_type: &str) -> Self {
        let lower = data_type.trim().to_ascii_lowercase();
        let kind = lower.strip_prefix("chromdatatype_").unwrap_or(&lower);
        match kind.split('[').next().unwrap_or_default() {
            "string" | "wstring" | "char" | "wchar" => Self::Text,
            "sint" | "usint" | "int" | "uint" | "dint" | "udint" | "lint" | "ulint" | "byte"
            | "word" | "dword" | "lword" => Self::Integer,
            "real" | "lreal" => Self::Real,
            _ => Self::Other,
        }
    }
}

type Sample = (Value, Kind);
type Read<'a> = dyn Fn(&str) -> Option<Sample> + 'a;

pub(super) fn sample(value: &Value, kind: Kind) -> Option<Sample> {
    if value.is_null()
        || value.is_object()
        || value.is_array()
        || value.as_str().is_some_and(|s| s.len() > 1024 * 1024)
        || (kind == Kind::Integer
            && value.is_f64()
            && number(value)?.abs() > 9_007_199_254_740_991.)
    {
        return None;
    }
    Some((value.clone(), kind))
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

fn source(value: &Value) -> Option<&str> {
    value.as_str().or_else(|| value["expression"].as_str())
}

fn flag(value: &Value) -> bool {
    value == true || value == 1 || text(value) == "1" || text(value).eq_ignore_ascii_case("true")
}

// VCI tables use typed, PascalCase fields and a named map of rows.
// Compiled mappings use camelCase and either one row or an ordered array.
struct Table<'a> {
    raw: &'a Value,
    compiled: bool,
}

impl Table<'_> {
    fn field<'a>(&self, row: &'a Value, vci: &str, compiled: &str) -> &'a Value {
        if self.compiled {
            &row[compiled]
        } else {
            typed(row, vci)
        }
    }

    fn rows(&self) -> Option<Vec<&Value>> {
        let rows = if self.compiled {
            &self.raw["mappingEntry"]
        } else {
            &self.raw["Entries"]
        };
        match rows {
            Value::Array(a) if a.len() <= 4096 => Some(a.iter().collect()),
            Value::Object(_) if self.compiled => Some(vec![rows]),
            Value::Object(m) if m.len() <= 4096 => Some(m.values().collect()),
            Value::Null => Some(vec![]),
            _ => None,
        }
    }

    fn matches_range(&self, row: &Value, input: &Sample) -> Option<bool> {
        let (value, kind) = input;
        let mode = self.field(row, "RangeType", "rangeType");
        let from = self.field(row, "From", "from");
        let to = self.field(row, "To", "to");
        if *kind == Kind::Text && value.is_string() {
            // Unified compares strings lexicographically by UTF-16 code units.
            let cmp = |bound: &Value| {
                (bound.is_string() || bound.is_number() || bound.is_boolean()).then(|| {
                    text(value)
                        .encode_utf16()
                        .cmp(display(bound).encode_utf16())
                })
            };
            return Some(
                match mode
                    .as_str()
                    .unwrap_or("range")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "from" => cmp(from)?.is_ge(),
                    "to" => cmp(to)?.is_le(),
                    "range" => cmp(from)?.is_ge() & cmp(to)?.is_le(),
                    _ => return None,
                },
            );
        }
        range(range_value(value)?, mode, from, to)
    }

    fn bit(&self, row: &Value, input: &Value) -> Option<bool> {
        if !self.compiled {
            return single_bit(input, &row["ConditionPattern"]);
        }
        let bit = u64::try_from(integer_value(&row["relevant"])?).ok()?;
        let expected = u64::try_from(integer_value(&row["condition"])?).ok()?;
        if !bit.is_power_of_two() || (expected != 0 && expected != bit) {
            return None;
        }
        Some(integer_value(input)? as u64 & bit == expected)
    }

    fn resolve(
        &self,
        condition: &str,
        input: Option<Sample>,
        read: &Read<'_>,
        alternate: bool,
    ) -> Option<Value> {
        let condition = condition.to_ascii_lowercase();
        if matches!(condition.as_str(), "" | "none" | "undefined") {
            return input.map(|v| v.0);
        }
        if !matches!(condition.as_str(), "range" | "singlebit" | "expression") {
            return None;
        }
        let rows = self.rows()?;
        if condition != "expression"
            && (input.is_none() || (condition == "range" && rows.is_empty()))
        {
            return None;
        }
        let mut budget = 256 * 1024usize;
        let mut samples = 1024 * 1024usize;
        let mut winner = None;
        for row in rows {
            // Check every row before applying a result. Only evaluate the
            // expressions up to the first match; later tags may be absent.
            let matched = match condition.as_str() {
                "singlebit" => self.bit(row, &input.as_ref()?.0)?,
                "range" => self.matches_range(row, input.as_ref()?)?,
                "expression" => {
                    let s = source(self.field(row, "Condition", "condition"))?;
                    budget = budget.checked_sub(s.len())?;
                    let program = expression::compile(s)?;
                    winner.is_none()
                        && expression::truth(&program.evaluate_with_budget(read, &mut samples)?)
                            .unwrap_or(false)
                }
                _ => return None,
            };
            if matched && winner.is_none() {
                let value = self.field(row, "Value", "value");
                let second = self.field(row, "AlternateValue", "alternateValue");
                if !value.is_null() || condition != "expression" {
                    winner = Some(
                        if alternate
                            && !second.is_null()
                            && flag(self.field(row, "Flashing", "flashing"))
                        {
                            second
                        } else {
                            value
                        },
                    );
                }
            }
        }
        let result = winner.filter(|v| !v.is_null()).unwrap_or_else(|| {
            if self.compiled {
                &self.raw["defaultValue"]
            } else {
                typed(self.raw, "Default")
            }
        });
        (!result.is_null()).then(|| result.clone())
    }
}

// A name has a type only when the device inventory resolves a unique
// leaf. Move the strings into one index for the scene, including arrays
// and structure members, instead of scanning the tables per binding.
pub(super) fn tag_types(doc: &Document, screen: &Value) -> BTreeMap<String, String> {
    use crate::bundle::tags::{Inventory, device};
    let scope = device(text(&screen["sourcePath"]), "screens");
    let inventory = Inventory::read(doc, scope.as_deref());
    let mut types = BTreeMap::new();
    if inventory.limited {
        return types;
    }
    for table in inventory.tables {
        let mut pending = table.tags;
        while let Some(tag) = pending.pop() {
            if tag.children.is_empty() && inventory.start.contains_key(&tag.path) {
                types.insert(tag.path, tag.kind);
            } else {
                pending.extend(tag.children);
            }
        }
    }
    types
}

impl Simulation<'_> {
    pub(super) fn language_sample(&self) -> Option<Sample> {
        Some((json!(super::language_id(self.language)), Kind::Integer))
    }

    fn tag(&self, name: &str, types: &BTreeMap<String, String>) -> Option<Sample> {
        if name == "@CurrentLanguage" {
            return self.language_sample();
        }
        let value = self.tags.get(name)?;
        let kind = types.get(name).map_or(Kind::Other, |s| Kind::of(s));
        sample(value, kind)
    }

    pub(super) fn resource(&self, key: &str, list: &Value, input: &Value) -> Option<Value> {
        let graphic = key.to_ascii_lowercase().ends_with("graphic");
        let value = self
            .document
            .lists
            .resolve(list, graphic, input, self.language)?;
        Some(if graphic {
            json!(format!("GraphicCollection.{}", text(&value)))
        } else {
            value
        })
    }

    pub(super) fn converted(
        &self,
        converter: &Value,
        compiled: bool,
        input: Option<Sample>,
        read: &Read<'_>,
    ) -> Option<Value> {
        if converter.is_null() {
            return input.map(|v| v.0);
        }
        converter.as_object()?;
        let expr = if compiled {
            &converter["expression"]
        } else {
            typed(converter, "Expression")
        };
        if !expr.is_null() {
            return expression::compile(source(expr)?)?.evaluate(read);
        }
        let raw = if compiled {
            &converter["mappingTable"]
        } else {
            converter
        };
        let table = Table { raw, compiled };
        let condition = table.field(raw, "ConditionType", "conditionType");
        table.resolve(text(condition), input, read, self.alternate)
    }

    // ExpressionDynamic captures need not repeat ConditionType in their
    // table. Tag and property-link converters, in contrast, must declare it.
    pub(super) fn expression_table(
        &self,
        raw: &Value,
        compiled: bool,
        read: &Read<'_>,
    ) -> Option<Value> {
        raw.as_object()?;
        Table { raw, compiled }.resolve("expression", None, read, self.alternate)
    }

    fn dynamic(
        &self,
        key: &str,
        binding: &Value,
        converters: &Value,
        types: &BTreeMap<String, String>,
    ) -> Option<Value> {
        let reference = typed(binding, "ValueConverter");
        let read = |name: &str| self.tag(name, types);
        let tag = || read(text(&binding["Tag"]));
        match text(&binding["ObjectType"]) {
            "HmiFlashingDynamic"
                if binding["FlashingCondition"].is_null()
                    || text(&binding["FlashingCondition"]).eq_ignore_ascii_case("always") =>
            {
                let key = if self.alternate {
                    "AlternateValue"
                } else {
                    "Value"
                };
                let value = typed(binding, key);
                return (!value.is_null()).then(|| value.clone());
            }
            "HmiResourceListDynamic" => {
                return self.resource(key, &binding["ResourceList"], &tag()?.0);
            }
            "HmiTagDynamic" if flag(typed(binding, "Indirect")) => return None,
            "HmiTagDynamic" if identity_converter(reference, converters) => return Some(tag()?.0),
            "HmiExpressionDynamic" if reference.is_null() => {
                return expression::compile(source(typed(binding, "Expression"))?)?.evaluate(&read);
            }
            "HmiExpressionDynamic" | "HmiTagDynamic" => {}
            _ => return None,
        }
        let converter = match reference {
            Value::String(name) => converters.get(name).filter(|v| v.is_object())?,
            value => value,
        };
        if binding["ObjectType"] == "HmiExpressionDynamic"
            && typed(converter, "Expression").is_null()
        {
            return self.expression_table(converter, false, &read);
        }
        self.converted(converter, false, tag(), &read)
    }

    pub fn properties(&self, screen: &Value, node: &Value) -> Value {
        let types = if node["properties"]["Dynamics"].is_object() {
            tag_types(self.document, screen)
        } else {
            BTreeMap::new()
        };
        self.properties_with_types(screen, node, &types)
    }

    pub fn properties_with_types(
        &self,
        screen: &Value,
        node: &Value,
        types: &BTreeMap<String, String>,
    ) -> Value {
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
            if let Some(value) = self.dynamic(key, binding, converters, types) {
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
            // Compiled captions and font descriptions may wrap either a
            // string or a language map in a "text" object.
            if let Some(value) = raw.get("text").filter(|v| v.is_string()) {
                return Some(value.clone());
            }
            let raw = raw.get("text").unwrap_or(raw);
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
            let source = source.strip_prefix("source/").unwrap_or(source);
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
        // Resolving a translated Description flattens Font to its string.
        // Retain a separate override so a direct binding or script can
        // explicitly turn italic on or off for every translated family.
        if !properties.contains_key("Font.Italic")
            && let Some(italic) = properties
                .get("Font")
                .and_then(|f| f.get("Italic"))
                .cloned()
        {
            properties.insert("Font.Italic".into(), italic);
        }
        for (key, v) in properties.iter_mut() {
            let key = key
                .split_once(" AS ")
                .map_or(key.as_str(), |(name, _)| name);
            if !matches!(key, "Text" | "AlternateText" | "Unit" | "UnitText" | "Font") {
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
        let mut scope = super::PlateValues::default();
        for dynamic in item["dynamics"]
            .as_object()
            .into_iter()
            .flat_map(|d| d.values())
        {
            let name = text(&dynamic["propertyLinkDynamic"]["optionalName"]["name"]);
            if !name.is_empty() {
                let input = &container[".CustomProperties"][format!(".{name}")];
                let value = self
                    .tag(text(&input["Dynamics"][name]["Tag"]), &BTreeMap::new())
                    .map_or_else(|| typed(input, "Value").clone(), |sample| sample.0);
                scope.properties.insert(name.to_owned(), value);
            }
        }
        self.plate_properties(&Value::Null, item, &scope)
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
    #[test]
    fn vci_expressions_keep_wide_tag_values_and_text_spelling_distinct() {
        let mut doc = Document::default();
        doc.libraries.insert("source/Device/HMI tags/Test.hmi.yml".into(),
            json!({"TagTables":{"Signals":{"SimpleTags":{"Flags":{"DataType":"LWord"},"Caption":{"DataType":"WString"}}}}}));
        let tags = BTreeMap::from([
            ("Flags".to_owned(), json!("9223372036854775808")),
            ("Caption".to_owned(), json!("01")),
        ]);
        let sim = Simulation {
            document: &doc,
            tags: &tags,
            language: "en-US",
            alternate: false,
            wireframe: false,
        };
        let screen = json!({"root":{"properties":{"ValueConverters":{
            "Stub":{"ObjectType":"HmiValueConverter","ConditionType":"Undefined"},
            "Calculated":{"Expression":"'Flags' == 2 ^ 63"},
            "Convert":{"Entries":{
                "First":{"Condition AS String":"'Caption' == 1","Value":"number"},
                "Second":{"Condition AS String":"'Flags' != 9223372036854775809","Value":"exact"},
                "Third":{"Condition":"TRUE","Value":"late"}
            }},
            "Broken":{"ConditionType":"Expression","Entries":[
                {"Condition":"TRUE","Value":"mistake"},
                {"Condition":"unknown('Flags')","Value":"never"}
            ]}
        }}}});
        let node = json!({"properties":{"Invalid":"unchanged","Dynamics":{
            "Value":{"ObjectType":"HmiTagDynamic","Tag":"Caption","ValueConverter":"Stub"},
            "Scaled":{"ObjectType":"HmiTagDynamic","ValueConverter":"Calculated"},
            "Text":{"ObjectType":"HmiExpressionDynamic","ValueConverter":"Convert"},
            "Direct":{"ObjectType":"HmiExpressionDynamic","Expression AS String":"'Flags'"},
            "Invalid":{"ObjectType":"HmiExpressionDynamic","ValueConverter":"Broken"},
            "Language":{"ObjectType":"HmiExpressionDynamic","Expression":"'@CurrentLanguage' == 1033"},
            "Missing":{"ObjectType":"HmiExpressionDynamic","Expression":"1 OR 'Missing'"},
            "Unsafe":{"ObjectType":"HmiTagDynamic","Tag":"Flags","Indirect":true,"ValueConverter":"Stub"}
        }}});
        let p = sim.properties(&screen, &node);
        assert_eq!(p["Value"], "01");
        assert_eq!(p["Scaled"], true);
        assert_eq!(p["Text"], "exact");
        assert_eq!(p["Direct"], "9223372036854775808");
        assert_eq!(p["Invalid"], "unchanged");
        assert_eq!(p["Language"], true);
        assert!(p.get("Missing").is_none());
        assert!(p.get("Unsafe").is_none());
    }

    #[test]
    fn typed_ranges_share_order_defaults_and_validation_across_dialects() {
        let doc = Document::default();
        let sim = Simulation {
            document: &doc,
            tags: &doc.start,
            language: "en-US",
            alternate: true,
            wireframe: false,
        };
        let vci = json!({"ConditionType":"Range","Default":"default","Entries":[
            {"RangeType":"To","To AS WString":"2","Value":"first"},
            {"From":"4.9","To":"4.9","Value":"second","Flashing":"TRUE","Rate":"Fast","AlternateValue":"active"}
        ]});
        let compiled = json!({"mappingTable":{"conditionType":"Range","defaultValue":"default","mappingEntry":[
            {"rangeType":"To","to":"2","value":"first"},
            {"from":"4.9","to":"4.9","value":"second","flashing":true,"rate":"Fast","alternateValue":"active"}
        ]}});
        for (table, dialect) in [(&vci, false), (&compiled, true)] {
            let resolve =
                |value, kind| sim.converted(table, dialect, Some((value, kind)), &|_| None);
            assert_eq!(resolve(json!("10"), Kind::Text), Some(json!("first")));
            assert_eq!(resolve(json!("10"), Kind::Integer), Some(json!("default")));
            assert_eq!(resolve(json!(4.1), Kind::Real), Some(json!("active")));
        }
        let one = Some((json!(1), Kind::Integer));
        for malformed in [
            json!({"Entries":[]}),
            json!({"Entries":[{"From":0,"To":1,"Value":"match"},{"To":2}]}),
        ] {
            let mut table = malformed;
            table["ConditionType"] = json!("Range");
            table["Default"] = json!("ignore");
            assert!(
                sim.converted(&table, false, one.clone(), &|_| None)
                    .is_none()
            );
        }
    }
}
