//! Select a single display value. Keep resource references and translated
//! strings distinct, especially when passing text across a faceplate boundary.
use super::*;

pub(in crate::render) fn is_text_reference(value: &Value) -> bool {
    text(value)
        .split_once('.')
        .is_some_and(|(key, _)| key.eq_ignore_ascii_case("TextLibrary"))
}

fn locale(key: &str) -> bool {
    let mut parts = key.split('-');
    let base = parts.next().unwrap_or("");
    (2..=3).contains(&base.len())
        && base.bytes().all(|b| b.is_ascii_alphabetic())
        && parts.all(|part| {
            (2..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

// Prefer an exact culture, then the same language, then the library
// default, then the first usable translation. Skip gaps in sparse arrays.
fn preferred<'a>(
    language: &str,
    default: Option<&str>,
    entries: impl Iterator<Item = (&'a str, &'a Value)>,
) -> Option<Value> {
    let base = language.split('-').next()?;
    let mut best = None;
    let mut rank = 0;
    for (culture, value) in entries {
        if !value.is_string() {
            continue;
        }
        let primary = Some(culture) == default;
        let score = if culture == language {
            5
        } else if culture.split('-').next()?.eq_ignore_ascii_case(base) {
            3 + u8::from(primary)
        } else {
            1 + u8::from(primary)
        };
        if score > rank || (score == rank && (primary || culture == language)) {
            rank = score;
            best = Some(value);
        }
    }
    best.cloned()
}

impl Simulation<'_> {
    pub(in crate::render) fn localized(
        &self,
        screen: &Value,
        raw: &Value,
        font: bool,
    ) -> Option<Value> {
        if let Some(value) = raw.get("text").filter(|v| v.is_string()) {
            return Some(value.clone());
        }
        let raw = raw.get("text").unwrap_or(raw);
        if let Some(locales) = raw.as_object() {
            if !locales.iter().all(|(key, v)| locale(key) && v.is_string()) {
                return None;
            }
            return preferred(
                self.language,
                None,
                locales.iter().map(|(key, v)| (key.as_str(), v)),
            );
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
        let languages = lib["Languages"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| array(&self.document.manifest["languages"]));
        let primary = lib["DefaultLanguage"].as_str();
        let translated = &lib["Entries"][entry][field];
        if translated.is_string() {
            return Some(translated.clone());
        }
        let entries = translated
            .as_array()?
            .iter()
            .enumerate()
            .filter_map(|(i, value)| {
                let language = languages
                    .get(i)
                    .and_then(Value::as_str)
                    .or_else(|| (i == 0).then_some(primary.unwrap_or("")))?;
                Some((language, value))
            });
        preferred(self.language, primary, entries)
    }

    /// Resolve only the display fields, keeping Dynamics and selection
    /// item IDs intact for the interaction layer.
    pub(in crate::render) fn localize_labels(&self, screen: &Value, result: &mut Value) {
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
            if let Some(localized) = self.localized(screen, raw, key == "Font") {
                *v = localized;
            } else if key != "Font" && is_text_reference(raw) && screen["sourcePath"].is_string() {
                *v = if key == "Text" {
                    Value::String(format!("[{}]", text(raw)))
                } else {
                    Value::Null
                };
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
                    if let Some(label) = self.localized(screen, &part["Text"], false) {
                        part["Text"] = label;
                    } else if is_text_reference(&part["Text"]) {
                        part["Text"] = Value::Null;
                    }
                }
            }
        }
    }
}
