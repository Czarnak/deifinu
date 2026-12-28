use super::*;

struct Locale {
    name: String,
    fields: Vec<(&'static str, Input)>,
}

pub(super) struct Label {
    key: &'static str,
    locales: Vec<Locale>,
    // For omitted fonts each object may have a different measured default.
    // Materialize it when editing this object only.
    defaults: Vec<Option<Value>>,
    first: bool,
}

impl Label {
    pub(super) fn new(
        doc: &Document,
        screen: &Value,
        targets: &[Target<'_>],
        key: &'static str,
        language: &str,
    ) -> Option<Self> {
        let font = key == "Font";
        let path: &[&str] = if font {
            &["Font", "Description"]
        } else {
            &[key]
        };
        let mut defaults = Vec::new();
        let mut first = false;
        let mut sources = Vec::new();
        for &(node, spec) in targets {
            let props = &node["properties"];
            if !array(&spec["properties"]).iter().any(|p| p["name"] == key)
                || dynamic(props, path)
                || props.as_object().is_some_and(|map| {
                    map.keys()
                        .any(|k| k.split_once(" AS ").is_some_and(|(base, _)| base == key))
                })
            {
                return None;
            }
            let raw = localized::source(doc, node, spec, key, None);
            let default = if font && props.get(key).is_none() {
                let v = localized::parse_font(raw);
                first |= v.is_none();
                v
            } else {
                None
            };
            sources.push(raw);
            defaults.push(default);
        }
        let locales = languages(doc, Some(screen), language, font)
            .into_iter()
            .map(|name| {
                let values = sources
                    .iter()
                    .map(|raw| {
                        let s = localized::value(doc, screen, raw, &name, font);
                        if font {
                            s.and_then(localized::parse_font).unwrap_or_default()
                        } else {
                            json!(s)
                        }
                    })
                    .collect::<Vec<_>>();
                let fields = if font {
                    [
                        "family",
                        "size",
                        "weight",
                        "italic",
                        "underline",
                        "strikeout",
                    ]
                    .into_iter()
                    .map(|k| (k, Input::new(values.iter().map(|v| &v[k]))))
                    .collect()
                } else {
                    vec![("text", Input::new(values.iter()))]
                };
                Locale { name, fields }
            })
            .collect();
        Some(Self {
            key,
            locales,
            defaults,
            first,
        })
    }

    fn patches(&self) -> Option<Value> {
        let mut values = json!({});
        for locale in &self.locales {
            for (key, field) in &locale.fields {
                let Some(v) = field.draft.as_ref() else {
                    continue;
                };
                if !field.changed() {
                    continue;
                }
                if *key == "text" {
                    values[&locale.name] = json!(v);
                    continue;
                }
                values[&locale.name][*key] = match *key {
                    "family"
                        if !v.trim().is_empty()
                            && !v.contains(';')
                            && !v.contains(char::is_control) =>
                    {
                        json!(v)
                    }
                    "size" => json!(
                        v.trim()
                            .parse::<f64>()
                            .ok()
                            .filter(|n| n.is_finite() && *n > 0.)?
                    ),
                    "weight" => json!(v.trim().parse::<u16>().ok().filter(|n| *n <= 1000)?),
                    "italic" | "underline" | "strikeout" => json!(v.parse::<bool>().ok()?),
                    _ => return None,
                };
            }
            if self.first
                && ["size", "family"]
                    .iter()
                    .any(|k| values[&locale.name][*k].is_null())
            {
                return None;
            }
        }
        Some(values)
    }

    pub(super) fn operations(&self, items: &[Item<'_>]) -> Option<Vec<Value>> {
        let patches = self.patches()?;
        if items.len() != self.defaults.len() || patches == json!({}) {
            return None;
        }
        let languages = self.locales.iter().map(|l| &l.name).collect::<Vec<_>>();
        let mut ops = Vec::with_capacity(items.len());
        for (item, default) in items.iter().zip(&self.defaults) {
            let font = self.key == "Font";
            let mut op = item.operation(if font { "setItemFonts" } else { "setItemTexts" });
            op["languages"] = json!(languages);
            if !font {
                op["property"] = json!(self.key);
            }
            let mut values = patches.clone();
            if let Some(default) = default {
                for locale in &languages {
                    for (key, value) in default.as_object()?.iter() {
                        if values[*locale].get(key).is_none() {
                            values[*locale][key] = value.clone();
                        }
                    }
                }
            }
            op["values"] = values;
            ops.push(op);
        }
        Some(ops)
    }

    pub(super) fn show(&mut self, ui: &mut egui::Ui, items: &[Item<'_>]) -> Option<Vec<Value>> {
        let mut edits = None;
        let title = match self.key {
            "AlternateText" => "Alternate text",
            "Font" => "Fonts",
            _ => "Text",
        };
        ui.collapsing(title, |ui| {
            for locale in &mut self.locales {
                ui.push_id(&locale.name, |ui| {
                    ui.strong(&locale.name);
                    for (key, field) in &mut locale.fields {
                        ui.push_id(*key, |ui| {
                            if *key != "text" {
                                ui.label(*key);
                            }
                            if matches!(*key, "italic" | "underline" | "strikeout") {
                                field.boolean(ui);
                            } else {
                                field.field(ui, *key == "text");
                                if *key == "text" && ui.small_button("Clear text").clicked() {
                                    field.draft = Some(String::new());
                                }
                            }
                        });
                    }
                });
            }
            let patches = self.patches();
            if self.first {
                ui.small("Enter a family and size for every language to create missing fonts.");
            }
            if patches.is_none() && !self.first {
                ui.colored_label(
                    ui.visuals().warn_fg_color,
                    "Check the family, positive size and weight (0–1000).",
                );
            }
            if ui
                .add_enabled(
                    patches.is_some_and(|v| v != json!({})),
                    egui::Button::new("Review changes…"),
                )
                .clicked()
            {
                edits = self.operations(items);
            }
        });
        edits
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{example, stage};
    use super::*;

    fn patch<'a>(label: &'a mut Label, lang: &str, field: &str) -> &'a mut Input {
        &mut label
            .locales
            .iter_mut()
            .find(|l| l.name == lang)
            .unwrap()
            .fields
            .iter_mut()
            .find(|(k, _)| *k == field)
            .unwrap()
            .1
    }

    #[test]
    fn mixed_captions_and_fonts_keep_other_languages_and_per_object_defaults() -> Result<()> {
        let (_temp, project) = example(json!([
            {"op":"addItem","type":"HmiButton","name":"Pump","text":{"en-US":"Run","pl-PL":"Start"}},
            {"op":"addItem","type":"HmiTextBox","name":"Status","text":{"en-US":"Status","pl-PL":"Stan"}}
        ]))?;
        let p = stage(
            &project,
            json!([
                {"op":"setItemFonts","item":"Pump","values":{"en-US":{"family":"Alpha","size":15},"pl-PL":{"family":"Beta","size":18}}},
                {"op":"setItemFonts","item":"Status","values":{"en-US":{"family":"Gamma","size":17},"pl-PL":{"family":"Delta","size":20}}}
            ]),
        )?;
        let doc = Document::from_project(&p)?;
        let screen = &doc.screens[0];
        let items = arrange::selected(screen, &[0, 1]);
        let mut panel = Panel::new(&doc, screen, &items, "en-US");
        assert!(panel.localized.iter().all(|l| l.key != "AlternateText"));
        let caption = panel
            .localized
            .iter_mut()
            .find(|l| l.key == "Text")
            .unwrap();
        let polish = patch(caption, "pl-PL", "text");
        assert!(polish.mixed);
        polish.draft = Some("Nowy".into());
        let mut ops = caption.operations(&items).unwrap();
        assert_eq!(ops.len(), 2);
        assert!(ops.iter().all(|op| op["values"] == json!({"pl-PL":"Nowy"})));
        let fonts = panel
            .localized
            .iter_mut()
            .find(|l| l.key == "Font")
            .unwrap();
        assert!(patch(fonts, "en-US", "family").mixed);
        patch(fonts, "en-US", "italic").draft = Some("true".into());
        ops.extend(fonts.operations(&items).unwrap());
        assert_eq!(ops[2]["values"], json!({"en-US":{"italic":true}}));
        let next = Document::from_project(&stage(&p, json!(ops))?)?;
        let screen = &next.screens[0];
        for node in nodes(screen) {
            let spec = catalogue(text(&node["objectType"])).unwrap();
            let read = |k: &str, lang: &str| {
                let raw = localized::source(&next, node, spec, k, None);
                localized::value(&next, screen, raw, lang, k == "Font").unwrap()
            };
            let pump = node["name"] == "Pump";
            assert_eq!(read("Text", "pl-PL"), "Nowy");
            assert_eq!(read("Text", "en-US"), if pump { "Run" } else { "Status" });
            let font = localized::parse_font(read("Font", "en-US")).unwrap();
            assert_eq!(font["italic"], true);
            assert_eq!(font["family"], if pump { "Alpha" } else { "Gamma" });
            let untouched = localized::parse_font(read("Font", "pl-PL")).unwrap();
            assert_eq!(untouched["italic"], false);
            assert_eq!(untouched["size"], if pump { 18. } else { 20. });
        }
        Ok(())
    }

    #[test]
    fn omitted_fonts_require_all_languages_or_measured_defaults() {
        let mut doc = Document {
            manifest: json!({"languages":["en-US","pl-PL"]}),
            ..Default::default()
        };
        let screen = json!({"root":{"children":[{"name":"Layer_0","children":[
          {"objectType":"HmiButton","name":"Missing","geometry":{},"properties":{}},
          {"objectType":"HmiButton","name":"Explicit","geometry":{},"properties":{"Font":"Existing;12;0;0;0;500"}}
        ]}]}});
        let items = arrange::selected(&screen, &[0, 1]);
        let font = |doc: &Document| {
            Panel::new(doc, &screen, &items, "en-US")
                .localized
                .into_iter()
                .find(|l| l.key == "Font")
                .unwrap()
        };
        let mut fields = font(&doc);
        patch(&mut fields, "pl-PL", "weight").draft = Some("800".into());
        assert!(fields.operations(&items).is_none());
        doc.manifest["source"] = catalogue("HmiButton").unwrap()["target"].clone();
        let mut fields = font(&doc);
        patch(&mut fields, "pl-PL", "weight").draft = Some("800".into());
        let ops = fields.operations(&items).unwrap();
        assert_eq!(ops[0]["values"]["pl-PL"]["weight"], 800);
        assert_eq!(ops[0]["values"]["en-US"]["family"], "Siemens Sans");
        assert_eq!(ops[1]["values"], json!({"pl-PL":{"weight":800}}));
    }
}
