//! Device-scoped simulation tag tables. Only leaf paths can supply simulator
//! inputs. Structural parents are navigation groups, never write capabilities.
use super::{Document, integer_value, portable_integer, scenario_value, starting_value};
use jiff::civil::{Date, Time};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

pub type Values = BTreeMap<String, Value>;

pub struct Table {
    pub name: String,
    pub source: String,
    pub tags: Vec<Tag>,
}
pub struct Tag {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub children: Vec<Self>,
    pub writable: bool,
}
#[derive(Default)]
pub struct Inventory {
    pub tables: Vec<Table>,
    pub start: Values,
    pub ambiguous: BTreeSet<String>,
    /// Explicit initial values, distinct from simulator defaults.
    pub configured: BTreeSet<String>,
    /// Incomplete or inconsistent declarations must not grant script access.
    pub unsupported: BTreeSet<String>,
    pub limited: bool,
    budget: usize,
}

pub fn device(path: &str, marker: &str) -> Option<String> {
    let path = path.replace('\\', "/").to_lowercase();
    let relative = path.strip_prefix("source/").unwrap_or(&path);
    let mut parts = vec![];
    for part in relative.rsplit_once('/')?.0.split('/') {
        if part.eq_ignore_ascii_case(marker) {
            return Some(if parts.is_empty() {
                ".".into()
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

fn member_path(parent: &str, kind: &str, member: &str) -> String {
    let name = member.strip_prefix('.').unwrap_or(member);
    if kind.to_ascii_lowercase().ends_with("array") {
        let index = name
            .strip_prefix('[')
            .and_then(|v| v.strip_suffix(']'))
            .unwrap_or(name);
        if index.split(',').all(|n| {
            let digits = n.strip_prefix('-').unwrap_or(n);
            !digits.is_empty() && digits.bytes().all(|v| v.is_ascii_digit())
        }) {
            return format!("{parent}[{index}]");
        }
    }
    format!("{parent}.{name}")
}

fn unset(v: &Value) -> bool {
    v.is_null()
        || v == false
        || v == 0
        || v == "0"
        || v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("false"))
}

fn allowed(row: &Value) -> bool {
    ["Authorization", "authorization"]
        .iter()
        .all(|k| row[*k].is_null() || row[*k] == "None")
        && ["ReadOnly", "readOnly"].iter().all(|k| unset(&row[*k]))
}

// Browsing a captured tag table is more permissive than granting a script
// access. Require explicit, compatible scalar or container declarations.
fn declared(row: &Value, has_children: bool) -> bool {
    let kind = row["DataType"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let base = kind.strip_prefix("chromdatatype_").unwrap_or(&kind);
    let shape = if base.ends_with("array") {
        if !has_children {
            return false;
        }
        "HmiArrayTag"
    } else {
        if ["IsArray", "isArray"].iter().any(|key| !unset(&row[*key])) {
            return false;
        }
        if matches!(base, "struct" | "structref" | "structure" | "refstruct")
            || (row["DataType"].is_null()
                && (row["ObjectType"] == "HmiStructureTag"
                    || row["StructureType"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty())))
        {
            if !has_children {
                return false;
            }
            "HmiStructureTag"
        } else {
            if has_children || base.is_empty() {
                return false;
            }
            "HmiSimpleTag"
        }
    };
    row["ObjectType"].is_null() || row["ObjectType"] == shape
}

impl Inventory {
    pub fn read(doc: &Document, scope: Option<&str>) -> Self {
        let mut inventory = Self {
            budget: 16 * 1024 * 1024,
            ..Self::default()
        };
        let mut seen = BTreeSet::new();
        let scoped = doc.libraries.iter().any(|(path, yaml)| {
            yaml["TagTables"].is_object() && device(path, "hmi tags").is_some()
        });
        for (path, yaml) in &doc.libraries {
            if scoped && scope.is_some() && device(path, "hmi tags").as_deref() != scope {
                continue;
            }
            for (name, table) in yaml["TagTables"].as_object().into_iter().flatten() {
                if !inventory.reserve(path.len() + name.len() + 96) {
                    break;
                }
                let mut tags = vec![];
                for group in ["SimpleTags", "StructureTags", "ArrayTags"] {
                    for (key, value) in table[group].as_object().into_iter().flatten() {
                        if let Some(tag) =
                            inventory.read_tag(key, key, value, allowed(table), 0, &mut seen)
                        {
                            let shape = match group {
                                "StructureTags" => "HmiStructureTag",
                                "ArrayTags" => "HmiArrayTag",
                                _ => "HmiSimpleTag",
                            };
                            if !value["ObjectType"].is_null() && value["ObjectType"] != shape
                                || (group == "SimpleTags") != tag.children.is_empty()
                                || (group == "ArrayTags")
                                    != tag.kind.to_ascii_lowercase().ends_with("array")
                            {
                                inventory.unsupported.insert(key.clone());
                            }
                            tags.push(tag);
                        }
                    }
                }
                if !tags.is_empty() {
                    inventory.tables.push(Table {
                        name: name.clone(),
                        source: path.clone(),
                        tags,
                    });
                }
            }
        }
        for key in &inventory.ambiguous {
            inventory.start.remove(key);
        }
        if inventory.limited {
            // An omitted row could be a duplicate. Never enable a partial index.
            inventory.start.clear();
        }
        inventory
    }

    fn reserve(&mut self, n: usize) -> bool {
        if let Some(rest) = self.budget.checked_sub(n) {
            self.budget = rest;
            true
        } else {
            self.limited = true;
            false
        }
    }
    fn read_tag(
        &mut self,
        name: &str,
        path: &str,
        row: &Value,
        editable: bool,
        depth: usize,
        seen: &mut BTreeSet<String>,
    ) -> Option<Tag> {
        let Some(fields) = row.as_object() else {
            if self.reserve(path.len() + 96) {
                self.unsupported.insert(path.to_owned());
            }
            return None;
        };
        let kind = row["DataType"]
            .as_str()
            .or_else(|| row["StructureType"].as_str())
            .unwrap_or("Unknown");
        if depth > 40
            || path.len() > 4096
            || kind.len() > 4096
            || !self.reserve(path.len() * 2 + name.len() + kind.len() + 160)
        {
            self.limited = true;
            return None;
        }
        if !row["InitialValue"].is_null() || !row["StartValue"].is_null() {
            self.configured.insert(path.to_owned());
        }
        let mut invalid = !row["Members"].is_null() && !row["Members"].is_object();
        let mut members = row["Members"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(k, v)| (k.as_str(), v))
            .collect::<BTreeMap<_, _>>();
        for (key, v) in fields {
            if let Some(member) = key.strip_prefix('.').filter(|s| !s.is_empty()) {
                invalid |= members.insert(member, v).is_some();
            }
        }
        let writable = editable && allowed(row) && !path.starts_with('@') && !path.is_empty();
        let mut children = vec![];
        if !seen.insert(path.to_owned()) {
            self.ambiguous.insert(path.to_owned());
        }
        if members.is_empty() {
            if !path.starts_with('@') {
                let initial = row
                    .get("InitialValue")
                    .filter(|v| !v.is_null())
                    .unwrap_or(&row["StartValue"]);
                let value = initial
                    .as_str()
                    .and_then(|s| parse(kind, s))
                    .unwrap_or_else(|| starting_value(row));
                self.start.insert(path.to_owned(), value);
            }
        } else {
            for (key, v) in members {
                let child = member_path(path, kind, key);
                if let Some(tag) = self.read_tag(key, &child, v, writable, depth + 1, seen) {
                    children.push(tag)
                } else {
                    invalid = true;
                }
            }
        }
        if invalid || !declared(row, !children.is_empty()) {
            self.unsupported.insert(path.to_owned());
        }
        let base = kind.to_ascii_lowercase();
        let kind = if matches!(
            base.strip_prefix("chromdatatype_").unwrap_or(&base),
            "string" | "wstring"
        ) && !row["MaxLength"].is_null()
        {
            format!(
                "{}[{}]",
                kind,
                row["MaxLength"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| row["MaxLength"].to_string())
            )
        } else {
            kind.to_owned()
        };
        Some(Tag {
            name: name.to_owned(),
            path: path.to_owned(),
            kind,
            children,
            writable,
        })
    }

    pub fn values(&self, doc: &Document, scenario: Option<usize>) -> Values {
        let mut values = self.start.clone();
        let mut known = BTreeMap::new();
        for table in &self.tables {
            for tag in &table.tags {
                tag.collect_types(&mut known);
            }
        }
        // Older bundles without captured declarations may contain just
        // scenario values. Keep those visible, but do not create script types.
        let legacy = !doc.libraries.values().any(|v| v["TagTables"].is_object());
        if legacy {
            values.clone_from(&doc.start);
        }
        values.insert("@UserName".into(), json!(""));
        if let Some(data) = scenario.and_then(|i| doc.scenarios.get(i)) {
            for (key, input) in data["values"].as_object().into_iter().flatten() {
                if key == "@CurrentLanguage" || (!legacy && !values.contains_key(key)) {
                    continue;
                }
                let v = known
                    .get(key.as_str())
                    .and_then(|kind| input.as_str().and_then(|s| parse(kind, s)))
                    .unwrap_or_else(|| scenario_value(input));
                values.insert(key.clone(), v);
            }
            if let Some(name) = data["user"]["name"].as_str() {
                values.insert("@UserName".into(), json!(name));
            }
        }
        values
    }
}

impl Tag {
    fn collect_types<'a>(&'a self, out: &mut BTreeMap<&'a str, &'a str>) {
        if self.children.is_empty() {
            out.insert(&self.path, &self.kind);
        }
        for child in &self.children {
            child.collect_types(out);
        }
    }
}

fn duration(s: &str, long: bool) -> Option<i128> {
    let (prefix, body) = s.split_once('#')?;
    if !matches!(prefix, "t" | "lt" | "time" | "ltime") {
        return None;
    }
    let sign = if body.starts_with('-') { -1 } else { 1 };
    let body = body
        .strip_prefix(['+', '-'])
        .unwrap_or(body)
        .replace('_', "");
    let mut rest = body.as_str();
    if rest.is_empty() || rest.len() > 128 {
        return None;
    }
    let mut ns = 0i128;
    while !rest.is_empty() {
        let end = rest.find(|c: char| !c.is_ascii_digit())?;
        let value = rest[..end].parse::<i128>().ok()?;
        rest = &rest[end..];
        let (unit, factor) = [
            ("ms", 1_000_000),
            ("us", 1000),
            ("ns", 1),
            ("s", 1_000_000_000),
            ("m", 60_000_000_000),
            ("h", 3_600_000_000_000),
            ("d", 86_400_000_000_000i128),
        ]
        .into_iter()
        .find(|(unit, _)| rest.starts_with(unit))?;
        rest = &rest[unit.len()..];
        ns = ns.checked_add(value.checked_mul(factor)?)?;
    }
    if !long && ns % 1_000_000 != 0 {
        return None;
    }
    Some(if long {
        sign * ns
    } else {
        sign * (ns / 1_000_000)
    })
}

fn calendar(s: &str, date_only: bool) -> Option<Value> {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:date_and_time|datetime|dtl|dt|date|d)#)?([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T-](([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]{1,9})?)?(?:Z|[+-]([0-9]{2}):([0-9]{2}))?))?$").unwrap()
    });
    let c = PATTERN.captures(s)?;
    c[1].parse::<Date>().ok()?;
    match (date_only, c.get(2)) {
        (true, None) => Some(json!(c[1])),
        (false, Some(time)) => {
            let part = |i| c.get(i).map_or("0", |m| m.as_str()).parse::<i8>().ok();
            Time::new(part(3)?, part(4)?, part(5)?, 0).ok()?;
            Time::new(part(6)?, part(7)?, 0, 0).ok()?;
            Some(json!(format!("{}T{}", &c[1], time.as_str())))
        }
        _ => None,
    }
}

/// Parse the simulator panel's literal syntax, independent of the localized
/// I/O field formatter and the more restrictive project-script write rules.
pub fn parse(kind: &str, input: &str) -> Option<Value> {
    let kind = kind.trim().to_ascii_lowercase();
    let kind = kind.strip_prefix("chromdatatype_").unwrap_or(&kind);
    let s = input.trim();
    let (low, high): (i128, i128) = match kind {
        "bool" => {
            return match s.to_ascii_lowercase().as_str() {
                "true" | "1" => Some(json!(true)),
                "false" | "0" => Some(json!(false)),
                _ => None,
            };
        }
        "real" | "lreal" => {
            let v = s
                .parse::<f64>()
                .ok()
                .or_else(|| integer_value(&json!(s)).map(|n| n as f64))?;
            return (v.is_finite() && (kind == "lreal" || (v as f32).is_finite()))
                .then(|| json!(v));
        }
        "date" | "dateandtime" | "date_and_time" | "datetime" | "dt" | "dtl" | "ldatetime"
        | "ldt" => return calendar(s, kind == "date"),
        "sint" => (-128, 127),
        "usint" | "byte" => (0, 255),
        "int" => (-32768, 32767),
        "uint" | "word" => (0, 65535),
        "dint" | "time" => (i32::MIN.into(), i32::MAX.into()),
        "udint" | "dword" => (0, u32::MAX.into()),
        "lint" | "ltime" => (i64::MIN.into(), i64::MAX.into()),
        "ulint" | "lword" => (0, u64::MAX.into()),
        _ => {
            let (base, limit) = match kind.split_once('[') {
                Some((base, len)) => (base, len.strip_suffix(']')?.parse::<usize>().ok()?),
                None => (kind, 65536),
            };
            let length = input.encode_utf16().count();
            return (match base {
                "string" | "wstring" => length <= limit.min(65536),
                "char" | "wchar" => length == 1,
                _ => false,
            })
            .then(|| json!(input));
        }
    };
    if s.len() > 160 {
        return None;
    }
    let integer = if matches!(kind, "time" | "ltime") && s.contains('#') {
        duration(&s.to_ascii_lowercase(), kind == "ltime")?
    } else {
        let mut raw = s;
        if let Some((prefix, number)) = s.split_once('#')
            && !prefix.is_empty()
            && prefix.bytes().all(|b| b.is_ascii_alphabetic())
            && number.parse::<i128>().is_ok()
        {
            raw = number;
        }
        let sign = if raw.starts_with('-') { -1 } else { 1 };
        let magnitude = raw.strip_prefix(['+', '-']).unwrap_or(raw);
        if magnitude.starts_with(['+', '-']) {
            return None;
        }
        integer_value(&json!(magnitude))?.checked_mul(sign)?
    };
    (low..=high)
        .contains(&integer)
        .then(|| portable_integer(integer))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn typed_simulation_literals_preserve_exact_values() {
        for (kind, input, expected) in [
            ("Int", "INT#-32768", json!(-32768)),
            (
                "ChromDatatype_LWord",
                "WORD#16#FFFF_FFFF_FFFF_FFFF",
                json!("18446744073709551615"),
            ),
            ("Byte", "2#0110_1100", json!(108)),
            ("DInt", "-0x10", json!(-16)),
            ("Time", "T#-1h_2s3ms", json!(-3602003)),
            ("LTime", "LT#1000d_1us_5ns", json!("86400000000001005")),
            (
                "DTL",
                "DTL#2024-02-29-12:34:56.123456789",
                json!("2024-02-29T12:34:56.123456789"),
            ),
            ("DATE", "D#2000-02-29", json!("2000-02-29")),
            (
                "DT",
                "2024-01-02T03:04-23:59",
                json!("2024-01-02T03:04-23:59"),
            ),
            ("WString[2]", "07", json!("07")),
            ("Real", "2.5e-2", json!(0.025)),
        ] {
            assert_eq!(parse(kind, input), Some(expected), "{kind} {input}");
        }
    }
    #[test]
    fn overflowing_and_invalid_inputs_do_not_coerce() {
        for (kind, input) in [
            ("Int", "32768"),
            ("UInt", "-1"),
            ("Real", "1e42"),
            ("LReal", "NaN"),
            ("Bool", "yes"),
            ("WString[1]", "💡"),
            ("Time", "T#12us"),
            ("Time", "T#1000d"),
            ("LTime", "LT#9223372036854775808ns"),
            ("DT", "2023-02-29T01:00"),
            ("DT", "2024-01-01T24:00"),
            ("DT", "2024-01-01T23:59:60"),
            ("DT", "2024-01-01T12:34:56+24:00"),
            ("DT", "2024-01-01T12:34:56-01:60"),
            ("DATE", "1900-02-29"),
            ("Date", "2024-01-01T00:00"),
            ("LTime", "LT#9999999999999999999999999999999d"),
            ("Byte", "BYTE#16#FG"),
            ("Int", "++1"),
        ] {
            assert!(parse(kind, input).is_none(), "{kind} {input}");
        }
    }
    #[test]
    fn tables_support_dotted_and_explicit_members_and_ambiguous_leaves() {
        let mut doc = Document::default();
        doc.libraries.insert("source/Station/Panel/HMI tags/Main.hmi.yml".into(),json!({
          "TagTables":{"Main":{
             "SimpleTags":{"Count":{"DataType":"Int","InitialValue":"2"},"System":{"ReadOnly":"true","DataType":"Bool"}},
             "StructureTags":{"Drive":{"StructureType":"Motor",".Start":{"DataType":"Bool","StartValue":"True"},
             "Members":{"Counter":{"DataType":"LInt","StartValue":"9223372036854775807"}}}},
             "ArrayTags":{"States":{"DataType":"Array",".[-2,1]":{"DataType":"Int","StartValue":"7"}}}
          },"Other":{"SimpleTags":{"Count":{"DataType":"Int","StartValue":"4"}}}}
        }));
        let inv = Inventory::read(&doc, Some("station/panel"));
        assert_eq!(inv.start["Drive.Start"], true);
        assert_eq!(inv.start["Drive.Counter"], "9223372036854775807");
        assert_eq!(inv.start["States[-2,1]"], 7);
        assert!(!inv.tables[0].tags[1].writable);
        assert!(inv.ambiguous.contains("Count") && !inv.start.contains_key("Count"));
        assert!(Inventory::read(&doc, Some("other")).start.is_empty());
    }
}
