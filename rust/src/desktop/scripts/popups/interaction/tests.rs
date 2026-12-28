use super::*;
use crate::scripts::tests::{demo, drain, run};
use serde_json::json;

fn open(nonmodal: bool) -> Desk {
    let mut desk = demo();
    desk.scripts.nonmodal = nonmodal;
    run(&mut desk);
    down(&mut desk, "open-popup");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    desk
}

fn down(desk: &mut Desk, id: &str) {
    desk.fire(id, "Down", vec![]);
    drain(desk);
}

fn switch(desk: &mut Desk, path: &str) {
    desk.activate_surface(path);
    drain(desk);
    assert_eq!(desk.scripts.branch(), path, "{:?}", desk.scripts.problems);
}

fn module(desk: &mut Desk, screen: &str, replace: &str, body: &str) {
    let source = desk
        .doc
        .files
        .get_mut(&format!(
            "source/Simulator/Screens/{screen}.screen.VirtualEventModule.hmi.js"
        ))
        .unwrap();
    *source = std::str::from_utf8(source)
        .unwrap()
        .replace(replace, body)
        .into_bytes();
    desk.scripts = Scripts::install(&desk.doc);
}

#[test]
fn independent_openers_keep_workers_and_user_activation_never_expands_script_permissions() {
    let mut desk = demo();
    module(
        &mut desk,
        "Main",
        r#"Tags("Pressed").Write(true);"#,
        r#"UI.SysFct.OpenScreenInPopup("Other","Details",false,"Second",100,70);"#,
    );
    module(
        &mut desk,
        "Details",
        "export function Details_OnLoaded()",
        r#"
        let calls = 0;
        export function Details_OnLoaded()"#,
    );
    module(
        &mut desk,
        "Details",
        r#"const writes = Tags("PopupWrites");"#,
        r#"
        HMIRuntime.Trace("Calls: " + ++calls);
        if(calls < 3) return;
        const writes = Tags("PopupWrites");
    "#,
    );
    desk.scripts.nonmodal = true;
    run(&mut desk);
    down(&mut desk, "open-popup");
    down(&mut desk, "close-details");
    assert_eq!(desk.scripts.trace.back().unwrap().message, "Calls: 1");
    switch(&mut desk, "");
    down(&mut desk, "hold");
    assert_eq!(desk.scripts.branch(), "/Other");
    assert_eq!(desk.scripts.parents.len(), 2);
    down(&mut desk, "close-details");
    assert_eq!(desk.scripts.trace.back().unwrap().message, "Calls: 1");
    switch(&mut desk, "/DetailsPopup");
    down(&mut desk, "close-details");
    assert_eq!(desk.scripts.trace.back().unwrap().message, "Calls: 2");
    switch(&mut desk, "/Other");
    down(&mut desk, "close-details");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    down(&mut desk, "close-details");
    assert_eq!(desk.scripts.branch(), "/Other");
    assert_eq!(desk.tags["PopupWrites"], 0);
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("suspended popup")
    );
    desk.stop_scripts();
    assert_eq!(desk.screen, 0);
    assert!(!desk.scripts.nonmodal && desk.scripts.parents.is_empty());
}

#[test]
fn inactive_changes_refresh_rendering_without_consuming_watched_tag_notifications() {
    let mut desk = demo();
    desk.doc.screens[0]["root"]["children"][6]["properties"]["Dynamics"] = json!({"Visible":{"ObjectType":"HmiScriptDynamic","Script":"VirtualTriggerModule.IsVisible","TagTriggerMode":"Automatic"}});
    desk.doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualTriggerModule.hmi.js")
        .unwrap()
        .extend_from_slice(b"\nexport function IsVisible(){ return Tags('Pressed').Read(); }");
    module(
        &mut desk,
        "Details",
        r#"const writes = Tags("PopupWrites");"#,
        r#"
         Tags("Pressed").Write(true);
         return;
         const writes = Tags("PopupWrites");
    "#,
    );
    desk.scripts.nonmodal = true;
    run(&mut desk);
    down(&mut desk, "open-popup");
    let ctx = egui::Context::default();
    let render = |desk: &mut Desk| {
        ctx.run_ui(Default::default(), |ui| {
            desk.prepare_backdrops(ui.ctx()).unwrap()
        })
        .drop_without_applying_deltas();
        desk.scripts
            .root_surface()
            .unwrap()
            .texture
            .as_ref()
            .unwrap()
            .id()
    };
    let first = render(&mut desk);
    assert_eq!(first, render(&mut desk));
    down(&mut desk, "close-details");
    assert_eq!(desk.tags["Pressed"], true);
    assert_ne!(first, render(&mut desk));
    switch(&mut desk, "");
    let hint = &desk.scripts.preview.as_ref().unwrap()["root"]["children"][6];
    assert_eq!(hint["properties"]["Visible"], true);
    assert_eq!(desk.scripts.parents.len(), 1);
    desk.stop_scripts();
    assert!(!desk.scripts.nonmodal && desk.scripts.parents.is_empty());
    assert!(desk.scripts.backdrops.is_none());
}

#[test]
fn activation_requires_an_opted_in_idle_run_and_exact_mounted_path() {
    let mut desk = open(false);
    desk.activate_surface("");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    let mut desk = open(true);
    for path in ["/", "../", "/Missing", "/detailspopup"] {
        desk.activate_surface(path);
        assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    }
    desk.scripts.review = true;
    desk.activate_surface("");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    desk.scripts.review = false;
    desk.fire("close-details", "Down", vec![]);
    desk.activate_surface("");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    desk.run_scripts(&egui::Context::default());
    assert!(desk.scripts.active.as_ref().unwrap().pending.is_some());
    desk.activate_surface("");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    desk.stop_scripts();
    drain(&mut desk);
    assert_eq!(desk.tags["PopupWrites"], 0);
    assert!(!desk.scripts.running() && desk.scripts.parents.is_empty());
    run(&mut desk);
    assert!(!desk.scripts.nonmodal);
}

#[test]
fn inactive_unrelated_device_cannot_be_activated() {
    let mut desk = open(true);
    desk.doc.screens[0]["sourcePath"] = json!("Another/Screens/Main.screen.hmi.yml");
    desk.activate_surface("");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    assert_eq!(desk.scripts.parents.len(), 1);
}

#[test]
fn only_the_highest_exposed_region_can_be_activated() {
    let mut hit = SurfaceHit::default();
    let rect = egui::Rect::from_min_size(egui::Pos2::ZERO, vec2(50., 50.));
    let p = Some(rect.center());
    hit.cover(rect, p, Some("root".into()));
    hit.cover(rect.translate(vec2(20., 0.)), p, Some("first".into()));
    hit.cover(rect.translate(vec2(45., 0.)), p, Some("second".into()));
    assert_eq!(hit.activate.as_deref(), Some("first"));
    hit.cover(rect, p, None);
    assert!(hit.covered && hit.activate.is_none());
}

#[test]
fn exposed_click_switches_the_canvas_without_firing_the_covered_controls() {
    let mut desk = open(true);
    desk.zoom = Some(1.);
    let ctx = egui::Context::default();
    let frame = |desk: &mut Desk, events| {
        let mut output = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(940., 780.),
                )),
                events,
                ..Default::default()
            },
            |ui| {
                egui::CentralPanel::default().show(ui, |ui| desk.canvas(ui).unwrap());
            },
        );
        output.textures_delta.clear();
        output
    };
    let click = |desk: &mut Desk, point: egui::Vec2| {
        frame(desk, vec![]);
        let output = frame(desk, vec![]);
        let texture = desk
            .scripts
            .root_surface()
            .and_then(|p| p.texture.as_ref())
            .or(desk.texture.as_ref())
            .unwrap()
            .id();
        let bounds = ctx
            .tessellate(output.shapes, output.pixels_per_point)
            .into_iter()
            .find_map(|s| match s.primitive {
                egui::epaint::Primitive::Mesh(m) if m.texture_id == texture => {
                    Some(m.calc_bounds())
                }
                _ => None,
            })
            .unwrap();
        let pos = bounds.min + point;
        for pressed in [true, false] {
            frame(
                desk,
                vec![
                    egui::Event::PointerMoved(pos),
                    egui::Event::PointerButton {
                        pos,
                        button: egui::PointerButton::Primary,
                        pressed,
                        modifiers: Default::default(),
                    },
                ],
            );
            drain(desk);
        }
    };
    click(&mut desk, vec2(330., 120.));
    assert_eq!(desk.scripts.branch(), "");
    assert!(desk.scripts.trace.is_empty());
    click(&mut desk, vec2(110., 65.));
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    assert_eq!(desk.tags["Pressed"], false);
    click(&mut desk, vec2(110., 104.));
    assert_eq!(desk.scripts.branch(), "");
    assert_eq!(desk.tags["PopupWrites"], 1);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn returning_to_the_root_does_not_reset_the_open_popup_cap_or_allow_partial_effects() {
    let mut desk = demo();
    module(
        &mut desk,
        "Main",
        r#"Tags("Pressed").Write(true);"#,
        r#"
       const n=Tags("PopupWrites").Read()+1;
       Tags("PopupWrites").Write(n);
       UI.SysFct.OpenScreenInPopup("Details"+n,"Details",false,"Panel");
    "#,
    );
    desk.scripts.nonmodal = true;
    run(&mut desk);
    for n in 1..=MAX_POPUPS {
        down(&mut desk, "hold");
        assert_eq!(desk.scripts.branch(), format!("/Details{n}"));
        switch(&mut desk, "");
    }
    down(&mut desk, "hold");
    assert_eq!(desk.tags["PopupWrites"], MAX_POPUPS);
    assert_eq!(desk.scripts.parents.len(), MAX_POPUPS);
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("Maximum popup")
    );
}

#[test]
fn popup_switching_requires_fresh_approval_and_keep_inspect_clears_the_option() {
    let mut desk = demo();
    let ctx = egui::Context::default();
    let frame = |desk: &mut Desk, events| {
        let mut output = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(920., 590.),
                )),
                events,
                ..Default::default()
            },
            |ui| desk.draw(ui),
        );
        output.textures_delta.clear();
        output
    };
    let click = |desk: &mut Desk, label: &str| {
        frame(desk, vec![]);
        frame(desk, vec![]);
        let pos = frame(desk, vec![])
            .shapes
            .into_iter()
            .find_map(|s| match s.shape {
                egui::Shape::Text(t) if t.galley.text() == label => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("Missing {label}"));
        for pressed in [true, false] {
            frame(
                desk,
                vec![
                    egui::Event::PointerMoved(pos),
                    egui::Event::PointerButton {
                        pos,
                        button: egui::PointerButton::Primary,
                        pressed,
                        modifiers: Default::default(),
                    },
                ],
            );
        }
    };
    for choice in ["Keep Inspect", "Allow scripts"] {
        desk.scripts.review = true;
        assert!(!desk.scripts.nonmodal && !desk.scripts.running());
        click(
            &mut desk,
            "Allow switching between open popups and the main screen",
        );
        assert!(desk.scripts.nonmodal && !desk.scripts.running());
        assert!(!desk.scripts.schedule.enabled);
        click(&mut desk, "Run timers and triggers on inactive screens");
        assert!(desk.scripts.schedule.enabled && !desk.scripts.running());
        click(&mut desk, choice);
        assert_eq!(desk.scripts.running(), choice == "Allow scripts");
    }
    assert!(desk.scripts.nonmodal && desk.scripts.schedule.enabled);
    desk.stop_scripts();
    assert!(!desk.scripts.nonmodal && !desk.scripts.schedule.enabled);
}
