use super::*;
use crate::scripts::tests::{demo, drain, run};

fn id(name: &str) -> Address {
    Address {
        route: vec![],
        id: name.to_owned(),
    }
}
fn fixture(kind: &str, props: Value) -> Desk {
    let mut desk = demo();
    let node = &mut desk.doc.screens[0]["root"]["children"][0];
    assert_eq!(node["id"], "hold");
    node["objectType"] = json!(kind);
    node["properties"] = props;
    for (key, field) in [
        ("Left", "x"),
        ("Top", "y"),
        ("Width", "width"),
        ("Height", "height"),
    ] {
        node["properties"][key] = node["geometry"][field].clone();
    }
    desk.scripts = Scripts::install(&desk.doc);
    desk.refresh_scene().unwrap();
    desk
}

#[test]
fn local_slider_respects_drag_grab_keyboard_and_bound_property() {
    let props = json!({"ProcessValue":0,"StraightScale":{"BeginValue":0,"EndValue":100,"Orientation":"Horizontal"}});
    let mut desk = fixture("HmiSlider", props.clone());
    let item = id("hold");
    desk.scripts.operator.manual = true;
    desk.begin_control(&item, 55., 62.);
    assert!(desk.scripts.operator.drag.is_some());
    desk.drag_control(290., 62.);
    desk.refresh_scene().unwrap();
    assert_eq!(
        number(&desk.scene.find(&item).unwrap().properties["ProcessValue"]),
        Some(100.)
    );
    desk.control_key(&item, egui::Key::ArrowLeft);
    desk.refresh_scene().unwrap();
    assert_eq!(
        number(&desk.scene.find(&item).unwrap().properties["ProcessValue"]),
        Some(99.)
    );
    assert!(desk.writes.is_empty() && desk.scripts.active.is_none());
    desk.stop_scripts();
    desk.refresh_scene().unwrap();
    assert_eq!(
        desk.scene.find(&item).unwrap().properties["ProcessValue"],
        0
    );
    let mut bound = props;
    bound["Dynamics"] =
        json!({"Alias":{"Property":".ProcessValue","Tag":"Setpoint","ObjectType":"HmiTagDynamic"}});
    let mut desk = fixture("HmiSlider", bound);
    desk.scripts.operator.manual = true;
    desk.control_key(&item, egui::Key::End);
    assert!(desk.scripts.overlays.properties.is_empty());
}

#[test]
fn checkbox_rows_change_independently_and_reset_without_persisting() {
    let mut desk = fixture(
        "HmiCheckBoxGroup",
        json!({"SelectionItemHeight":20,"SelectionItems":{
        "a":{"ObjectType":"HmiSelectionItemPart","IsSelected":false,"Text":"A"},
        "b":{"ObjectType":"HmiSelectionItemPart","IsSelected":false,"Text":"B"}}}),
    );
    let screen = desk.doc.screens[0].clone();
    let item = id("hold");
    desk.scripts.operator.manual = true;
    desk.begin_control(&item, 54., 54.);
    desk.activate_control(&item, Some((54., 74.)));
    assert!(desk.scripts.overlays.properties.is_empty());
    desk.activate_control(&item, Some((54., 54.)));
    desk.refresh_scene().unwrap();
    let hit = desk.scene.find(&item).unwrap();
    assert_eq!(controls::checkbox_on(hit, "a"), Some(true));
    assert_eq!(controls::checkbox_on(hit, "b"), Some(false));
    desk.control_key(&item, egui::Key::ArrowDown);
    desk.activate_control(&item, None);
    desk.refresh_scene().unwrap();
    assert_eq!(
        controls::checkbox_on(desk.scene.find(&item).unwrap(), "b"),
        Some(true)
    );
    assert_eq!(desk.doc.screens[0], screen);
    desk.apply_scenario();
    assert!(desk.scripts.overlays.properties.is_empty());
}

#[test]
fn bound_toggle_observes_committed_changes_without_running_scripts_in_operate() {
    let mut desk = fixture(
        "HmiToggleSwitch",
        json!({
            "IsAlternateState":false,
            "Dynamics":{"IsAlternateState":{"ObjectType":"HmiTagDynamic","Direction":"biDirectional","Tag":"Pressed"}},
            "EventHandlers":{"StateChanged":{"ObjectType":"HmiScriptEventHandler","Script":"VirtualEventModule.Hold_OnStateChanged"}}
        }),
    );
    let item = id("hold");
    desk.doc.files.get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js").unwrap()
        .extend_from_slice(b"\nexport function Hold_OnStateChanged(item, isAlternate){HMIRuntime.Trace(String(isAlternate));}\n");
    desk.scripts = Scripts::install(&desk.doc);
    desk.activate_control(&item, None);
    assert_eq!(desk.tags["Pressed"], false);
    desk.scripts.operator.manual = true;
    desk.activate_control(&item, None);
    assert_eq!(desk.inputs["Pressed"], true);
    assert!(desk.scripts.active.is_none() && desk.scripts.trace.is_empty());
    run(&mut desk);
    assert!(desk.scripts.trace.is_empty());
    desk.activate_control(&item, None);
    drain(&mut desk);
    assert_eq!(desk.tags["Pressed"], false);
    assert!(
        desk.scripts
            .trace
            .back()
            .is_some_and(|s| s.message.ends_with("false")),
        "{:?}",
        desk.scripts.problems
    );
    desk.set_tag("Pressed".into(), json!(true));
    drain(&mut desk);
    desk.invalidate();
    drain(&mut desk);
    assert_eq!(desk.scripts.trace.len(), 2);
    assert!(desk.scripts.trace.back().unwrap().message.ends_with("true"));

    // Losing the tag paints the static false fallback. Neither that frame
    // nor the first good sample afterwards is a committed transition.
    desk.tags.remove("Pressed");
    desk.invalidate();
    drain(&mut desk);
    let fallback = desk.scene.find(&item).unwrap();
    assert_eq!(fallback.properties["IsAlternateState"], false);
    assert_eq!(fallback.toggle_state(), None);
    desk.tags.insert("Pressed".into(), json!(true));
    desk.invalidate();
    drain(&mut desk);
    assert_eq!(desk.scene.find(&item).unwrap().toggle_state(), Some(true));
    assert_eq!(desk.scripts.trace.len(), 2);
    desk.set_tag("Pressed".into(), json!(false));
    drain(&mut desk);
    assert_eq!(desk.scripts.trace.len(), 3);
}

#[test]
fn disabled_and_protected_switches_ignore_local_input() {
    for p in [
        json!({"Enabled":false}),
        json!({"Authorization":"Supervisor"}),
        json!({"Dynamics":{"IsAlternateState":{"Tag":"Missing","ObjectType":"HmiTagDynamic"}}}),
    ] {
        let mut desk = fixture("HmiToggleSwitch", p);
        desk.scripts.operator.manual = true;
        desk.activate_control(&id("hold"), None);
        assert!(desk.scripts.overlays.properties.is_empty() && desk.writes.is_empty());
    }
}

fn canvas_frame(ctx: &egui::Context, desk: &mut Desk, events: Vec<egui::Event>) {
    desk.refresh_scene().unwrap();
    ctx.run_ui(
        egui::RawInput {
            events,
            ..Default::default()
        },
        |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                let (frame, response) =
                    ui.allocate_exact_size(vec2(800., 480.), desk.canvas_sense());
                let target = response.hover_pos().and_then(|pos| {
                    let p = pos - frame.min;
                    desk.scene
                        .hit(p.x.into(), p.y.into())
                        .map(|hit| hit.address.clone())
                });
                desk.canvas_events(&response, frame, 1., target);
            });
        },
    )
    .drop_without_applying_deltas();
    desk.refresh_scene().unwrap();
}

#[test]
fn a_stationary_slider_press_does_not_quantize_a_fractional_value() {
    use egui::{Event, Modifiers, PointerButton};
    let mut desk = fixture(
        "HmiSlider",
        json!({"ProcessValue":12.5,
        "StraightScale":{"BeginValue":0,"EndValue":100,"Orientation":"Horizontal"}}),
    );
    desk.scripts.operator.manual = true;
    let ctx = egui::Context::default();
    let pos = egui::pos2(75., 71.);
    let pointer = |pressed| Event::PointerButton {
        pos,
        pressed,
        button: PointerButton::Primary,
        modifiers: Modifiers::NONE,
    };
    canvas_frame(&ctx, &mut desk, vec![]);
    canvas_frame(
        &ctx,
        &mut desk,
        vec![Event::PointerMoved(pos), pointer(true)],
    );
    assert!(desk.scripts.operator.drag.is_some());
    canvas_frame(&ctx, &mut desk, vec![]);
    canvas_frame(&ctx, &mut desk, vec![pointer(false)]);
    assert!(desk.scripts.overlays.properties.is_empty());

    canvas_frame(&ctx, &mut desk, vec![pointer(true)]);
    canvas_frame(
        &ctx,
        &mut desk,
        vec![Event::PointerMoved(egui::pos2(130., 71.))],
    );
    let output = &desk.scene.find(&id("hold")).unwrap().properties["ProcessValue"];
    assert_eq!(number(output), Some(56.));
    assert!(desk.writes.is_empty() && desk.scripts.active.is_none());
}

#[test]
fn held_slider_arrows_apply_all_steps_even_in_one_frame() {
    use egui::{Event, Key, Modifiers};
    let mut desk = fixture(
        "HmiSlider",
        json!({"ProcessValue":1,
        "StraightScale":{"BeginValue":0,"EndValue":5}}),
    );
    desk.scripts.operator.manual = true;
    let item = id("hold");
    desk.scripts.focused = Some(item.clone());
    desk.scripts.request_focus = true;
    let ctx = egui::Context::default();
    let step = Event::Key {
        key: Key::ArrowUp,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers: Modifiers::NONE,
    };
    let value = |d: &Desk| number(&d.scene.find(&item).unwrap().properties["ProcessValue"]);
    canvas_frame(&ctx, &mut desk, vec![]);
    canvas_frame(&ctx, &mut desk, vec![step.clone()]);
    assert_eq!(value(&desk), Some(2.));
    canvas_frame(&ctx, &mut desk, vec![step.clone(), step.clone()]);
    assert_eq!(value(&desk), Some(4.));
    canvas_frame(&ctx, &mut desk, vec![step.clone(), step]);
    assert_eq!(value(&desk), Some(5.));
    assert!(desk.writes.is_empty() && desk.scripts.active.is_none());
}

#[test]
fn canvas_pointer_and_space_work_without_an_approved_script_session() {
    use egui::{Event, Key, Modifiers, PointerButton};
    let mut desk = fixture("HmiToggleSwitch", json!({"IsAlternateState":false}));
    desk.scripts.operator.manual = true;
    let ctx = egui::Context::default();
    let draw = |desk: &mut Desk, events| canvas_frame(&ctx, desk, events);
    let pos = egui::pos2(92., 65.);
    let pointer = |pressed| Event::PointerButton {
        pos,
        pressed,
        button: PointerButton::Primary,
        modifiers: Modifiers::NONE,
    };
    draw(&mut desk, vec![]);
    draw(&mut desk, vec![Event::PointerMoved(pos), pointer(true)]);
    draw(&mut desk, vec![pointer(false)]);
    let item = id("hold");
    assert_eq!(
        desk.scene.find(&item).unwrap().properties["IsAlternateState"],
        true
    );
    let key = |pressed| Event::Key {
        key: Key::Space,
        physical_key: None,
        pressed,
        repeat: false,
        modifiers: Modifiers::NONE,
    };
    draw(&mut desk, vec![key(true)]);
    draw(&mut desk, vec![key(false)]);
    assert_eq!(
        desk.scene.find(&item).unwrap().properties["IsAlternateState"],
        false
    );
    assert!(!desk.scripts.running() && desk.inputs.is_empty());
}
