//! Source links and instance metadata. Only navigate to addresses recorded
//! by the renderer. Raw references are for display, never filesystem access.
use super::*;
use deifinu::render::{child_definition, plate_values};

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

pub(super) fn heading(ui: &mut egui::Ui, desk: &Desk, s: &Inspection<'_>, actions: &mut Actions) {
    if !s.address.route.is_empty() {
        ui.horizontal_wrapped(|ui| {
            if ui
                .link(text(&desk.doc.screens[desk.screen]["name"]))
                .clicked()
            {
                actions.select = Some(root_address(&desk.doc.screens[desk.screen]["root"]));
            }
            for (i, step) in s.address.route.iter().enumerate() {
                let parent = Address {
                    route: s.address.route[..i].to_vec(),
                    id: step.item_id.clone(),
                };
                if let Some(host) = desk.scene.find(&parent) {
                    ui.weak("›");
                    if ui
                        .link(&host.name)
                        .on_hover_text(&step.target_path)
                        .clicked()
                    {
                        actions.select = Some(parent);
                    }
                }
            }
        });
    }
    let name = s.hit.map_or_else(|| text(&s.node["name"]), |h| &h.name);
    let kind = s
        .hit
        .map_or_else(|| text(&s.node["objectType"]), |h| &h.kind);
    ui.heading(if name.is_empty() { kind } else { name });
    ui.colored_label(muted(ui), format!("{kind} · ID {}", s.address.id));
    if let Some(hit) = s.hit {
        if !hit.operable {
            ui.weak("Interaction disabled");
        }
    } else {
        ui.weak("Source only");
    }
    if let Some(child) = s.content(&desk.scene) {
        if ui.button(format!("Inspect {}", child.name)).clicked() {
            actions.select = Some(child.address.clone());
        }
        if let Some(index) = desk.scene.screens.get(&child.address.route)
            && !desk.scripts.running()
            && ui.button("Open screen").clicked()
        {
            actions.screen = Some(*index);
        }
    }
    if !s.address.route.is_empty() {
        if let Owner::Screen(index, _) = s.owner {
            if !desk.scripts.running()
                && desk.scene.screens.contains_key(&s.address.route)
                && ui.button("Open owning screen").clicked()
            {
                actions.screen = Some(index);
            }
        } else {
            ui.small("Compiled faceplate · Read only");
        }
    }
}

pub(super) fn bindings(ui: &mut egui::Ui, desk: &Desk, s: &Inspection<'_>, actions: &mut Actions) {
    if matches!(s.owner, Owner::Definition(..)) {
        if let Some(bindings) = s.node.get("dynamics").filter(|v| !v.is_null()) {
            ui.collapsing("Compiled bindings", |ui| {
                ui.monospace(pretty(bindings));
            });
        }
        return;
    }
    let Some(bindings) = s.node["properties"]["Dynamics"]
        .as_object()
        .filter(|v| !v.is_empty())
    else {
        return;
    };
    section(ui, "Bindings");
    for (key, binding) in bindings {
        ui.push_id(key, |ui| {
            let tag = text(&binding["Tag"]);
            let property = binding["Property"]
                .as_str()
                .filter(|v| !v.is_empty())
                .unwrap_or(key)
                .trim_start_matches('.');
            ui.strong(property);
            if let Some(value) = desk.tags.get(tag) {
                ui.horizontal_wrapped(|ui| {
                    if ui.link(tag).on_hover_text("Show simulated tag").clicked() {
                        actions.tag = Some(tag.to_owned());
                    }
                    ui.monospace(display(value));
                });
                if s.can_write(key, binding)
                    && desk
                        .writable(&s.address)
                        .is_some_and(|target| target.name == tag)
                {
                    let mut value = value.clone();
                    if tag_input(ui, &mut value) {
                        actions.write = Some((tag.to_owned(), value));
                    }
                }
            } else if !tag.is_empty() {
                ui.label(format!("{tag} · Not available"));
            }
            ui.colored_label(
                accent(ui),
                format!("Value   {}", display(&s.props[property])),
            );
            ui.collapsing("Binding details", |ui| {
                ui.monospace(pretty(binding));
            });
        });
    }
    ui.separator();
}

fn values(ui: &mut egui::Ui, desk: &Desk, route: &Route, actions: &mut Actions) {
    let Some((window, index)) = desk
        .scene
        .screens
        .iter()
        .filter(|(candidate, _)| route.starts_with(candidate))
        .max_by_key(|(r, _)| r.len())
    else {
        return;
    };
    let Some(screen) = desk
        .scripts
        .overlays
        .screens
        .get(window)
        .or_else(|| desk.scripts.preview.as_ref().filter(|_| window.is_empty()))
        .or_else(|| desk.doc.screens.get(*index))
    else {
        return;
    };
    if let Some(data) = plate_values(&desk.doc, screen, route, &desk.tags, &desk.scripts.overlays) {
        if !data.tags.is_empty()
            && !desk.scripts.running()
            && desk.edit.is_none()
            && ui.button("Edit local inputs…").clicked()
        {
            actions.local_inputs = Some(route.clone());
        }
        for (label, values) in [
            ("Interface values", data.properties),
            ("Local tags", data.tags),
        ] {
            if values.is_empty() {
                continue;
            }
            ui.collapsing(format!("{label} ({})", values.len()), |ui| {
                for (key, value) in values {
                    ui.horizontal_wrapped(|ui| {
                        ui.colored_label(muted(ui), key);
                        ui.monospace(display(&value));
                    });
                }
            });
        }
    }
}

fn definition(
    ui: &mut egui::Ui,
    desk: &Desk,
    path: &str,
    def: &Value,
    route: Option<&Route>,
    actions: &mut Actions,
) {
    ui.strong(format!("{} {}", text(&def["type"]), text(&def["version"])));
    ui.label(path);
    if let Some(hash) = array(&desk.doc.manifest["contents"]["faceplates"])
        .iter()
        .find(|r| r["path"] == path)
        .and_then(|r| r["contentHash"].as_str())
    {
        ui.collapsing("Content hash", |ui| {
            ui.monospace(hash);
        });
    }
    if let Some(route) = route {
        values(ui, desk, route, actions);
    }
    for (key, label) in [
        ("interface", "Interface"),
        ("interfaceEvents", "Interface events"),
        ("screenItems", "Screen items"),
        ("localTags", "Tag definitions"),
        ("scriptModules", "Script modules"),
    ] {
        let entries = array(&def[key]);
        if entries.is_empty() {
            continue;
        }
        ui.collapsing(format!("{label} ({})", entries.len()), |ui| {
            for (i, member) in entries.iter().enumerate() {
                let name = ["name", "type", "$type"]
                    .into_iter()
                    .find_map(|k| member[k].as_str().filter(|s| !s.is_empty()))
                    .unwrap_or("Member");
                ui.push_id(i, |ui| {
                    ui.collapsing(name, |ui| {
                        if key == "screenItems"
                            && let Some(route) = route
                        {
                            let mut id = display(&member["elementId"]);
                            if id.is_empty() {
                                id = format!("item-{i}");
                            }
                            let address = Address {
                                route: route.clone(),
                                id,
                            };
                            if desk.scene.find(&address).is_some()
                                && ui.button("Inspect item").clicked()
                            {
                                actions.select = Some(address);
                            }
                        }
                        ui.monospace(pretty(member));
                    });
                });
            }
        });
    }
    if ui.button("View definition").clicked() {
        actions.details = Some(("Retained faceplate definition".into(), pretty(def)));
    }
}

pub(super) fn source(ui: &mut egui::Ui, desk: &Desk, s: &Inspection<'_>, actions: &mut Actions) {
    section(ui, "Source");
    match s.owner {
        Owner::Screen(_, screen) => {
            let path = text(&screen["sourcePath"]);
            ui.label(path);
            if let Some(bytes) = desk.doc.files.get(&format!("source/{path}"))
                && ui.button("View YAML").clicked()
            {
                actions.details = Some((
                    "Retained screen source".into(),
                    String::from_utf8_lossy(bytes).into_owned(),
                ));
            }
        }
        Owner::Definition(path, def) => {
            definition(ui, desk, path, def, Some(&s.address.route), actions)
        }
    }
    if s.node["objectType"] != "HmiFaceplateContainer" && s.node["type"] != "HmiFaceplateContainer"
    {
        return;
    }
    section(ui, "Placed faceplate");
    ui.label(text(&s.node["properties"]["ContainedType"]));
    let path = match s.owner {
        Owner::Definition(path, _) => child_definition(&desk.doc, path, s.node),
        Owner::Screen(..) => {
            let pin = &s.node["faceplate"];
            if let Some(status) = pin["status"].as_str() {
                ui.label(status);
            }
            pin["path"].as_str().filter(|_| pin["status"] == "resolved")
        }
    };
    if let Some(path) = path
        && let Some(def) = desk.doc.definitions.get(path)
    {
        let route = s.content(&desk.scene).map(|child| &child.address.route);
        ui.push_id("child", |ui| {
            definition(ui, desk, path, def, route, actions)
        });
    } else {
        ui.weak("No resolved definition for this placement.");
        if let Some(pin) = s.node.get("faceplate") {
            ui.collapsing("Resolution details", |ui| {
                ui.monospace(pretty(pin));
            });
        }
    }
}
