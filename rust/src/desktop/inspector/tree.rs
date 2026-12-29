//! The tree and canvas share instance addresses. Keep source-only objects in
//! the navigator even when a hidden layer or a missing renderer omits them.
use super::*;
use std::borrow::Cow;
use std::collections::HashMap;

#[derive(Clone, Default)]
struct TreeState {
    expanded: HashMap<Address, bool>,
    last: Option<Address>,
}

struct Row<'a> {
    address: Cow<'a, Address>,
    name: &'a str,
    kind: &'a str,
    depth: usize,
    expanded: Option<bool>,
    source_only: bool,
    ambiguous: bool,
}

fn matches(query: &str, name: &str, kind: &str) -> bool {
    query.is_empty() || name.to_lowercase().contains(query) || kind.to_lowercase().contains(query)
}

fn rows<'a>(
    desk: &'a Desk,
    screen: &'a Value,
    query: &str,
    state: &mut TreeState,
    reveal: Option<&Address>,
) -> Vec<Row<'a>> {
    let scene = &desk.scene;
    let editing = desk.editing();
    let mut positions = HashMap::with_capacity(scene.items.len());
    for (index, hit) in scene.items.iter().enumerate() {
        positions
            .entry(&hit.address)
            .and_modify(|p| *p = None)
            .or_insert(Some(index));
    }
    let mut parents = vec![None; scene.items.len()];
    let mut branch = vec![false; scene.items.len()];
    let mut include = vec![false; scene.items.len()];
    // The render traversal emits parents first. A malformed parent reference
    // must not introduce a cycle or attach a duplicate to the wrong instance.
    for (i, hit) in scene.items.iter().enumerate() {
        // Edit shows what belongs to this screen, even during a search or
        // after inspecting an expanded faceplate or window in Simulate.
        if editing && !hit.address.route.is_empty() {
            continue;
        }
        if let Some(parent) = hit
            .parent
            .as_ref()
            .and_then(|a| positions.get(a).copied().flatten())
            && parent < i
        {
            parents[i] = Some(parent);
            branch[parent] = true;
        }
        include[i] = matches(query, &hit.name, &hit.kind);
    }
    if !query.is_empty() {
        // Search results include their ancestors so repeated definitions stay distinguishable.
        for i in (0..scene.items.len()).rev() {
            if include[i]
                && let Some(parent) = parents[i]
            {
                include[parent] = true;
            }
        }
    }
    if let Some(mut i) = reveal.and_then(|a| positions.get(a).copied().flatten()) {
        while let Some(parent) = parents[i] {
            state
                .expanded
                .insert(scene.items[parent].address.clone(), true);
            i = parent;
        }
    }
    let mut depth = vec![0; scene.items.len()];
    let mut open = vec![false; scene.items.len()];
    let mut result = Vec::new();
    for (i, hit) in scene.items.iter().enumerate() {
        if !include[i] || parents[i].is_some_and(|p| !open[p]) {
            continue;
        }
        depth[i] = parents[i].map_or(0, |p| depth[p] + 1);
        open[i] = !query.is_empty()
            || state
                .expanded
                .get(&hit.address)
                .copied()
                .unwrap_or(!matches!(
                    hit.kind.as_str(),
                    "HmiScreenWindow" | "HmiFaceplateContainer"
                ));
        result.push(Row {
            address: Cow::Borrowed(&hit.address),
            name: &hit.name,
            kind: &hit.kind,
            depth: depth[i],
            expanded: branch[i].then_some(open[i]),
            source_only: false,
            ambiguous: positions[&hit.address].is_none(),
        });
    }
    for node in nodes(screen) {
        let address = root_address(node);
        let name = text(&node["name"]);
        let kind = text(&node["objectType"]);
        if !positions.contains_key(&address) && matches(query, name, kind) {
            result.push(Row {
                address: Cow::Owned(address),
                name,
                kind,
                depth: 0,
                expanded: None,
                source_only: true,
                ambiguous: false,
            });
        }
    }
    result
}

pub(super) fn show(
    ui: &mut egui::Ui,
    desk: &Desk,
    screen: &Value,
    query: &str,
) -> (Option<Address>, Option<(Address, bool)>) {
    let active = selected_address(desk, screen);
    let secondary = if desk.editing() && !desk.arrange.additional().is_empty() {
        let list = nodes(screen);
        desk.arrange
            .additional()
            .iter()
            .filter_map(|&i| list.get(i).map(|node| root_address(node)))
            .collect::<std::collections::HashSet<_>>()
    } else {
        Default::default()
    };
    let id = ui.scope_id().with((
        "objects",
        text(&desk.doc.manifest["name"]),
        text(&screen["sourcePath"]),
    ));
    let mut state = ui
        .data_mut(|d| d.remove_temp::<TreeState>(id))
        .unwrap_or_default();
    let reveal = state.last.as_ref() != Some(&active);
    let entries = rows(desk, screen, query, &mut state, reveal.then_some(&active));
    let mut scroll = egui::ScrollArea::vertical().id_salt(id);
    let mut next = None;
    let mut visibility = None;
    let height = 26.;
    ui.spacing_mut().item_spacing = vec2(2., 2.);
    ui.spacing_mut().button_padding = vec2(4., 2.);
    if reveal && let Some(i) = entries.iter().position(|row| *row.address == active) {
        let offset = i as f32 * (height + ui.spacing().item_spacing.y);
        scroll = scroll.vertical_scroll_offset((offset - ui.available_height() / 2.).max(0.));
    }
    scroll.show_rows(ui, height, entries.len(), |ui, range| {
        for i in range {
            let row = &entries[i];
            ui.horizontal(|ui| {
                ui.add_space(row.depth.min(8) as f32 * 10.);
                if let Some(open) = row.expanded {
                    let (_, response) = ui.allocate_exact_size(
                        vec2(20., height),
                        if query.is_empty() {
                            egui::Sense::click()
                        } else {
                            egui::Sense::hover()
                        },
                    );
                    egui::collapsing_header::paint_default_icon(
                        ui,
                        if open { 1. } else { 0. },
                        &response,
                    );
                    if response.clicked() {
                        state.expanded.insert(row.address.as_ref().clone(), !open);
                    }
                } else {
                    ui.add_space(20.);
                }
                let mut label = Text::new(if row.name.is_empty() {
                    row.kind
                } else {
                    row.name
                });
                if row.source_only || row.ambiguous {
                    label = label.color(muted(ui));
                } else if desk.inspection_mode()
                    && let Some(hit) = desk.scene.find(&row.address)
                    && hit.parent.is_some()
                {
                    let mut shown = hit.own_visible;
                    if ui
                        .checkbox(&mut shown, "")
                        .on_hover_text("Show in Inspect. A hidden parent still hides its children.")
                        .changed()
                    {
                        visibility = Some((hit.address.clone(), shown));
                    }
                    if !hit.visible {
                        label = label.color(muted(ui));
                    }
                }
                let note = if row.source_only {
                    " · Source only. Try View → Outline hidden objects"
                } else if row.ambiguous {
                    " · Duplicate ID"
                } else {
                    ""
                };
                let selected = *row.address == active || secondary.contains(row.address.as_ref());
                let button = egui::Button::selectable(selected, label).truncate();
                let response = ui
                    .add_sized([ui.available_width(), height], button)
                    .on_hover_text(format!("{} · {}{note}", row.name, row.kind));
                if response.clicked() && !row.ambiguous {
                    next = Some(row.address.as_ref().clone());
                }
            });
        }
    });
    // Extending a selection keeps its first item as the alignment reference.
    // Don't scroll back to that reference on each Shift-click.
    state.last = Some(if desk.editing() && ui.input(|i| i.modifiers.shift) {
        active
    } else {
        next.clone().unwrap_or(active)
    });
    ui.data_mut(|d| d.insert_temp(id, state));
    (next, visibility)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn editing_lists_placements_without_their_compiled_children() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Panel.deifinu");
        let mut desk = Desk::default();
        desk.script_demo()?;
        deifinu::editor::create_from_document(&root, &desk.doc, None)?;
        desk.open(&root)?;
        desk.set_simulation(true);
        desk.refresh_scene()?;
        let mut state = TreeState::default();
        let inner = desk.scene.hit(110., 20.).unwrap().address.clone();
        let inspect = rows(&desk, &desk.doc.screens[0], "", &mut state, Some(&inner));
        assert!(inspect.iter().any(|row| *row.address == inner));
        desk.select_address(inner);
        desk.set_simulation(false);
        desk.refresh_scene()?;
        let screen = &desk.doc.screens[0];
        let edit = rows(&desk, screen, "", &mut state, None);
        assert!(edit.iter().all(|row| row.address.route.is_empty()));
        assert!(
            edit.iter()
                .any(|row| row.name == "Left toggle" && row.expanded.is_none())
        );
        let search = rows(&desk, screen, "hmibutton", &mut state, None);
        assert!(search.iter().all(|row| row.address.route.is_empty()));
        assert!(desk.inspected.is_none());
        Ok(())
    }

    #[test]
    fn search_and_canvas_selection_reveal_only_the_matching_ancestry() -> Result<()> {
        let mut desk = Desk::default();
        desk.script_demo()?;
        desk.refresh_scene()?;
        let mut state = TreeState::default();
        let screen = &desk.doc.screens[0];
        let left = &desk.scene.hit(110., 20.).unwrap().address;
        let right = &desk.scene.hit(330., 20.).unwrap().address;
        let closed = rows(&desk, screen, "", &mut state, None);
        assert!(closed.iter().all(|row| row.address.route.is_empty()));
        let search = rows(&desk, screen, "hmibutton", &mut state, None);
        assert!(
            search
                .iter()
                .any(|row| *row.address == *left && row.depth > 1)
        );
        assert!(
            search
                .iter()
                .any(|row| row.name == "Left toggle" && row.expanded == Some(true))
        );
        assert!(search.iter().any(|row| *row.address == *right));
        assert!(state.expanded.is_empty());
        let shown = rows(&desk, screen, "", &mut state, Some(left));
        assert!(shown.iter().any(|row| *row.address == *left));
        assert!(shown.iter().all(|row| *row.address != *right));
        Ok(())
    }
}
