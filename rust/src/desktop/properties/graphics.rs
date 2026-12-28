//! Resolve only the retained, named graphics that survived bundle integrity
//! and ambiguity checks. Keep preview decoding on the renderer's bounded path.
use super::*;

pub(super) fn choices(doc: &Document) -> Vec<String> {
    // Unnamed graphics get generated renderer aliases. The same spelling is
    // also a legal exported name, so verify aliases against the source index.
    let mut exported = None;
    doc.graphics
        .iter()
        .filter(|(name, path)| {
            if deifinu::edits::tia_name(name).is_some() || !doc.files.contains_key(*path) {
                return false;
            }
            if !name
                .strip_prefix("graphic-")
                .is_some_and(|s| s.parse::<u64>().is_ok())
            {
                return true;
            }
            let names = exported.get_or_insert_with(|| {
                let key = text(&doc.manifest["contents"]["graphics"]);
                let index: Value = doc
                    .files
                    .get(key)
                    .and_then(|b| serde_json::from_slice(b).ok())
                    .unwrap_or_default();
                array(&index["graphics"])
                    .iter()
                    .filter_map(|row| {
                        Some((
                            row["name"].as_str()?.to_owned(),
                            row["file"].as_str()?.to_owned(),
                        ))
                    })
                    .collect::<BTreeMap<_, _>>()
            });
            names.get(*name) == Some(*path)
        })
        .map(|(name, _)| format!("GraphicCollection.{name}"))
        .collect()
}

fn preview(doc: &Document, reference: &str) -> Result<egui::ColorImage> {
    const W: usize = 240;
    const H: usize = 136;
    let item = json!({"name":"Preview","sourcePath":"Screens/Preview.screen.hmi.yml",
        "width":W,"height":H,"root":{"id":"root","visible":true,"properties":{"BackColor":"White"},
        "children":[{"id":"graphic","objectType":"HmiGraphicView","properties":{
            "Width":W,"Height":H,"Graphic":reference,"GraphicStretchMode":"Uniform"}}]}});
    let pixels = Simulation {
        document: doc,
        tags: &BTreeMap::new(),
        language: "en-US",
        alternate: false,
        wireframe: false,
    }
    .render(&item)?;
    Ok(egui::ColorImage::from_rgba_premultiplied(
        [W, H],
        pixels.data(),
    ))
}

pub(super) fn field(ui: &mut egui::Ui, doc: &Document, value: &mut Value, choices: &[String]) {
    let filter = ui.make_persistent_id("graphic filter");
    let mut query = ui
        .data_mut(|d| d.get_temp::<String>(filter))
        .unwrap_or_default();
    ui.horizontal_wrapped(|ui| {
        if ui
            .add(
                egui::TextEdit::singleline(&mut query)
                    .hint_text("Filter named graphics…")
                    .desired_width(ui.available_width().min(200.)),
            )
            .changed()
        {
            ui.data_mut(|d| d.insert_temp(filter, query.clone()));
        }
        let query = query.to_lowercase();
        let hits = choices
            .iter()
            .filter(|c| {
                c.trim_start_matches("GraphicCollection.")
                    .to_lowercase()
                    .contains(&query)
            })
            .collect::<Vec<_>>();
        egui::ComboBox::from_id_salt("retained graphics")
            .width(ui.max_rect().width().min(275.))
            .selected_text(text(value).trim_start_matches("GraphicCollection."))
            .show_ui(ui, |ui| {
                if hits.is_empty() {
                    ui.label("No matching graphics");
                }
                for choice in hits {
                    ui.selectable_value(
                        value,
                        json!(choice),
                        choice.trim_start_matches("GraphicCollection."),
                    );
                }
            });
    });
    let selected = text(value);
    if !choices.iter().any(|c| c == selected) {
        ui.colored_label(
            ui.visuals().warn_fg_color,
            "Select an unambiguous named graphic captured in this project.",
        );
        return;
    }
    let id = ui.make_persistent_id("selected graphic");
    type Cached = (String, Option<egui::TextureHandle>);
    let old = ui.data_mut(|d| d.get_temp::<Cached>(id));
    let texture = if let Some((_, texture)) = old.filter(|(name, _)| name == selected) {
        texture
    } else {
        let texture = preview(doc, selected).ok().map(|pixels| {
            ui.ctx()
                .load_texture("Graphic preview", pixels, egui::TextureOptions::LINEAR)
        });
        ui.data_mut(|d| d.insert_temp(id, (selected.to_string(), texture.clone())));
        texture
    };
    if let Some(texture) = texture {
        ui.add(egui::Image::new(&texture).max_width(ui.available_width()));
    } else {
        ui.small("Preview unavailable.");
    }
    if let Some(path) = doc
        .graphics
        .get(selected.trim_start_matches("GraphicCollection."))
    {
        ui.small(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_named_captured_images_are_offered_and_rendered() {
        let mut doc = Document::default();
        for name in ["Valve", "graphic-1", "graphic-2", "Bad.Name", "Lost"] {
            let file = format!("graphics/{name}.svg");
            doc.graphics.insert(name.into(), file.clone());
            if name != "Lost" {
                doc.files.insert(file,b"<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='lime'/></svg>".to_vec());
            }
        }
        doc.manifest = json!({"contents":{"graphics":"graphics/index.json"}});
        doc.files.insert(
            "graphics/index.json".into(),
            json!({"graphics":[
                {"id":1,"name":null,"file":"graphics/graphic-1.svg"},
                {"id":2,"name":"graphic-2","file":"graphics/graphic-2.svg"},
                {"name":"Valve","file":"graphics/Valve.svg"}
            ]})
            .to_string()
            .into_bytes(),
        );
        assert_eq!(
            choices(&doc),
            ["GraphicCollection.Valve", "GraphicCollection.graphic-2"]
        );
        let image = preview(&doc, "GraphicCollection.Valve").unwrap();
        assert_eq!(image[(120, 68)], Color::GREEN);
        // The square image is centered without stretching across the full preview.
        assert_ne!(image[(3, 68)], Color::GREEN);
    }
}
