//! Text and graphic lists use separate ID spaces. Build the indexes once per
//! bundle so every frame, including repeated faceplates, reuses the aliases.
use super::array;
use serde_json::{Map, Value};
use std::collections::HashMap;

#[derive(Default)]
pub struct ResourceLists {
    text: Lists,
    graphic: Lists,
}

#[derive(Default)]
struct Lists {
    names: Map<String, Value>,
    // None in the value position means the alias is ambiguous or blocked.
    aliases: HashMap<(Option<i32>, i32), Option<String>>,
}

impl From<Value> for ResourceLists {
    fn from(mut index: Value) -> Self {
        Self {
            text: Lists::new(&mut index, "textLists", "blockedTextIds"),
            graphic: Lists::new(&mut index, "graphicLists", "blockedGraphicIds"),
        }
    }
}

fn id(value: &Value) -> Option<i32> {
    let n = value.as_f64()?;
    (n >= 0. && n <= i32::MAX as f64 && n.fract() == 0.).then_some(n as i32)
}

fn alias(name: &str) -> Option<(Option<i32>, i32)> {
    fn digits(s: &str) -> Option<i32> {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    }
    if let Some(key) = name.strip_prefix("list-") {
        if let Some((object, element)) = key.split_once('-') {
            return Some((Some(digits(object)?), digits(element)?));
        }
        Some((None, digits(key)?))
    } else {
        Some((None, digits(name)?))
    }
}

impl Lists {
    fn new(index: &mut Value, key: &str, blocked: &str) -> Self {
        let mut aliases = HashMap::new();
        let names = index
            .get_mut(key)
            .and_then(Value::as_object_mut)
            .map(std::mem::take)
            .unwrap_or_default();
        for (name, list) in &names {
            let Some(element) = id(&list["id"]) else {
                continue;
            };
            let mut add = |owner| {
                aliases
                    .entry((owner, element))
                    .and_modify(|slot| *slot = None)
                    .or_insert_with(|| Some(name.clone()));
            };
            add(None);
            if let Some(owner) = id(&list["objectId"]) {
                add(Some(owner));
            }
        }
        for element in array(&index[blocked]).iter().filter_map(id) {
            aliases.insert((None, element), None);
        }
        Self { names, aliases }
    }

    fn find(&self, reference: &Value) -> Option<(&str, &Value)> {
        let mut exact = None;
        let key = if let Some(name) = reference.as_str() {
            let name = match name.split_at_checked("@Default.".len()) {
                Some((prefix, rest)) if prefix.eq_ignore_ascii_case("@Default.") => rest,
                _ => name,
            };
            exact = self.names.get_key_value(name);
            if let Some((_, list)) = exact
                && let (Some(owner), Some(element)) = (id(&list["objectId"]), id(&list["id"]))
                && self.aliases.get(&(Some(owner), element)) == Some(&None)
            {
                return None;
            }
            alias(name)
        } else if reference.is_object() {
            Some((
                Some(id(&reference["objectId"])?),
                id(&reference["elementId"])?,
            ))
        } else {
            Some((None, id(reference)?))
        };
        match key.and_then(|key| self.aliases.get(&key)) {
            Some(Some(name)) if exact.is_none_or(|(key, _)| name == key) => {
                self.names.get_key_value(name)
            }
            None => exact,
            _ => None,
        }
        .map(|(name, list)| (name.as_str(), list))
    }
}

// i128 covers both signed and unsigned 64-bit HMI words without converting
// the exact decimal string representation to a floating-point number.
pub(crate) fn integer_value(value: &Value) -> Option<i128> {
    match value {
        Value::Bool(v) => Some(i128::from(*v)),
        Value::Number(n) => n
            .as_i64()
            .map(i128::from)
            .or_else(|| n.as_u64().map(i128::from))
            .or_else(|| n.as_f64().filter(|n| n.fract() == 0.0).map(|n| n as i128)),
        Value::String(s) => {
            let s = s.trim();
            if s.len() > 128 {
                return None;
            }
            if let Ok(n) = s.parse() {
                return Some(n);
            }
            if let Some((prefix, digits)) = s.rsplit_once('#') {
                let base = match prefix.split_once('#') {
                    Some((kind, base))
                        if !kind.is_empty() && kind.bytes().all(|b| b.is_ascii_alphabetic()) =>
                    {
                        base
                    }
                    _ => prefix,
                };
                let base = match base {
                    "2" => 2,
                    "8" => 8,
                    "16" => 16,
                    _ => return None,
                };
                if digits.starts_with(['-', '+']) {
                    return None;
                }
                return i128::from_str_radix(&digits.replace('_', ""), base).ok();
            }
            let (prefix, digits) = s.split_at_checked(2)?;
            let base = match prefix {
                "0x" | "0X" => 16,
                "0b" | "0B" => 2,
                "0o" | "0O" => 8,
                _ => return None,
            };
            if digits.starts_with(['-', '+']) {
                return None;
            }
            i128::from_str_radix(digits, base).ok()
        }
        _ => None,
    }
}

fn select<'a>(list: &'a Value, input: &Value, graphic: bool) -> Option<&'a Value> {
    let mode = list["mode"].as_str()?;
    let integer = integer_value(input);
    let whole = match mode {
        "value" => integer,
        "bit" => Some(integer.filter(|n| matches!(n, 0 | 1))?),
        "bit-number" => {
            let word = integer? as u32;
            if word == 0 || !graphic && !word.is_power_of_two() {
                return None;
            }
            Some(i128::from(word.trailing_zeros()))
        }
        _ => return None,
    };
    let n = whole
        .map(|n| n as f64)
        .or_else(|| input.as_f64())
        .or_else(|| input.as_str()?.trim().parse::<f64>().ok())?;
    if !n.is_finite() {
        return None;
    }
    array(&list["entries"]).iter().find(|row| {
        if let Some(target) = row.get("value") {
            if let Some(exact) = whole {
                return integer_value(target) == Some(exact);
            }
            return target.as_f64() == Some(n);
        }
        if mode != "value" {
            return false;
        }
        if let (Some(value), Some(from), Some(to)) = (
            whole,
            integer_value(&row["from"]),
            integer_value(&row["to"]),
        ) {
            return (from..=to).contains(&value);
        }
        row["from"].as_f64().is_some_and(|from| n >= from)
            && row["to"].as_f64().is_some_and(|to| n <= to)
    })
}

impl ResourceLists {
    pub(crate) fn definition(&self, reference: &Value, graphic: bool) -> Option<(&str, &Value)> {
        let lists = if graphic { &self.graphic } else { &self.text };
        lists.find(reference)
    }

    pub(crate) fn contains(&self, reference: &Value, graphic: bool) -> bool {
        self.definition(reference, graphic).is_some()
    }
    pub fn resolve(
        &self,
        reference: &Value,
        graphic: bool,
        input: &Value,
        language: &str,
    ) -> Option<Value> {
        let (_, list) = self.definition(reference, graphic)?;
        let entry = select(list, input, graphic)
            .or_else(|| list.get("default"))
            .or_else(|| {
                if graphic {
                    list["entries"].get(0)
                } else {
                    None
                }
            })?;
        if graphic {
            return entry.get("graphic").cloned();
        }
        let labels = entry["text"].as_object()?;
        let primary = language.split('-').next()?;
        let (_, label) = labels.iter().min_by_key(|(name, _)| {
            if name.eq_ignore_ascii_case(language) {
                0
            } else if name
                .split('-')
                .next()
                .is_some_and(|s| s.eq_ignore_ascii_case(primary))
            {
                1
            } else {
                2
            }
        })?;
        Some(label.clone())
    }
}
