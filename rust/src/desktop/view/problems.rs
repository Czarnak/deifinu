//! Jump only to items in the current snapshot. Never infer a source from
//! diagnostic text or open a filesystem path supplied by a diagnostic.
use super::*;
use deifinu::render::Hit;

const MAX_PREVIEW: usize = 1024 * 1024;

pub(super) enum Jump {
    Project(usize),
    Layout(u64, usize),
    Source(String),
}

fn inspectable(desk: &Desk) -> bool {
    !desk.scripts.operating() && desk.edit.is_none() && !desk.workspace_modal()
}

// Project checks report an item name and no placement. Two matching objects
// or a duplicate ID should open the screen without choosing a wrong object.
fn project_address(screen: &Value, issue: &Value) -> Option<Address> {
    let item = issue["item"].as_str().filter(|s| !s.is_empty())?;
    let mut pending = vec![&screen["root"]];
    let mut found = None;
    let mut ids = BTreeMap::new();
    while let Some(node) = pending.pop() {
        let id = text(&node["id"]);
        *ids.entry(id).or_insert(0) += 1;
        if node["name"] == item
            && node["kind"] != "layer"
            && !std::ptr::eq(node, &screen["root"])
            && found.replace(id).is_some()
        {
            return None;
        }
        pending.extend(array(&node["children"]));
    }
    let id = found?;
    (!id.is_empty() && ids[id] == 1).then(|| Address {
        route: vec![],
        id: id.to_owned(),
    })
}

impl Jump {
    pub(super) fn follow(self, desk: &mut Desk, issues: &[Value]) -> bool {
        if let Self::Source(path) = self {
            if let Some(data) = desk
                .doc
                .files
                .get(&path)
                .filter(|data| data.len() <= MAX_PREVIEW)
            {
                desk.details = Some((path, String::from_utf8_lossy(data).into_owned()));
            }
            return false;
        }
        if !inspectable(desk) {
            return false;
        }
        let address = match self {
            Self::Project(i) => {
                let Some(issue) = issues.get(i) else {
                    return false;
                };
                let Ok(index) = desk.doc.screen(text(&issue["screen"])) else {
                    return false;
                };
                let address = project_address(&desk.doc.screens[index], issue);
                if index != desk.screen {
                    desk.switch_screen(index);
                }
                address
            }
            Self::Layout(revision, i) => {
                if desk.scene_dirty
                    || desk.scene_revision != revision
                    || desk.doc.screens.get(desk.screen).is_none()
                {
                    return false;
                }
                let Some((_, _, Some(hit))) = desk.scene.layout_issues().nth(i) else {
                    return false;
                };
                Some(hit.address.clone())
            }
            Self::Source(_) => unreachable!(),
        };
        desk.toolbox.cancel();
        desk.view.compact = false;
        desk.view.hide_inspector = false;
        desk.show_tags = false;
        desk.zoom = None;
        desk.query.clear();
        if let Some(target) = address {
            desk.select_address(target);
        } else {
            desk.arrange.clear_selection();
            desk.selected = None;
            desk.inspected = None;
        }
        true
    }
}

fn source(doc: &Document, index: usize, address: Option<&Address>) -> Option<String> {
    // Resolve only the retained root or a concrete scene route. Compiled
    // children link to their own definition, never to the host's YAML.
    let path = if let Some(step) = address.and_then(|a| a.route.last()) {
        if doc.definitions.contains_key(&step.target_path) {
            return Some(step.target_path.clone());
        }
        &step.target_path
    } else {
        doc.screens.get(index)?["sourcePath"].as_str()?
    };
    Some(format!("source/{path}"))
}

fn label(hit: &Hit) -> String {
    let caption = if hit.name.is_empty() {
        &hit.address.id
    } else {
        &hit.name
    };
    hit.address
        .route
        .iter()
        .map(|s| s.item_id.as_str())
        .chain(std::iter::once(caption.as_str()))
        .map(|s| s.chars().take(80).collect::<String>())
        .collect::<Vec<_>>()
        .join(" › ")
}

fn source_button(ui: &mut egui::Ui, doc: &Document, path: Option<String>, jump: &mut Option<Jump>) {
    let Some(path) = path else { return };
    let Some(data) = doc.files.get(&path) else {
        return;
    };
    if ui
        .add_enabled(data.len() <= MAX_PREVIEW, egui::Link::new("View source"))
        .on_hover_text(&path)
        .on_disabled_hover_text("Read-only previews are limited to 1 MiB.")
        .clicked()
    {
        *jump = Some(Jump::Source(path));
    }
}

pub(super) fn show(ui: &mut egui::Ui, desk: &Desk, info: &mut Info, query: &str) -> Option<Jump> {
    ui.horizontal_wrapped(|ui| {
        for (level, label) in [
            ("", "All"),
            ("error", "Errors"),
            ("warning", "Warnings"),
            ("info", "Info"),
        ] {
            ui.selectable_value(&mut info.severity, level, label);
        }
    });
    let enabled = inspectable(desk);
    if !enabled {
        ui.weak("Return to Inspect or Edit and close open editors to locate objects.");
    }
    let mut jump = None;
    let mut visible = 0;
    let matches = |level: &str| info.severity.is_empty() || info.severity == level;
    for (i, issue) in info.issues.iter().enumerate() {
        let severity = text(&issue["severity"]);
        if !matches(severity)
            || (!query.is_empty() && !issue.to_string().to_lowercase().contains(query))
        {
            continue;
        }
        visible += 1;
        ui.push_id(("project issue", i), |ui| {
            let place = ["screen", "item", "property"]
                .iter()
                .filter_map(|k| issue[*k].as_str())
                .collect::<Vec<_>>()
                .join(" / ");
            ui.horizontal_wrapped(|ui| {
                ui.strong(severity);
                ui.monospace(text(&issue["code"]));
                if let Some(index) = issue["screen"]
                    .as_str()
                    .and_then(|name| desk.doc.screen(name).ok())
                {
                    if ui
                        .add_enabled(enabled, egui::Link::new(format!("Inspect {place}")))
                        .clicked()
                    {
                        jump = Some(Jump::Project(i));
                    }
                    source_button(ui, &desk.doc, source(&desk.doc, index, None), &mut jump);
                } else if !place.is_empty() {
                    ui.weak(place);
                }
            });
            ui.label(text(&issue["message"]));
            if let Some(hint) = issue["suggestion"].as_str() {
                ui.weak(hint);
            }
            ui.separator();
        });
    }
    if matches("warning") {
        for message in &desk.doc.warnings {
            if !query.is_empty() && !message.to_lowercase().contains(query) {
                continue;
            }
            visible += 1;
            ui.strong("Bundle · warning");
            ui.label(message);
            ui.separator();
        }
    }
    for (i, (message, severity, hit)) in desk.scene.layout_issues().enumerate() {
        if !matches(severity) {
            continue;
        }
        let location = hit.map(label).unwrap_or_default();
        if !query.is_empty()
            && !message.to_lowercase().contains(query)
            && !location.to_lowercase().contains(query)
        {
            continue;
        }
        visible += 1;
        ui.push_id(("layout issue", i), |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.strong(format!("Layout · {severity}"));
                if let Some(hit) = hit {
                    if ui
                        .add_enabled(
                            enabled && !desk.scene_dirty,
                            egui::Link::new(format!("Inspect {location}")),
                        )
                        .clicked()
                    {
                        jump = Some(Jump::Layout(desk.scene_revision, i));
                    }
                    source_button(
                        ui,
                        &desk.doc,
                        source(&desk.doc, desk.screen, Some(&hit.address)),
                        &mut jump,
                    );
                }
            });
            ui.label(message);
            ui.separator();
        });
    }
    if visible == 0 {
        ui.weak(
            if info.issues.is_empty()
                && desk.doc.warnings.is_empty()
                && desk.scene.problems.is_empty()
            {
                "No project, bundle or current layout issues."
            } else {
                "No matching issues."
            },
        );
    }
    ui.weak("Script diagnostics are available from the script toolbar and editor.");
    jump
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn layout_navigation_inspects_the_offending_instance_and_uses_retained_source() -> Result<()> {
        let mut desk = Desk::default();
        desk.script_demo()?;
        let path = "faceplates/BitToggle/1.0/definition.json";
        desk.doc.definitions.get_mut(path).unwrap()["screenItems"][0]["properties"]["Graphic"] =
            json!("GraphicCollection.Unknown");
        desk.refresh_scene()?;
        let (index, (_, severity, hit)) = desk
            .scene
            .layout_issues()
            .enumerate()
            .find(|(_, (_, _, target))| target.is_some_and(|h| label(h).contains("toggle-right")))
            .unwrap();
        assert_eq!(severity, "error");
        let target = hit.unwrap().address.clone();
        let file = source(&desk.doc, desk.screen, Some(&target)).unwrap();
        assert_eq!(file, path);
        assert!(!Jump::Source(file).follow(&mut desk, &[]));
        let (title, details) = desk.details.take().unwrap();
        assert_eq!(title, path);
        assert_eq!(details.as_bytes(), desk.doc.files[path]);
        let revision = desk.scene_revision;
        let tags = desk.tags.clone();
        desk.view.hide_inspector = true;
        desk.view.compact = true;
        assert!(Jump::Layout(revision, index).follow(&mut desk, &[]));
        assert_eq!(desk.inspected.as_ref(), Some(&target));
        assert!(!desk.view.compact && !desk.view.hide_inspector);
        assert_eq!(
            nodes(&desk.doc.screens[desk.screen])[desk.selected.unwrap()]["id"],
            "toggle-right"
        );
        assert!(!desk.scripts.running());
        assert_eq!(desk.tags, tags);
        desk.invalidate();
        assert!(!Jump::Layout(revision, index).follow(&mut desk, &[]));
        desk.refresh_scene()?;
        assert!(!Jump::Layout(revision, index).follow(&mut desk, &[]));
        Ok(())
    }

    #[test]
    fn project_navigation_requires_unique_screen_object_and_id() -> Result<()> {
        let mut desk = Desk::default();
        desk.example()?;
        let issue = json!({"severity":"error","screen":"Detail","item":"Track","property":"Width"});
        let issues = [issue];
        let index = desk.doc.screen("Detail")?;
        assert_ne!(desk.screen, index);
        assert!(Jump::Project(0).follow(&mut desk, &issues));
        assert_eq!(desk.screen, index);
        let selected = nodes(&desk.doc.screens[index])[desk.selected.unwrap()];
        assert_eq!(selected["name"], "Track");
        let mut item = selected.clone();
        item["id"] = json!("another");
        let file = source(&desk.doc, index, None).unwrap();
        assert!(file.ends_with("/Detail.screen.hmi.yml"));
        assert!(!Jump::Source(file.clone()).follow(&mut desk, &issues));
        assert_eq!(
            desk.details.take().unwrap().1.as_bytes(),
            desk.doc.files[&file]
        );
        desk.doc.screens[index]["root"]["children"][0]["children"]
            .as_array_mut()
            .unwrap()
            .push(item);
        assert!(Jump::Project(0).follow(&mut desk, &issues));
        assert!(desk.selected.is_none() && desk.inspected.is_none());
        let target = &mut desk.doc.screens[index];
        let children = target["root"]["children"][0]["children"]
            .as_array_mut()
            .unwrap();
        let id = children.iter().find(|x| x["name"] == "Track").unwrap()["id"].clone();
        *children.last_mut().unwrap() = json!({"id":id,"name":"Other"});
        assert!(project_address(target, &issues[0]).is_none());
        desk.doc.screens.push(desk.doc.screens[index].clone());
        assert!(!Jump::Project(0).follow(&mut desk, &issues));
        Ok(())
    }

    #[test]
    fn preview_never_reads_an_external_or_oversized_file() -> Result<()> {
        let mut desk = Desk::default();
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("outside.js");
        std::fs::write(&path, "external")?;
        assert!(!Jump::Source(path.to_string_lossy().to_string()).follow(&mut desk, &[]));
        desk.doc
            .files
            .insert("big".into(), vec![0; MAX_PREVIEW + 1]);
        assert!(!Jump::Source("big".into()).follow(&mut desk, &[]));
        assert!(desk.details.is_none());
        Ok(())
    }
}
