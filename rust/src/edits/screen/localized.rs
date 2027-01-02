//! Text and font companions. New localized values get a private entry so
//! other items referring to the captured entry remain untouched.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Text,
    Font,
}
use Kind::{Font, Text};
impl Kind {
    fn file(self) -> &'static str {
        if self == Text {
            "textLibrary"
        } else {
            "fontLibrary"
        }
    }
    fn root(self) -> &'static str {
        if self == Text {
            "TextLibraries"
        } else {
            "FontDescLibraries"
        }
    }
    fn library(self) -> &'static str {
        if self == Text {
            "TextLibrary"
        } else {
            "FontLibrary"
        }
    }
    fn field(self) -> &'static str {
        if self == Text {
            "Text"
        } else {
            "FontDescription"
        }
    }
    fn entry(self) -> &'static str {
        if self == Text { "HmiText" } else { "HmiFont" }
    }
    fn prefix(self) -> &'static str {
        if self == Text { "Text_" } else { "Font_" }
    }
    fn peer(self) -> Self {
        if self == Text { Font } else { Text }
    }
}

#[derive(Default)]
pub(super) struct Libraries {
    docs: [Option<Value>; 2],
    inline_entries: BTreeSet<String>,
    languages: Vec<String>,
}
#[derive(PartialEq, Eq)]
struct Profile {
    languages: Vec<String>,
    primary: String,
}
static LOCALE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?$").unwrap()
});
static CULTURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$").unwrap()
});

fn family(s: &str) -> bool {
    !s.trim().is_empty() && !s.contains(';') && !s.contains(char::is_control)
}
fn valid_font(v: &Value) -> bool {
    v.as_object().is_some_and(|o| !o.is_empty())
        && entries(v).all(|(k, f)| match k.as_str() {
            "family" => family(text(f)),
            "size" => f.as_f64().is_some_and(|n| n > 0.),
            "weight" => integer(f) && (0.0..=1000.0).contains(&f.as_f64().unwrap()),
            "italic" | "underline" | "strikeout" => f.is_boolean(),
            _ => false,
        })
}
pub(super) fn valid(op: &Value) -> bool {
    let font = op["op"] == "setItemFonts";
    op["values"].as_object().is_some_and(|o| !o.is_empty())
        && entries(&op["values"]).all(|(locale, v)| {
            LOCALE.is_match(locale) && if font { valid_font(v) } else { v.is_string() }
        })
        && op.get("languages").is_none_or(|v| {
            !array(v).is_empty() && array(v).iter().all(|l| LOCALE.is_match(text(l)))
        })
        && op
            .get("defaultLanguage")
            .is_none_or(|v| LOCALE.is_match(text(v)))
        && (font
            || (op
                .get("property")
                .is_none_or(|v| matches!(text(v), "Text" | "AlternateText"))
                && op
                    .get("selectionItem")
                    .is_none_or(|v| name(v) && op["property"] != "AlternateText")))
}

fn locales(v: &Value) -> Vec<String> {
    array(v).iter().map(|v| text(v).to_owned()).collect()
}
impl Profile {
    fn new(languages: Vec<String>, primary: Option<&str>, property: Option<&str>) -> Result<Self> {
        if let Some(key) = property
            && !languages.iter().all(|l| CULTURE.is_match(l))
        {
            return property_error(
                "invalid_localized_languages",
                "Use canonical culture names such as en-US or pl-PL for a new companion.",
                key,
            );
        }
        let mut seen = BTreeSet::new();
        if languages.is_empty()
            || languages
                .iter()
                .any(|l| !LOCALE.is_match(l) || !seen.insert(l.to_ascii_lowercase()))
        {
            return fail(
                "invalid_localized_languages",
                "Supply a nonempty list of distinct HMI language identifiers.",
            );
        }
        let primary = primary.unwrap_or(&languages[0]);
        let primary = languages
            .iter()
            .find(|l| l.eq_ignore_ascii_case(primary))
            .cloned()
            .ok_or_else(|| {
                error(
                    "invalid_localized_languages",
                    "The default language is not present in the HMI language list.",
                )
            })?;
        Ok(Self { languages, primary })
    }
    fn captured(library: &Value) -> Result<Self> {
        Self::new(
            locales(&library["Languages"]),
            library.get("DefaultLanguage").map(text),
            None,
        )
    }
    fn requested<'a>(&self, values: &'a Value, key: &str) -> Result<BTreeMap<String, &'a Value>> {
        let mut requested = BTreeMap::new();
        for (locale, value) in entries(values) {
            if !self
                .languages
                .iter()
                .any(|l| l.eq_ignore_ascii_case(locale))
            {
                let library = if key == "Font" {
                    "FontLibrary"
                } else {
                    "TextLibrary"
                };
                return property_error(
                    "unknown_localized_language",
                    format!(
                        "'{locale}' is outside the captured {library} languages. Use {}.",
                        self.languages.join(", ")
                    ),
                    key,
                );
            }
            if requested
                .insert(locale.to_ascii_lowercase(), value)
                .is_some()
            {
                return property_error(
                    "unknown_localized_language",
                    "List each language once.",
                    key,
                );
            }
        }
        Ok(requested)
    }
}

impl Libraries {
    fn load<'a>(
        &'a mut self,
        input: &Value,
        kind: Kind,
        code: &str,
    ) -> Result<Option<&'a mut Value>> {
        let doc = &mut self.docs[kind as usize];
        if doc.is_none() {
            let Some(source) = input[kind.file()].as_str() else {
                return Ok(None);
            };
            *doc = Some(yaml::parse(source).map_err(|_| {
                issue(code, "The companion is not valid YAML.", Some(kind.field()))
            })?);
        }
        let library = doc.as_mut().unwrap();
        if !library[kind.root()][kind.library()].is_object() {
            return property_error(code, "The companion has no library mapping.", kind.field());
        }
        Ok(Some(&mut library[kind.root()][kind.library()]))
    }
    fn profile(&mut self, input: &Value, kind: Kind) -> Result<Option<Profile>> {
        for kind in [kind, kind.peer()] {
            if let Some(lib) = self.load(input, kind, "invalid_localized_library")? {
                return Ok(Some(Profile::captured(lib)?));
            }
        }
        Ok(None)
    }
    fn record(&mut self, profile: &Profile) {
        for language in &profile.languages {
            if !self.languages.contains(language) {
                self.languages.push(language.clone());
            }
        }
    }
    fn add(
        &mut self,
        input: &Value,
        kind: Kind,
        profile: &Profile,
        entry: Value,
    ) -> Result<String> {
        if self
            .load(input, kind, "invalid_localized_library")?
            .is_none()
        {
            let (class, ty) = if kind == Text {
                ("HmiTextLibrary", "Text")
            } else {
                ("HmiFontDescLibrary", "Font")
            };
            self.docs[kind as usize] = Some(json!({(kind.root()):{(kind.library()):{
                "ObjectType":class,"Type":ty,"Languages":profile.languages,"DefaultLanguage":profile.primary,"Entries":{}
            }}}));
        }
        let library = self
            .load(input, kind, "invalid_localized_library")?
            .unwrap();
        let entries = ensure_map(library, "Entries", "invalid_localized_library")?;
        for n in 1.. {
            let key = format!("{}{n}", kind.prefix());
            let reference = format!("{}.{key}", kind.library());
            if !entries.contains_key(&key) && !text(&input["source"]).contains(&reference) {
                entries.insert(key, entry);
                return Ok(reference);
            }
        }
        unreachable!()
    }
    fn copied(
        &mut self,
        input: &Value,
        kind: Kind,
        profile: &Profile,
        entry: Value,
        original: &Value,
    ) -> Result<String> {
        let reference = self.add(input, kind, profile, entry)?;
        if text(&original[kind.file()]).contains(&format!("{}: [", kind.field()))
            && let Some((_, key)) = reference.split_once('.')
        {
            self.inline_entries.insert(key.to_owned());
        }
        Ok(reference)
    }
    pub(super) fn finish(self, input: &Value, output: &mut Value) -> Result<()> {
        for (kind, doc) in [Text, Font].into_iter().zip(self.docs) {
            let Some(after) = doc else { continue };
            let file = kind.file();
            let mut source = yaml::library(input[file].as_str(), &after, &self.inline_entries)?;
            if input.get(file).is_none() && text(&input["source"]).contains("\r\n") {
                source = source.replace('\n', "\r\n");
            }
            if source.len() > MAX_SOURCE {
                return fail(
                    "invalid_localized_library",
                    "The edited companion exceeds 32 MiB.",
                );
            }
            output[file] = json!(source);
        }
        if !self.languages.is_empty() {
            output["localizedLanguages"] = json!(self.languages);
        }
        Ok(())
    }
    pub(super) fn transfer(
        &mut self,
        input: &Value,
        clipboard: Option<&Value>,
        kind: Kind,
        key: &str,
    ) -> Result<String> {
        let mut source = Libraries::default();
        let lib = if let Some(clip) = clipboard {
            source.load(clip, kind, "invalid_clipboard_library")?
        } else {
            self.load(input, kind, "invalid_clipboard_library")?
        }
        .ok_or_else(|| {
            issue(
                "invalid_clipboard_library",
                "Missing clipboard library.",
                Some(kind.field()),
            )
        })?;
        let read = |lib: &Value| -> Result<Profile> {
            if !lib["DefaultLanguage"].is_string() {
                return fail("invalid_clipboard_library", "Missing default language.");
            }
            Profile::captured(lib).map_err(|_| {
                error(
                    "invalid_clipboard_library",
                    "The clipboard language list is invalid.",
                )
            })
        };
        let profile = read(lib)?;
        let entry = &lib["Entries"][key];
        let fields = array(&entry[kind.field()]);
        if entry["ObjectType"] != kind.entry()
            || fields.len() != profile.languages.len()
            || !fields.iter().all(Value::is_string)
        {
            return property_error(
                "missing_clipboard_library_entry",
                "The clipboard entry is missing or invalid.",
                kind.field(),
            );
        }
        let entry = entry.clone();
        let mut fields = Object::new();
        for key in ["ObjectType", "Type", "Languages", "DefaultLanguage"] {
            if let Some(v) = lib.get(key)
                && (key == "Languages" || v.is_string())
            {
                fields.insert(key.into(), v.clone());
            }
        }
        if let Some(target) = self.load(input, kind, "invalid_clipboard_library")? {
            if read(target)? != profile {
                return property_error(
                    "incompatible_clipboard_languages",
                    format!(
                        "The clipboard and destination {} companions use different language lists or defaults.",
                        kind.library()
                    ),
                    kind.field(),
                );
            }
        } else {
            // Preserve the supplied library's optional metadata. Older exports
            // omit ObjectType or Type and pasting must not invent either one.
            self.docs[kind as usize] = Some(json!({(kind.root()):{(kind.library()):fields}}));
        }
        self.copied(input, kind, &profile, entry, clipboard.unwrap_or(input))
    }
}

fn update_font(before: &str, edit: &Value) -> Result<String> {
    let mut fields = if before.is_empty() {
        ["", "", "0", "0", "0", "400"]
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    } else {
        let parts = before.split(';').map(str::to_owned).collect::<Vec<_>>();
        if parts.len() != 6
            || !family(&parts[0])
            || !parts[1]
                .trim()
                .parse::<f64>()
                .is_ok_and(|n| n.is_finite() && n > 0.)
            || !parts[2..5].iter().all(|s| {
                matches!(
                    s.trim().to_ascii_lowercase().as_str(),
                    "0" | "1" | "true" | "false"
                )
            })
            || !parts[5].trim().parse::<u16>().is_ok_and(|n| n <= 1000)
        {
            return property_error(
                "invalid_font_description",
                "The captured font does not use a valid six-field description.",
                "Font",
            );
        }
        parts
    };
    for (i, key) in [
        "family",
        "size",
        "italic",
        "underline",
        "strikeout",
        "weight",
    ]
    .iter()
    .enumerate()
    {
        if let Some(v) = edit.get(*key) {
            fields[i] = match v {
                Value::String(s) => s.trim().to_owned(),
                Value::Bool(v) => u8::from(*v).to_string(),
                _ => v.as_f64().unwrap().to_string(),
            };
        }
    }
    if fields[0].is_empty() || fields[1].is_empty() {
        return property_error(
            "incomplete_font_description",
            "Supply a font family and size for this language.",
            "Font",
        );
    }
    Ok(fields.join(";"))
}

pub(super) fn static_path(item: &Value, path: &[&str]) -> Result<()> {
    let targets = path
        .iter()
        .enumerate()
        .flat_map(|(i, k)| [k.to_string(), path[..=i].join(".")])
        .collect::<BTreeSet<_>>();
    let mut owner = item;
    for key in path {
        if entries(&owner["Dynamics"])
            .any(|(k, v)| targets.contains(k) || targets.contains(text(&v["Property"])))
        {
            return property_error(
                "dynamic_property",
                format!(
                    "{} has a dynamic binding. Edit the binding to change its runtime value.",
                    path.join(".")
                ),
                &path.join("."),
            );
        }
        owner = &owner[*key];
    }
    Ok(())
}

impl Edit<'_> {
    pub(super) fn set_text(
        &mut self,
        screen: &mut Value,
        target: &objects::Item,
        op: &Value,
    ) -> Result<()> {
        let v = &target.get(screen)["Text"];
        if !scalar(v) {
            return property_error(
                "property_not_found",
                "This object has no editable Text property.",
                "Text",
            );
        }
        let Some(key) = text(v)
            .strip_prefix("TextLibrary.")
            .filter(|s| !s.is_empty())
        else {
            if op.get("language").is_some() {
                return property_error(
                    "inline_text_language",
                    "An inline Text value has no language slots.",
                    "Text",
                );
            }
            if text(&op["text"]).starts_with("TextLibrary.") {
                return property_error(
                    "invalid_inline_text",
                    "This would be interpreted as a text library reference.",
                    "Text",
                );
            }
            target.get_mut(screen)["Text"] = op["text"].clone();
            return Ok(());
        };
        let lib = self
            .localized
            .load(self.input, Text, "text_library_unavailable")?
            .ok_or_else(|| {
                issue(
                    "text_library_unavailable",
                    "Supply the screen's text library.",
                    Some("Text"),
                )
            })?;
        let languages = array(&lib["Languages"]);
        let slots = array(&lib["Entries"][key]["Text"]);
        if languages.is_empty() || languages.len() != slots.len() {
            return property_error(
                "invalid_text_library_entry",
                "The text entry and its language slots do not match.",
                "Text",
            );
        }
        let language = op.get("language").unwrap_or(&lib["DefaultLanguage"]);
        let mut matching = languages.iter().enumerate().filter(|(_, l)| *l == language);
        let Some((index, _)) = matching.next().filter(|(index, _)| {
            language.is_string() && scalar(&slots[*index]) && matching.next().is_none()
        }) else {
            return property_error(
                "text_language_not_found",
                "There is no unique text slot for the requested or default language.",
                "Text",
            );
        };
        if slots[index] != op["text"] && scalar_count(screen, text(v)) > 1 {
            return property_error(
                "shared_text_reference",
                "This text entry is shared by several references on the screen.",
                "Text",
            );
        }
        lib["Entries"][key]["Text"][index] = op["text"].clone();
        Ok(())
    }

    pub(super) fn new_text(&mut self, item: &mut Value, op: &Value) -> Result<()> {
        let supplied = entries(&op["text"])
            .map(|(k, _)| k.clone())
            .collect::<Vec<_>>();
        let project = locales(&self.input["projectLanguages"]);
        let profile = if let Some(profile) = self.localized.profile(self.input, Text)? {
            profile
        } else if !project.is_empty() {
            let primary = project
                .iter()
                .find(|s| supplied.iter().any(|k| s.eq_ignore_ascii_case(k)))
                .cloned();
            Profile::new(project, primary.as_deref(), Some("Text"))?
        } else {
            let primary = if supplied.iter().any(|s| s == "en-US") {
                Some("en-US")
            } else {
                None
            };
            Profile::new(
                if op.get("text").is_none() {
                    vec!["en-US".to_owned()]
                } else {
                    supplied
                },
                primary,
                Some("Text"),
            )?
        };
        self.localized.record(&profile);
        if item["ObjectType"] == "HmiCheckBoxGroup" {
            for i in 1..=3 {
                let labels = profile
                    .languages
                    .iter()
                    .map(|l| {
                        let prefix = if l
                            .split('-')
                            .next()
                            .is_some_and(|s| s.eq_ignore_ascii_case("pl"))
                        {
                            "Tekst"
                        } else {
                            "Text"
                        };
                        format!("{prefix} {i}")
                    })
                    .collect::<Vec<_>>();
                let reference = self.localized.add(
                    self.input,
                    Text,
                    &profile,
                    json!({"ObjectType":"HmiText","Text":labels}),
                )?;
                item["SelectionItems"][format!("SelectionItems_{}", i - 1)] =
                    json!({"ObjectType":"HmiSelectionItemPart","Text":reference});
            }
        }
        if let Some(translations) = op.get("text") {
            if property(text(&op["type"]), "Text").is_none() {
                return property_error(
                    "invalid_item_property",
                    "This item has no Text property.",
                    "Text",
                );
            }
            let values = profile.requested(translations, "Text")?;
            if !values.contains_key(&profile.primary.to_ascii_lowercase()) {
                return property_error(
                    "invalid_text_language",
                    format!(
                        "Supply a translation for the default language {}.",
                        profile.primary
                    ),
                    "Text",
                );
            }
            let slots = profile
                .languages
                .iter()
                .map(|l| values.get(&l.to_ascii_lowercase()).map_or("", |v| text(v)))
                .collect::<Vec<_>>();
            item["Text"] = json!(self.localized.add(
                self.input,
                Text,
                &profile,
                json!({"ObjectType":"HmiText","Text":slots})
            )?);
        }
        Ok(())
    }

    pub(super) fn localize(&mut self, item: &mut Value, op: &Value) -> Result<()> {
        let kind = if op["op"] == "setItemFonts" {
            Font
        } else {
            Text
        };
        let key = if kind == Font {
            "Font"
        } else {
            op["property"].as_str().unwrap_or("Text")
        };
        let choice = if kind == Text {
            op["selectionItem"].as_str()
        } else {
            None
        };
        let path = if let Some(c) = choice {
            vec!["SelectionItems", c, "Text"]
        } else if kind == Font {
            vec!["Font", "Description"]
        } else {
            vec![key]
        };
        if choice.is_none()
            && property(text(&item["ObjectType"]), key)
                .is_none_or(|p| p["kind"] != if kind == Font { "font" } else { "text" })
        {
            return property_error(
                "invalid_item_property",
                format!("This item does not support editing {key}."),
                key,
            );
        }
        static_path(item, &path)?;
        let value = if let Some(c) = choice {
            let part = &item["SelectionItems"][c];
            if item["ObjectType"] != "HmiCheckBoxGroup"
                || part["ObjectType"] != "HmiSelectionItemPart"
            {
                return property_error(
                    "invalid_checkbox_choice",
                    "Choose an existing checkbox selection item.",
                    "SelectionItems",
                );
            }
            part.get("Text")
        } else if kind == Font && item.get("Font").is_some_and(|v| !v.is_string()) {
            if item["Font"]["ObjectType"] != "HmiFontPart" {
                return property_error(
                    "invalid_font_part",
                    "Expected a font description or HmiFontPart.",
                    key,
                );
            }
            item["Font"].get("Description")
        } else {
            item.get(key)
        };
        if value.is_some_and(|v| !v.is_string()) {
            return property_error(
                "unsupported_yaml_layout",
                "This value is not editable text.",
                key,
            );
        }
        let profile = if let Some(p) = self.localized.profile(self.input, kind)? {
            p
        } else {
            let project = locales(&self.input["projectLanguages"]);
            let requested = locales(&op["languages"]);
            let seed = if !project.is_empty() {
                if requested
                    .iter()
                    .any(|l| !project.iter().any(|p| p.eq_ignore_ascii_case(l)))
                {
                    return property_error(
                        "unknown_localized_language",
                        "Choose seed languages already captured by the project.",
                        key,
                    );
                }
                project
            } else if !requested.is_empty() {
                requested
            } else {
                entries(&op["values"]).map(|(k, _)| k.clone()).collect()
            };
            Profile::new(seed, op["defaultLanguage"].as_str(), Some(key))?
        };
        self.localized.record(&profile);
        let requested = profile.requested(&op["values"], key)?;
        let old = value.map(text).unwrap_or_default();
        let previous = old.strip_prefix(&format!("{}.", kind.library()));
        let mut entry = json!({"ObjectType":kind.entry()});
        let before = if let Some(reference) = previous {
            if let Some(lib) = self
                .localized
                .load(self.input, kind, "invalid_localized_library")?
            {
                entry = lib["Entries"][reference].clone();
            }
            let field = &entry[kind.field()];
            let fields = field
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(field));
            if entry["ObjectType"] != kind.entry()
                || fields.len() != profile.languages.len()
                || !fields.iter().all(Value::is_string)
            {
                return property_error(
                    "missing_localized_entry",
                    format!("The entry {old} does not match the captured languages."),
                    kind.field(),
                );
            }
            fields
                .iter()
                .map(|v| text(v).to_owned())
                .collect::<Vec<_>>()
        } else {
            vec![old.to_owned(); profile.languages.len()]
        };
        let default = profile
            .languages
            .iter()
            .position(|l| l == &profile.primary)
            .unwrap();
        let mut after = before.clone();
        for (i, locale) in profile.languages.iter().enumerate() {
            if let Some(edit) = requested.get(&locale.to_ascii_lowercase()) {
                after[i] = if kind == Text {
                    text(edit).to_owned()
                } else {
                    update_font(
                        if before[i].is_empty() {
                            &before[default]
                        } else {
                            &before[i]
                        },
                        edit,
                    )?
                };
            }
        }
        if before == after && (previous.is_some() || kind == Font && value.is_some()) {
            return Ok(());
        }
        if kind == Font && previous.is_none() && after.iter().any(String::is_empty) {
            return property_error(
                "incomplete_font_description",
                "Supply a first font description for every captured language.",
                "Font",
            );
        }
        entry[kind.field()] = json!(after);
        let reference = if previous.is_some() {
            self.localized
                .copied(self.input, kind, &profile, entry, self.input)?
        } else {
            self.localized.add(self.input, kind, &profile, entry)?
        };
        if let Some(c) = choice {
            item["SelectionItems"][c]["Text"] = json!(reference);
        } else if kind == Font {
            if item["Font"].is_object() {
                item["Font"]["Description"] = json!(reference);
            } else {
                item["Font"] = json!({"ObjectType":"HmiFontPart","Description":reference});
            }
        } else {
            item[key] = json!(reference);
        }
        Ok(())
    }

    pub(super) fn copy_text(&mut self, item: &mut Value) -> Result<()> {
        fn visit(
            edit: &mut Edit<'_>,
            value: &mut Value,
            seen: &mut BTreeMap<String, String>,
        ) -> Result<()> {
            match value {
                Value::String(s)
                    if s.strip_prefix("TextLibrary.")
                        .is_some_and(|key| !key.is_empty() && !key.contains('.')) =>
                {
                    if let Some(copy) = seen.get(s) {
                        *s = copy.clone();
                        return Ok(());
                    }
                    let lib = edit
                        .localized
                        .load(edit.input, Text, "invalid_text_library")?
                        .filter(|lib| lib["ObjectType"] == "HmiTextLibrary")
                        .ok_or_else(|| {
                            issue(
                                "invalid_text_library",
                                "The screen's text library is unavailable.",
                                Some("Text"),
                            )
                        })?;
                    let key = &s["TextLibrary.".len()..];
                    let entry = lib["Entries"][key].clone();
                    if !entry.is_object() {
                        return property_error(
                            "missing_text_entry",
                            "A referenced text entry is missing.",
                            "Text",
                        );
                    }
                    let profile = Profile::captured(lib)?;
                    let copy = edit
                        .localized
                        .copied(edit.input, Text, &profile, entry, edit.input)?;
                    seen.insert(s.clone(), copy.clone());
                    *s = copy;
                }
                Value::Object(o) => {
                    for v in o.values_mut() {
                        visit(edit, v, seen)?;
                    }
                }
                Value::Array(a) => {
                    for v in a {
                        visit(edit, v, seen)?;
                    }
                }
                _ => (),
            }
            Ok(())
        }
        visit(self, item, &mut BTreeMap::new())
    }
}
