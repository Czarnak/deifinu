//! Numbered copies use the same checked batch as the CLI. The preview
//! displays the engine's exact substitutions and cumulative offsets.
use super::*;

const DEFAULT_COPIES: i64 = 9;
const MAX_INDEX: i64 = 999_999;
const MAX_PADDING: i64 = 6;
const MAX_COPIES: i64 = 50;

pub(super) fn operation(item: &Item<'_>) -> Value {
    let name = text(&item.node["name"]);
    // Keep at least one character as the prefix even for all-numeric names.
    let first = name.chars().next().map_or(0, char::len_utf8);
    let prefix = name
        .trim_end_matches(|c: char| c.is_ascii_digit())
        .len()
        .max(first);
    let digits = &name[prefix..];
    let (base, start, padding) = match digits.parse::<i64>() {
        Ok(n) if digits.len() <= MAX_PADDING as usize && n <= MAX_INDEX - DEFAULT_COPIES => {
            (&name[..prefix], n + 1, digits.len())
        }
        _ => (name, 1, 2),
    };
    let width = number(&item.node["geometry"]["width"])
        .unwrap_or_default()
        .ceil() as i64;
    let dx = if (1..=i32::MAX as i64 / MAX_COPIES - 12).contains(&width) {
        width + 12
    } else {
        80
    };
    json!({"op":"duplicateSeries","item":name,"layer":item.layer["name"],
        "namePattern":format!("{base}{{n}}"),"start":start,"count":DEFAULT_COPIES,
        "padding":padding,"dx":dx,"dy":0,"tagRules":[]})
}

fn pattern_valid(value: &Value) -> bool {
    text(value)
        .split_once("{n}")
        .is_some_and(|(a, b)| !a.contains(['{', '}']) && !b.contains(['{', '}']))
}

pub(crate) fn form(ui: &mut Ui, op: &mut Value) -> bool {
    section(ui, "Duplicate series");
    ui.strong(format!("{} · {}", text(&op["layer"]), text(&op["item"])));
    ui.label("Use {n} once per pattern. Each copy moves one step beyond the previous one.");
    let mut changed = false;
    egui::Grid::new("series settings")
        .spacing([18., 8.])
        .show(ui, |ui| {
            ui.label("Name pattern");
            if let Some(Value::String(name)) = op.get_mut("namePattern") {
                changed |= ui.text_edit_singleline(name).changed();
            }
            ui.end_row();
            for (key, label, min, max) in [
                ("start", "Start number", 0, MAX_INDEX),
                ("count", "Copies", 1, MAX_COPIES),
                ("padding", "Minimum digits", 0, MAX_PADDING),
                ("dx", "X step (px)", i32::MIN as i64, i32::MAX as i64),
                ("dy", "Y step (px)", i32::MIN as i64, i32::MAX as i64),
            ] {
                ui.label(label);
                let mut n = op[key].as_i64().unwrap_or(min);
                if ui
                    .add(
                        egui::DragValue::new(&mut n)
                            .range(min..=max)
                            .clamp_existing_to_range(false),
                    )
                    .changed()
                {
                    op[key] = json!(n);
                    changed = true;
                }
                ui.end_row();
            }
        });
    let count = op["count"].as_i64().unwrap_or_default();
    if op["start"]
        .as_i64()
        .unwrap_or_default()
        .saturating_add(count)
        > MAX_INDEX + 1
    {
        ui.colored_label(
            ui.visuals().error_fg_color,
            "The last copy number must be at most 999999.",
        );
    }
    let mut valid = pattern_valid(&op["namePattern"]);
    section(ui, "Tag rules");
    ui.small("Add one rule for each bound tag. Destination tags must exist on this device.");
    if let Some(rules) = op.get_mut("tagRules").and_then(Value::as_array_mut) {
        let mut remove = None;
        for (i, rule) in rules.iter_mut().enumerate() {
            ui.push_id(i, |ui| {
                ui.horizontal(|ui| {
                    for (key, hint) in [
                        ("from", "Source tag"),
                        ("pattern", "Replacement, e.g. Motor{n}Run"),
                    ] {
                        if let Some(Value::String(value)) = rule.get_mut(key) {
                            changed |= ui
                                .add(
                                    egui::TextEdit::singleline(value)
                                        .desired_width(200.)
                                        .hint_text(hint),
                                )
                                .changed();
                        }
                    }
                    if ui.button("Remove").clicked() {
                        remove = Some(i);
                    }
                });
            });
            valid &= pattern_valid(&rule["pattern"]);
        }
        if let Some(i) = remove {
            rules.remove(i);
            changed = true;
        }
        if ui.button("Add tag rule").clicked() {
            rules.push(json!({"from":"","pattern":""}));
            changed = true;
        }
    }
    if !valid {
        ui.colored_label(
            ui.visuals().error_fg_color,
            "Include exactly one {n} in every pattern.",
        );
    }
    ui.small("Check changes to preview each copy before applying it.");
    changed
}

pub(crate) fn preview(ui: &mut Ui, series: &Value) {
    let rows = array(series);
    if rows.is_empty() {
        return;
    }
    section(ui, "Series preview");
    egui::ScrollArea::both()
        .id_salt("series preview")
        .max_height(240.)
        .show(ui, |ui| {
            egui::Grid::new("series rows")
                .striped(true)
                .spacing([14., 8.])
                .show(ui, |ui| {
                    for label in ["Index", "Object", "ΔX", "ΔY", "Tags"] {
                        ui.strong(label);
                    }
                    ui.end_row();
                    for row in rows {
                        ui.monospace(deifinu::render::display(&row["index"]));
                        ui.vertical(|ui| {
                            ui.strong(text(&row["name"]));
                            for member in array(&row["children"]) {
                                ui.weak(text(member));
                            }
                        });
                        for key in ["dx", "dy"] {
                            ui.monospace(deifinu::render::display(&row[key]));
                        }
                        ui.vertical(|ui| {
                            let tags = array(&row["tags"]);
                            if tags.is_empty() {
                                ui.weak("None");
                            }
                            for tag in tags {
                                if tag["item"] != row["name"] {
                                    ui.strong(text(&tag["item"]));
                                }
                                ui.monospace(format!(
                                    "{} → {}",
                                    text(&tag["from"]),
                                    text(&tag["to"])
                                ));
                            }
                        });
                        ui.end_row();
                    }
                });
        });
}
