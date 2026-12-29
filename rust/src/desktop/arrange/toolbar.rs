use super::*;

enum Action {
    Edit(Vec<Value>),
    Apply(Vec<Value>),
    Copy,
    Paste(Option<String>),
    Delete,
    SelectAll,
    Clear,
}

fn button(ui: &mut Ui, label: &str, enabled: bool) -> bool {
    let clicked = ui.add_enabled(enabled, egui::Button::new(label)).clicked();
    if clicked {
        ui.close();
    }
    clicked
}

fn object_menu(ui: &mut Ui, screen: &Value, items: &[Item<'_>], paste: bool) -> Option<Action> {
    let one = items.first().filter(|_| items.len() == 1);
    let mut action = None;
    if button(ui, "Select all", true) {
        action = Some(Action::SelectAll);
    }
    if button(ui, "Clear selection", !items.is_empty()) {
        action = Some(Action::Clear);
    }
    ui.separator();
    for (label, kind) in [("Rename…", "renameItem"), ("Duplicate…", "copyItem")] {
        if button(ui, label, one.is_some())
            && let Some(item) = one
        {
            let mut op = item.operation(kind);
            op["name"] = if kind == "copyItem" {
                json!(next_name(
                    screen,
                    &format!("{}_Copy", text(&item.node["name"]))
                ))
            } else {
                item.node["name"].clone()
            };
            action = Some(Action::Edit(vec![op]));
        }
    }
    if button(ui, "Duplicate series…", one.is_some_and(Item::top_level))
        && let Some(item) = one
    {
        action = Some(Action::Edit(vec![series::operation(item)]));
    }
    if button(
        ui,
        "Copy",
        !items.is_empty() && items.iter().all(|i| i.covered || i.top_level()),
    ) {
        action = Some(Action::Copy);
    }
    if button(ui, "Paste", paste) {
        action = Some(Action::Paste(None));
    }
    if button(ui, "Delete…", !items.is_empty()) {
        action = Some(Action::Delete);
    }
    action
}

fn arrange_menu(ui: &mut Ui, scene: &Scene, screen: &Value, items: &[Item<'_>]) -> Option<Action> {
    let mut action = None;
    if let Some(first) = items.first()
        && items.len() > 1
    {
        ui.small(format!("Align to {}", text(&first.node["name"])));
        for (name, vertical, fraction) in [
            ("Left", false, 0.),
            ("Horizontal centers", false, 0.5),
            ("Right", false, 1.),
            ("Top", true, 0.),
            ("Vertical centers", true, 0.5),
            ("Bottom", true, 1.),
        ] {
            if button(ui, name, true) {
                action = Some(Action::Apply(alignment(scene, items, vertical, fraction)));
            }
        }
    } else {
        ui.small("Shift-click to select multiple objects.");
    }
    ui.separator();
    if let [item] = items {
        let last = array(&item.parent["children"]).len().saturating_sub(1);
        for (label, index) in [
            ("Bring to front", last),
            ("Bring forward", (item.position + 1).min(last)),
            ("Send backward", item.position.saturating_sub(1)),
            ("Send to back", 0),
        ] {
            if button(ui, label, index != item.position) {
                let mut op = item.operation("orderItem");
                op["index"] = json!(index);
                action = Some(Action::Apply(vec![op]));
            }
        }
        if item.group() && button(ui, "Ungroup", item.top_level()) {
            action = Some(Action::Apply(vec![item.operation("ungroupItem")]));
        }
    } else if items.len() > 1 {
        let can_group = groupable(items);
        if button(ui, "Group…", can_group) {
            let op = json!({"op":"groupItems","layer":items[0].layer["name"],"name":next_name(screen,"Group"),
                "items":items.iter().map(|item|&item.node["name"]).collect::<Vec<_>>()});
            action = Some(Action::Edit(vec![op]));
        }
        if !can_group {
            ui.small("Group adjacent basic objects on one layer.");
        }
    }
    action
}

fn layers_menu(ui: &mut Ui, screen: &Value, items: &[Item<'_>], paste: bool) -> Option<Action> {
    let mut action = None;
    let layers = array(&screen["root"]["children"]);
    for layer in layers.iter().filter(|l| l["kind"] == "layer") {
        let name = text(&layer["name"]);
        ui.menu_button(name, |ui| {
            let visible = &layer["properties"]["Visible"];
            let show = visible == false || text(visible).eq_ignore_ascii_case("false");
            if button(ui, if show { "Show layer" } else { "Hide layer" }, true) {
                action = Some(Action::Apply(vec![
                    json!({"op":"setLayerVisibility","layer":name,"visible":show}),
                ]));
            }
            if button(
                ui,
                "Move selection here",
                items.iter().all(Item::top_level) && items.iter().any(|i| i.layer["name"] != name),
            ) {
                action = Some(Action::Apply(
                    items
                        .iter()
                        .filter(|i| i.layer["name"] != name)
                        .map(|item| {
                            let mut op = item.operation("moveItemToLayer");
                            op["toLayer"] = json!(name);
                            op
                        })
                        .collect(),
                ));
            }
            if button(ui, "Paste here", paste) {
                action = Some(Action::Paste(Some(name.to_owned())));
            }
        });
    }
    ui.separator();
    let free = (0..32)
        .filter(|i| {
            !layers
                .iter()
                .any(|l| text(&l["name"]).eq_ignore_ascii_case(&format!("Layer_{i}")))
        })
        .collect::<Vec<_>>();
    ui.add_enabled_ui(!free.is_empty(), |ui| {
        ui.menu_button("New layer", |ui| {
            egui::ScrollArea::vertical()
                .max_height(240.)
                .show(ui, |ui| {
                    for index in free {
                        if button(ui, &format!("Layer_{index}"), true) {
                            action = Some(Action::Apply(vec![
                                json!({"op":"createLayer","index":index}),
                            ]));
                        }
                    }
                });
        });
    });
    action
}

impl Desk {
    pub(crate) fn arrange_toolbar(&mut self, ui: &mut Ui) {
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        let items = selected(screen, &self.arranged_indices());
        let paste = self.arrange.clipboard.as_ref().is_some_and(|clip| {
            self.project
                .as_ref()
                .is_some_and(|p| clip.usable(p, screen))
        });
        let mut action = None;
        ui.menu_button("Selection", |ui| {
            action = object_menu(ui, screen, &items, paste);
        });
        ui.menu_button("Arrange", |ui| {
            action = arrange_menu(ui, &self.scene, screen, &items);
        });
        ui.menu_button("Layers", |ui| {
            action = layers_menu(ui, screen, &items, paste);
        });
        ui.separator();
        ui.checkbox(&mut self.arrange.grid, "Grid");
        ui.add(
            egui::DragValue::new(&mut self.arrange.step)
                .range(1..=1000)
                .suffix(" px"),
        );
        ui.checkbox(&mut self.arrange.snapping, "Snap")
            .on_hover_text("Hold Alt to bypass snapping.");
        if let [item] = items.as_slice()
            && matches!(
                text(&item.node["objectType"]),
                "HmiLine" | "HmiPolygon" | "HmiPolyline"
            )
        {
            ui.checkbox(&mut self.arrange.points, "Edit points");
        }
        ui.separator();
        if items.len() > 1 {
            ui.label(format!("{} selected", items.len()));
        } else {
            ui.weak("Shift-click to add to selection");
        }
        match action {
            Some(Action::Edit(ops)) if !ops.is_empty() => self.edit_operations(ops),
            Some(Action::Apply(ops)) => self.draft_operations(ops),
            Some(Action::Copy) => {
                let result = self.arrange_copy();
                self.report(result);
            }
            Some(Action::Paste(target)) => self.arrange_paste(target.as_deref()),
            Some(Action::Delete) => self.arrange_delete(),
            Some(Action::SelectAll) => self.arrange_all(),
            Some(Action::Clear) => self.arrange_click(None, false),
            _ => {}
        }
    }
}
