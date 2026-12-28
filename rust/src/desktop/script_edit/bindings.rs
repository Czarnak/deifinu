//! Guided tag, converter and resource list bindings. Retargeting a direct
//! binding is deliberately separate so a converter is never dropped silently.
use super::*;
use choices::{Choices, Tag};
use std::sync::Arc;

mod choices;
#[cfg(test)]
mod tests;

fn modes(kind: &str, key: &str, field: &str) -> &'static [&'static str] {
    match (kind, key) {
        ("HmiGraphicView", "Graphic") => &["graphicList"],
        ("HmiSymbolicIOField", "ProcessValue") => &["tag", "textList"],
        ("HmiIOField", "ProcessValue") | ("HmiToggleSwitch", "IsAlternateState") => &["tag"],
        (_, "Visible" | "Enabled") if field == "boolean" => &["tag", "bit"],
        _ if field == "color" => &["range", "bit"],
        _ => &[],
    }
}

fn label(mode: &str) -> &'static str {
    match mode {
        "tag" => "Direct tag",
        "bit" => "Single bit",
        "range" => "Value ranges",
        "textList" => "Text list",
        "graphicList" => "Graphic list",
        _ => "Retarget only",
    }
}

fn available(item: &Value, key: &str, field: &str) -> Vec<&'static str> {
    let values = modes(text(&item["objectType"]), key, field);
    let dynamics = &item["properties"]["Dynamics"];
    if !dynamics.is_null() && !dynamics.is_object() {
        return vec![];
    }
    let mut existing = dynamics
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, d)| *k == key || d["Property"] == key);
    let Some((_, node)) = existing.next() else {
        return values.to_vec();
    };
    if existing.next().is_some() || node.get("Property").is_some_and(|p| p != key) {
        return vec![];
    }
    if node["ObjectType"] == "HmiResourceListDynamic" {
        return values
            .iter()
            .copied()
            .filter(|v| *v == "graphicList")
            .collect();
    }
    if node["ObjectType"] != "HmiTagDynamic"
        || node
            .get("Indirect")
            .is_some_and(|v| v != false && v != "False" && v != "false")
    {
        return vec![];
    }
    let mut choices = Vec::new();
    if node["Tag"].is_string() {
        choices.push("retarget");
    }
    if node
        .get("Direction")
        .is_none_or(|d| matches!(text(d), "toTag" | "fromTag" | "biDirectional"))
    {
        choices.extend(values.iter().filter(|v| **v != "graphicList"));
    }
    choices
}

fn start(item: &Value, key: &str, mode: &str) -> Value {
    if mode == "retarget" {
        return binding_op(item, key);
    }
    let value = &item["properties"][key];
    let color = deifinu::render::argb(value)
        .map(|v| format!("#{:08x}", v.rotate_left(8)))
        .unwrap_or_else(|| "#ffffff".into());
    let binding = match mode {
        "bit" if matches!(key, "Visible" | "Enabled") => {
            let fallback = value == true || text(value).eq_ignore_ascii_case("true");
            json!({"kind":"bit","tag":"","bit":0,"off":false,"on":true,"fallback":fallback})
        }
        "bit" => json!({"kind":"bit","tag":"","bit":0,"off":color,"on":"#00a000","fallback":color}),
        "range" => json!({"kind":"range","tag":"","inputType":"DInt","fallback":color,
            "rows":[{"from":0,"to":1,"value":color}]}),
        "textList" | "graphicList" => json!({"kind":mode,"tag":"","list":""}),
        _ => json!({"kind":"tag","tag":""}),
    };
    json!({"op":"setItemBinding","item":item["name"],"property":key,"binding":binding})
}

pub(super) fn menu(ui: &mut egui::Ui, item: &Value, info: &Value) -> Option<Value> {
    let mut keys = array(&info["properties"])
        .iter()
        .filter_map(|p| {
            let [Value::String(key)] = array(&p["vciPath"]) else {
                return None;
            };
            let modes = available(item, key, text(&p["kind"]));
            (!modes.is_empty()).then_some((key, modes))
        })
        .peekable();
    keys.peek()?;
    let mut op = None;
    ui.menu_button("Tag and list bindings", |ui| {
        for (key, modes) in keys {
            ui.menu_button(key, |ui| {
                if let Some(binding) = dynamic(item, key) {
                    ui.label(format!("Current tag · {}", text(&binding["Tag"])));
                    if modes.contains(&"retarget") {
                        ui.small("Only Retarget keeps the existing mapping.");
                    } else {
                        ui.small("This replaces the current list binding.");
                    }
                }
                for mode in modes {
                    if ui.button(format!("{}…", label(mode))).clicked() {
                        op = Some(start(item, key, mode));
                        ui.close();
                    }
                }
            });
        }
    });
    op
}

fn choose_tag(binding: &mut Value, mode: &str, tag: &Tag) {
    binding["tag"] = json!(tag.name);
    if mode == "range"
        && let Some(input) = tag.range_input()
    {
        binding["inputType"] = json!(input);
    }
}

fn select<'a>(
    ui: &mut egui::Ui,
    binding: &mut Value,
    mode: &str,
    key: &str,
    choices: &'a Choices,
) -> Option<&'a Tag> {
    let eligible = choices
        .tags
        .iter()
        .filter(|tag| tag.usable(mode, key))
        .collect::<Vec<_>>();
    if mode == "retarget"
        && let Some(tag) = binding.get_mut("tag")
    {
        ui.horizontal(|ui| input(ui, tag, "New tag"));
    }
    if eligible.is_empty() {
        ui.small(if choices.limited {
            "The captured tag inventory exceeds the selector limit."
        } else {
            "No compatible tags captured for this HMI device."
        });
        return None;
    }
    let title = match text(&binding["tag"]) {
        "" => "Choose a tag…",
        name => name,
    };
    egui::ComboBox::from_label("Device tag")
        .selected_text(title)
        .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
        .width(310.)
        .show_ui(ui, |ui| {
            let id = ui.scope_id().with("tag search");
            let mut query = ui.data(|d| d.get_temp::<String>(id)).unwrap_or_default();
            if ui
                .add(egui::TextEdit::singleline(&mut query).hint_text("Filter tags"))
                .changed()
            {
                ui.data_mut(|d| d.insert_temp(id, query.clone()));
            }
            let query = query.trim().to_lowercase();
            let hits = eligible
                .iter()
                .filter(|t| query.is_empty() || t.name.to_lowercase().contains(&query))
                .collect::<Vec<_>>();
            let row = ui
                .text_style_height(&egui::TextStyle::Button)
                .max(ui.spacing().interact_size.y);
            egui::ScrollArea::vertical().max_height(240.).show_rows(
                ui,
                row,
                hits.len(),
                |ui, range| {
                    for i in range {
                        let tag = hits[i];
                        let label = format!("{} · {}", tag.name, tag.kind);
                        if ui
                            .selectable_label(binding["tag"] == tag.name.as_str(), label)
                            .clicked()
                        {
                            choose_tag(binding, mode, tag);
                            ui.close();
                        }
                    }
                },
            );
        });
    let selected = eligible
        .into_iter()
        .find(|t| t.name.eq_ignore_ascii_case(text(&binding["tag"])));
    if let Some(tag) = selected {
        ui.small(format!("Captured type · {}", tag.kind));
    } else if !text(&binding["tag"]).is_empty() {
        ui.colored_label(
            ui.visuals().warn_fg_color,
            "Choose a unique, compatible tag on this device.",
        );
    }
    selected
}

fn bit(ui: &mut egui::Ui, binding: &mut Value, tag: Option<&Tag>) {
    let last = tag.map_or(63, |t| t.width().saturating_sub(1));
    ui.horizontal(|ui| {
        ui.label(format!("Bit index (0–{last})"));
        if let Some(mut bit) = binding["bit"].as_u64() {
            if ui
                .add(
                    egui::DragValue::new(&mut bit)
                        .range(0..=u64::from(last))
                        .clamp_existing_to_range(false),
                )
                .changed()
            {
                binding["bit"] = json!(bit);
            }
            if bit > u64::from(last) {
                ui.colored_label(ui.visuals().warn_fg_color, "Outside the tag width.");
            }
        }
    });
    for (field, title) in [
        ("off", "When clear"),
        ("on", "When set"),
        ("fallback", "Fallback"),
    ] {
        if let Some(output) = binding.get_mut(field) {
            if let Value::Bool(v) = output {
                ui.checkbox(v, title);
            } else {
                ui.label(title);
                properties::color_field(ui, output);
            }
        }
    }
}

fn list(ui: &mut egui::Ui, binding: &mut Value, tag: Option<&Tag>, choices: &Choices) {
    if choices.lists_for(tag).next().is_none() {
        ui.label(if choices.lists.is_empty() {
            "No named lists of this type were captured."
        } else {
            "These lists require an integer or Boolean tag."
        });
        return;
    }
    let selected = text(&binding["list"]);
    let valid = choices.lists_for(tag).any(|(name, _)| name == selected);
    if !valid && !selected.is_empty() {
        ui.colored_label(
            ui.visuals().warn_fg_color,
            "Choose a list compatible with this tag.",
        );
    }
    egui::ComboBox::from_label("Named list")
        .width(300.)
        .selected_text(if valid { selected } else { "Choose a list…" })
        .show_ui(ui, |ui| {
            for (name, mode) in choices.lists_for(tag) {
                ui.selectable_value(
                    &mut binding["list"],
                    json!(name),
                    format!("{} · {mode}", name.trim_start_matches("@Default.")),
                );
            }
        });
}

fn bounds(rows: &[Value], integer: bool) -> Option<f64> {
    let mut ranges = rows
        .iter()
        .map(|row| {
            let from = row["from"].as_f64()?;
            let to = row["to"].as_f64()?;
            if from > to
                || integer
                    && [from, to].iter().any(|v| {
                        v.fract() != 0.0 || !(i32::MIN as f64..=i32::MAX as f64).contains(v)
                    })
            {
                return None;
            }
            Some((from, to))
        })
        .collect::<Option<Vec<_>>>()?;
    ranges.sort_by(|a, b| a.0.total_cmp(&b.0));
    if ranges.windows(2).any(|w| w[0].1 >= w[1].0) {
        return None;
    }
    Some(ranges.last()?.1)
}

fn ranges(ui: &mut egui::Ui, binding: &mut Value, tag: Option<&Tag>) {
    let input = text(&binding["inputType"]);
    let integer = input == "DInt";
    ui.strong(format!("Inclusive ranges · {input}"));
    if tag
        .and_then(Tag::range_input)
        .is_some_and(|kind| kind != input)
    {
        ui.small("Reselect this tag to match its input type.");
    }
    let fallback = binding["fallback"].clone();
    let Some(rows) = binding.get_mut("rows").and_then(Value::as_array_mut) else {
        ui.label("Supply range rows in the advanced batch.");
        return;
    };
    let mut remove = None;
    let multiple = rows.len() > 1;
    for (index, row) in rows.iter_mut().enumerate() {
        ui.push_id(index, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.label(format!("Range {}", index + 1));
                for (key, title) in [("from", "From"), ("to", "To")] {
                    ui.label(title);
                    if let Some(mut n) = row[key].as_f64() {
                        let mut field = egui::DragValue::new(&mut n).speed(0.1);
                        if integer {
                            field = field
                                .range(i32::MIN as f64..=i32::MAX as f64)
                                .fixed_decimals(0)
                                .speed(1.);
                        }
                        if ui.add(field.clamp_existing_to_range(false)).changed() && n.is_finite() {
                            row[key] = if integer { json!(n as i32) } else { json!(n) };
                        }
                    }
                }
                if multiple && ui.button("Remove").clicked() {
                    remove = Some(index);
                }
            });
            if let Some(output) = row.get_mut("value") {
                properties::color_field(ui, output);
            }
        });
    }
    if let Some(index) = remove {
        rows.remove(index);
    }
    let top = bounds(rows, integer);
    if top.is_none() {
        ui.colored_label(ui.visuals().warn_fg_color,"Use ascending bounds for each row and keep ranges from overlapping, including endpoints.");
    }
    if ui.button("Add range").clicked() {
        let start = top.map_or(0., |end| end + 1.);
        let from = if integer {
            json!(start as i32)
        } else {
            json!(start)
        };
        rows.push(json!({"from":from,"to":from,"value":fallback}));
    }
    if let Some(output) = binding.get_mut("fallback") {
        ui.label("Fallback color");
        properties::color_field(ui, output);
    }
}

pub(super) fn fields(ui: &mut egui::Ui, op: &mut Value, doc: &Document, screen: Option<&Value>) {
    let key = text(&op["property"]).to_owned();
    let (binding, mode) = if op["op"] == "bindTag" {
        section(ui, "Retarget only");
        ui.label("Keep the existing converter and direction.");
        (op, "retarget".to_owned())
    } else {
        let Some(binding) = op.get_mut("binding").filter(|b| b.is_object()) else {
            ui.label("Supply a binding in the advanced batch.");
            return;
        };
        let mode = text(&binding["kind"]).to_owned();
        if !matches!(
            mode.as_str(),
            "bit" | "tag" | "range" | "textList" | "graphicList"
        ) {
            ui.label("Edit this binding in the advanced batch.");
            return;
        }
        section(ui, label(&mode));
        (binding, mode)
    };
    // Each modal has a fresh ID. Resolve the inventory once for that draft
    // and screen, including resources staged during previous project edits.
    let id = ui.scope_id().with((
        "binding choices",
        screen.map(|s| text(&s["sourcePath"])),
        &mode,
    ));
    // Keep at most one project inventory in UI memory, regardless of how
    // many times the user opens a new binding editor.
    let slot = egui::Id::unique("active binding choices");
    let choices = ui
        .data(|d| d.get_temp::<(egui::Id, Arc<Choices>)>(slot))
        .filter(|(key, _)| *key == id)
        .map(|(_, choices)| choices)
        .unwrap_or_else(|| {
            let choices = Arc::new(Choices::new(doc, screen, &mode));
            ui.data_mut(|d| d.insert_temp(slot, (id, choices.clone())));
            choices
        });
    let tag = select(ui, binding, &mode, &key, &choices);
    match mode.as_str() {
        "range" => ranges(ui, binding, tag),
        "bit" => bit(ui, binding, tag),
        "textList" | "graphicList" => list(ui, binding, tag, &choices),
        _ => (),
    }
}
