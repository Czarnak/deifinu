mod groups;
mod input_events;
mod popups;
mod windows;
use super::*;
use protocol::{Property, Write};

pub(super) fn demo() -> Desk {
    let mut desk = Desk::default();
    desk.script_demo().unwrap();
    desk
}

pub(super) fn drain(desk: &mut Desk) {
    let ctx = egui::Context::default();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        desk.run_scripts(&ctx);
        if desk.scripts.navigation.is_empty()
            && desk
                .scripts
                .active
                .as_ref()
                .is_none_or(|s| s.queue.is_empty() && s.pending.is_none() && s.leaving.is_none())
        {
            break;
        }
        assert!(Instant::now() < deadline, "script worker never returned");
        std::thread::sleep(Duration::from_millis(5));
    }
}

pub(super) fn run(desk: &mut Desk) {
    desk.scripts.review = true;
    desk.allow_scripts().unwrap();
    drain(desk);
    assert!(
        desk.scripts.running() && desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

fn click(desk: &mut Desk, id: &str) {
    desk.fire(id, "Down", vec![]);
    drain(desk);
}

fn value<'a>(desk: &'a Desk, id: &str, key: &str) -> &'a Value {
    let s = desk
        .scripts
        .preview
        .as_ref()
        .unwrap_or(&desk.doc.screens[desk.screen]);
    &nodes(s).into_iter().find(|node| node["id"] == id).unwrap()["properties"][key]
}

#[test]
fn inspect_never_executes_or_keeps_permission_after_document_replacement() {
    let mut desk = demo();
    assert!(desk.allow_scripts().is_err());
    click(&mut desk, "hold");
    assert_eq!(desk.tags["Pressed"], false);
    assert_eq!(value(&desk, "readout", "Text"), "Waiting for Run");
    desk.scripts.review = true;
    desk.doc.screens[0]["root"]["properties"]["EventHandlers"]["Loaded"]["Script"] =
        json!("VirtualEventModule.Trace_OnDown");
    assert!(desk.allow_scripts().is_err());
    desk.script_demo().unwrap();
    assert!(!desk.scripts.review && !desk.scripts.running());
    run(&mut desk);
    desk.fire("hold", "Down", vec![]);
    desk.run_scripts(&egui::Context::default());
    desk.script_demo().unwrap();
    drain(&mut desk);
    assert_eq!(desk.tags["Pressed"], false);
    assert!(desk.scripts.preview.is_none() && !desk.scripts.running());
}

#[test]
fn script_example_loads_handles_input_and_keeps_source_and_scenario_separate() {
    let mut desk = demo();
    let original = desk.doc.screens.clone();
    run(&mut desk);
    assert_eq!(value(&desk, "readout", "Text"), "Ready for input");
    click(&mut desk, "hold");
    assert_eq!(desk.tags["Pressed"], true);
    desk.fire("hold", "Up", vec![]);
    drain(&mut desk);
    assert_eq!(desk.tags["Pressed"], false);
    assert!(desk.inputs.is_empty());
    desk.input_finished("setpoint".into(), "Setpoint".into(), json!(21));
    drain(&mut desk);
    assert_eq!(desk.tags["LastSetpoint"], 21, "{:?}", desk.scripts.problems);
    assert_eq!(value(&desk, "readout", "Text"), "21 accepted");
    assert_eq!(value(&desk, "hint", "Visible"), false);
    assert_eq!(desk.inputs.len(), 1);
    let s = desk.scripts.active.as_mut().unwrap();
    *s.deadlines.values_mut().next().unwrap() = Instant::now();
    drain(&mut desk);
    assert_eq!(text(value(&desk, "clock", "Text")).len(), 8);
    assert_eq!(desk.doc.screens, original);
    desk.stop_scripts();
    assert_eq!(value(&desk, "readout", "Text"), "Waiting for Run");
}

#[test]
fn faceplate_state_and_role_checks_are_local_to_the_simulator() {
    let mut desk = demo();
    run(&mut desk);
    click(&mut desk, "toggle-left");
    click(&mut desk, "toggle-left");
    click(&mut desk, "toggle-right");
    assert_eq!(desk.tags["LeftBits"], 0);
    assert_eq!(desk.tags["RightBits"], 1, "{:?}", desk.scripts.problems);
    let counts = desk
        .scripts
        .trace
        .iter()
        .map(|line| line.message.chars().last().unwrap())
        .collect::<String>();
    assert_eq!(counts, "121");
    click(&mut desk, "guarded");
    assert_eq!(desk.tags["GuardedAllowed"], false);
    desk.scripts.roles = vec!["Can operate".into()];
    click(&mut desk, "guarded");
    assert_eq!(desk.tags["GuardedAllowed"], true);
    click(&mut desk, "logoff");
    assert!(desk.scripts.roles.is_empty());
    click(&mut desk, "not-simulated");
    assert!(
        desk.scripts
            .trace
            .back()
            .unwrap()
            .message
            .contains("Simulator continued")
    );
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("ReadFile")
    );
}

#[test]
fn navigation_mounts_new_handlers_and_handles_popup_return() {
    let mut desk = demo();
    run(&mut desk);
    click(&mut desk, "open-popup");
    assert_eq!(desk.screen, 2, "{:?}", desk.scripts.problems);
    assert_eq!(value(&desk, "details-status", "Text"), "Details ready");
    click(&mut desk, "close-details");
    assert_eq!(desk.screen, 0);
    assert_eq!(desk.tags["PopupWrites"], 1);
    click(&mut desk, "next-screen");
    assert_eq!(desk.screen, 1);
    assert_eq!(desk.selected, Some(0));
    click(&mut desk, "back-screen");
    assert_eq!(desk.screen, 0);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn watchdog_terminates_endless_loop_without_blocking_inspect_or_the_next_handler() {
    let mut desk = demo();
    run(&mut desk);
    desk.fire("loop", "Down", vec![]);
    desk.run_scripts(&egui::Context::default());
    assert!(desk.scripts.active.as_ref().unwrap().pending.is_some());
    drain(&mut desk);
    assert!(
        desk.scripts
            .problems
            .iter()
            .any(|e| e.message.contains("timed out")),
        "{:?}",
        desk.scripts.problems
    );
    click(&mut desk, "loop");
    click(&mut desk, "trace");
    assert_eq!(desk.scripts.problems.len(), 1);
    assert!(
        desk.scripts
            .trace
            .back()
            .unwrap()
            .message
            .contains("Synthetic trace message")
    );
}

#[test]
fn validate_the_whole_report_before_replay_and_drop_only_stale_tags() {
    let mut desk = demo();
    let mut session = Session::default();
    session
        .mount(
            &desk.doc,
            0,
            &desk.scripts.catalog,
            &desk.inputs,
            &desk.scripts.overlays.locals,
            1,
        )
        .unwrap();
    let index = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .position(|b| b.item == "hold")
        .unwrap();
    let pending = || Pending {
        context: 0,
        request: Request {
            timer: None,
            index,
            depth: 1,
            args: vec![],
            changes: Default::default(),
        },
        tags: BTreeMap::from([
            ("Setpoint".into(), json!(4)),
            ("Pressed".into(), json!(false)),
        ]),
        writable: BTreeMap::from([("Hold".into(), scope::writable_fields("HmiButton"))]),
        changed: BTreeSet::new(),
    };
    let report = Report {
        writes: vec![
            Write {
                name: "Pressed".into(),
                previous: json!(false),
                value: json!(true),
            },
            Write {
                name: "Setpoint".into(),
                previous: json!(4),
                value: json!(8),
            },
        ],
        ..Report::default()
    };
    let mut invalid = report.clone();
    invalid.properties.push(Property {
        item: "Hold".into(),
        property: "Authorization".into(),
        value: json!("None"),
    });
    assert!(desk.replay(&mut session, pending(), invalid).is_err());
    assert_eq!(desk.tags["Pressed"], false);
    let mut invalid = report.clone();
    invalid.properties.push(Property {
        item: "Hold".into(),
        property: "Screen".into(),
        value: json!("Main"),
    });
    assert!(desk.replay(&mut session, pending(), invalid).is_err());
    let mut invalid = report.clone();
    invalid.writes[1].value = json!(32768);
    assert!(desk.replay(&mut session, pending(), invalid).is_err());
    let faceplate = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .find(|b| b.faceplate.is_some())
        .unwrap();
    let mut spoof = Report {
        logoff: true,
        ..Report::default()
    };
    assert!(
        scope::validate_at(
            &desk,
            &pending(),
            faceplate,
            &session.types,
            &mut spoof,
            &vec![]
        )
        .is_err()
    );
    assert!(desk.writes.is_empty());
    desk.set_tag("Setpoint".into(), json!(22));
    desk.replay(&mut session, pending(), report).unwrap();
    assert_eq!(desk.tags["Pressed"], true);
    assert_eq!(desk.tags["Setpoint"], 22);
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("stale")
    );
}

#[test]
fn trigger_limit_is_per_path_and_inspect_cancels_pending_work() {
    let mut desk = demo();
    run(&mut desk);
    let s = desk.scripts.active.as_mut().unwrap();
    s.changed("Setpoint", 255, None).unwrap();
    s.changed("Setpoint", 1, None).unwrap();
    assert_eq!(s.queue.front().unwrap().depth, 256);
    s.changed("Setpoint", 256, None).unwrap();
    drain(&mut desk);
    assert!(!desk.scripts.running());
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("256")
    );
}

fn handler(desk: &mut Desk, body: &str) {
    let source = desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
        .unwrap();
    *source = std::str::from_utf8(source)
        .unwrap()
        .replace("Tags(\"Pressed\").Write(true);", body)
        .into_bytes();
    desk.scripts = Scripts::install(&desk.doc);
}

#[test]
fn interval_has_a_new_snapshot_and_inspect_cancels_the_remaining_timeout() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"const timers=HMIRuntime.Timers;
      const id=timers.SetInterval(()=>{
        HMIRuntime.Trace(Tags("Setpoint").Read());
        timers.ClearInterval(id);
      },10000);
      timers.SetTimeout(()=>Tags("Pressed").Write(true),20000);"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    desk.set_tag("Setpoint".into(), json!(99));
    let s = desk.scripts.active.as_mut().unwrap();
    assert_eq!(s.timers.len(), 2, "{:?}", desk.scripts.problems);
    s.timers
        .values_mut()
        .find(|t| t.repeat.is_some())
        .unwrap()
        .due = Instant::now();
    drain(&mut desk);
    assert!(desk.scripts.trace.back().unwrap().message.ends_with("99"));
    assert_eq!(desk.scripts.active.as_ref().unwrap().timers.len(), 1);
    desk.stop_scripts();
    drain(&mut desk);
    assert_eq!(desk.tags["Pressed"], false);
}

#[test]
fn protected_parent_and_compiled_parts_cannot_be_bypassed_by_a_role() {
    let mut desk = demo();
    desk.doc.screens[0]["root"]["children"][0]["properties"]["Authorization"] = json!("Operate");
    desk.doc.definitions.values_mut().next().unwrap()["screenItems"][0]["parts"] =
        json!([{"properties":{"Authorization":"Operate"}}]);
    desk.scripts.roles = vec!["Operate".into()];
    run(&mut desk);
    click(&mut desk, "hold");
    click(&mut desk, "toggle-left");
    assert_eq!(desk.tags["LeftBits"], 0);
    assert_eq!(desk.tags["Pressed"], false);
}

#[test]
fn item_writes_cannot_cross_into_a_protected_subtree_with_the_same_name() {
    let mut desk = demo();
    let children = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap();
    let mut copy = children[0].clone();
    copy["id"] = json!("blocked");
    copy["properties"]["Text"] = json!("unchanged");
    children.push(json!({"kind":"group","id":"g","name":"Panel","properties":{"Authorization":"Protected"},"children":[copy]}));
    handler(&mut desk, r#"item.Text="allowed";"#);
    run(&mut desk);
    click(&mut desk, "hold");
    assert_eq!(value(&desk, "hold", "Text"), "allowed");
    assert_eq!(value(&desk, "blocked", "Text"), "unchanged");
}

#[test]
fn unhandled_exception_drops_the_whole_transaction_and_preserves_input() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"Tags("Pressed").Write(true); item.Text="partial"; throw new Error("cancel");"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    assert_eq!(desk.tags["Pressed"], false);
    assert_ne!(value(&desk, "hold", "Text"), "partial");
    assert_eq!(desk.scripts.problems.len(), 1);
    click(&mut desk, "trace");
    assert_eq!(desk.scripts.trace.len(), 1);
}

#[test]
fn automatic_property_reacts_to_reads_without_editing_the_source_projection() {
    let mut desk = demo();
    let source = desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualTriggerModule.hmi.js")
        .unwrap();
    source.extend_from_slice(b"\nexport function IsVisible(){ return Tags('Pressed').Read(); }");
    let hint = &mut desk.doc.screens[0]["root"]["children"][6];
    assert_eq!(hint["id"], "hint");
    hint["properties"]["Dynamics"] = json!({"Visible":{"ObjectType":"HmiScriptDynamic","Script":"VirtualTriggerModule.IsVisible","TagTriggerMode":"Automatic"}});
    desk.scripts = Scripts::install(&desk.doc);
    run(&mut desk);
    assert_eq!(value(&desk, "hint", "Visible"), false);
    click(&mut desk, "hold");
    assert_eq!(value(&desk, "hint", "Visible"), true);
    assert!(desk.doc.screens[0]["root"]["children"][6]["properties"]["Visible"].is_null());
}

#[test]
fn out_of_scope_tags_are_unavailable_even_through_items() {
    let mut desk = demo();
    desk.doc.libraries.insert("source/SecondDevice/HMI tags/Test.hmi.yml".into(),
        json!({"TagTables":{"Table":{"SimpleTags":{"External":{"DataType":"Int","StartValue":2026}}}}}));
    desk.tags.insert("External".into(), json!(2026));
    let hold = &mut desk.doc.screens[0]["root"]["children"][0];
    hold["properties"]["Dynamics"] =
        json!({"Left":{"ObjectType":"HmiTagDynamic","Tag":"External"}});
    let (types, _) = scope::tag_types(&desk.doc, &desk.doc.screens[0]);
    let binding = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .find(|b| b.item == "hold")
        .unwrap();
    let snapshot = scope::snapshot_at(&desk, binding, &types, &vec![]).unwrap();
    assert!(!snapshot.tags.contains_key("External"));
    assert_eq!(snapshot.items["Hold"]["Left"], 24);
}

#[test]
fn literal_dynamic_import_resolves_only_the_approved_device_module() {
    let mut desk = demo();
    let path = "source/Simulator/Scripts/Helpers.hmi";
    desk.doc.files.insert(format!("{path}.yml"),b"ScriptModules:\n  Helpers:\n    ObjectType: HmiScriptModule\n    ScriptFile: Helpers.hmi.js\n".to_vec());
    desk.doc.files.insert(
        format!("{path}.js"),
        b"export function press(){ Tags('Pressed').Write(true); }".to_vec(),
    );
    desk.doc.manifest["contents"]["resources"]
        .as_array_mut()
        .unwrap()
        .extend([json!(format!("{path}.yml")), json!(format!("{path}.js"))]);
    handler(&mut desk, r#"return import("Helpers").then(m=>m.press());"#);
    run(&mut desk);
    click(&mut desk, "hold");
    assert_eq!(desk.tags["Pressed"], true, "{:?}", desk.scripts.problems);
}

#[test]
fn picking_keep_inspect_or_resetting_the_example_cannot_grant_run() {
    let mut desk = demo();
    let ctx = egui::Context::default();
    theme(&ctx);
    desk.scripts.review = true;
    for width in [920., 1280.] {
        for source in [None, desk.scripts.catalog.modules.keys().next().cloned()] {
            desk.scripts.review_source = source;
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(width, 620.),
                )),
                ..Default::default()
            };
            let mut output = ctx.run_ui(input, |ui| desk.draw(ui));
            output.textures_delta.clear();
            assert!(!output.shapes.is_empty());
            assert!(!desk.scripts.running());
        }
    }
    desk.example().unwrap();
    assert!(!desk.scripts.review && !desk.scripts.running());
}

#[test]
fn raised_events_dispatch_only_to_their_owning_container() {
    let mut desk = demo();
    let def = desk.doc.definitions.values_mut().next().unwrap();
    def["interfaceEvents"] =
        json!([{"name":"Pulse","params":[{"name":"Code","typeSpecifier":"Int","isArray":false}]}]);
    def["scriptModules"][0]["scripts"][0]["code"] =
        json!(r#"export function Toggle_OnDown(){Faceplate.RaiseEvent("Pulse",{Code:17});}"#);
    for node in desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap()
    {
        if node["objectType"] == "HmiFaceplateContainer" {
            node["properties"]["EventHandlers"] = json!({"Pulse":{"ObjectType":"HmiScriptEventHandler","Script":"VirtualEventModule.onPulse"}});
        }
    }
    desk.doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
        .unwrap()
        .extend_from_slice(
            br#"
export function onPulse(item, Code){ HMIRuntime.Trace(item.Name + "/" + Code); }
"#,
        );
    desk.scripts = Scripts::install(&desk.doc);
    run(&mut desk);
    desk.fire("toggle-right", "Pulse", vec![json!(1)]);
    drain(&mut desk);
    assert!(desk.scripts.trace.is_empty());
    click(&mut desk, "toggle-left");
    assert_eq!(desk.scripts.trace.len(), 1, "{:?}", desk.scripts.problems);
    assert!(desk.scripts.trace[0].message.ends_with("Left toggle/17"));
}

#[test]
fn approval_and_canvas_input_through_the_native_ui() {
    let mut desk = demo();
    let ctx = egui::Context::default();
    theme(&ctx);
    let frame = |desk: &mut Desk, events| {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(1280., 810.),
            )),
            events,
            ..Default::default()
        };
        let mut output = ctx.run_ui(input, |ui| desk.draw(ui));
        output.textures_delta.clear();
        output
    };
    let pointer = |desk: &mut Desk, pos, pressed| {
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
    };
    let press = |desk: &mut Desk, label: &str| {
        // Let egui lay out the dialog before using its actual button positions.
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
        pointer(desk, pos, true);
        pointer(desk, pos, false);
    };
    press(&mut desk, "Run…");
    assert!(desk.scripts.review && !desk.scripts.running());
    press(&mut desk, "Keep Inspect");
    assert!(!desk.scripts.review && !desk.scripts.running());
    press(&mut desk, "Run…");
    press(&mut desk, "Allow scripts");
    drain(&mut desk);
    assert_eq!(value(&desk, "readout", "Text"), "Ready for input");
    frame(&mut desk, vec![]);
    let output = frame(&mut desk, vec![]);
    let texture = desk.texture.as_ref().unwrap();
    let id = texture.id();
    let size = texture.resolution_vec2();
    let canvas = ctx
        .tessellate(output.shapes, output.pixels_per_point)
        .into_iter()
        .find_map(|s| match s.primitive {
            egui::epaint::Primitive::Mesh(mesh) if mesh.texture_id == id => {
                Some(mesh.calc_bounds())
            }
            _ => None,
        })
        .expect("script example canvas");
    let hold = &desk.doc.screens[0]["root"]["children"][0]["geometry"];
    let center =
        |a: &str, b: &str| (number(&hold[a]).unwrap() + number(&hold[b]).unwrap() / 2.) as f32;
    let pos = canvas.min + vec2(center("x", "width"), center("y", "height")) * canvas.size() / size;
    pointer(&mut desk, pos, true);
    drain(&mut desk);
    assert_eq!(desk.tags["Pressed"], true);
    pointer(&mut desk, pos, false);
    drain(&mut desk);
    assert_eq!(desk.tags["Pressed"], false);
    press(&mut desk, "Inspect");
    assert!(!desk.scripts.running());
    assert_eq!(value(&desk, "readout", "Text"), "Waiting for Run");
}

#[test]
fn unload_runs_before_the_next_screen_and_never_on_inspect() {
    let mut desk = demo();
    desk.doc.screens[0]["root"]["properties"]["EventHandlers"]["Unloaded"] =
        json!({"ObjectType":"HmiScriptEventHandler","Script":"VirtualEventModule.Main_OnUnloaded"});
    desk.doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
        .unwrap()
        .extend_from_slice(
            br#"
export function Main_OnUnloaded(item) {
  HMIRuntime.Trace("Leaving " + item.Name);
  Tags("Pressed").Write(true);
}
"#,
        );
    desk.scripts = Scripts::install(&desk.doc);
    run(&mut desk);
    click(&mut desk, "next-screen");
    assert_eq!(desk.tags["Pressed"], true);
    assert_eq!(desk.screen, 1);
    assert_eq!(desk.selected, Some(0));
    assert!(desk.scripts.trace[0].message.ends_with("Leaving Main"));
    desk.choose_screen(0);
    drain(&mut desk);
    desk.choose_screen(1);
    drain(&mut desk);
    assert_eq!(desk.scripts.trace.len(), 2);
    desk.choose_screen(0);
    drain(&mut desk);
    desk.stop_scripts();
    drain(&mut desk);
    assert_eq!(desk.scripts.trace.len(), 2);
}

#[test]
fn unsaved_project_events_require_explicit_review_of_the_draft() -> Result<()> {
    use deifinu::{batch, editor};
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Switch.deifinu");
    editor::create(&root, None)?;
    let mut desk = Desk::default();
    desk.open(&root)?;
    for request in [
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]}),
        json!({"screen":"Panel","operations":[
            {"op":"addItem","type":"HmiButton","name":"Push"},
            {"op":"setEvent","item":"Push","event":"Tapped","action":{"kind":"script","script":"HMIRuntime.Trace('draft');"}}
        ]}),
    ] {
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        desk.apply_checked(request, plan)?;
    }
    let id = text(&nodes(&desk.doc.screens[0])[0]["id"]).to_owned();
    desk.scripts.review = true;
    assert!(desk.allow_scripts().is_err());
    desk.set_simulation(true);
    assert!(desk.allow_scripts().is_err());
    desk.fire(&id, "Tapped", vec![]);
    assert!(desk.scripts.trace.is_empty());
    run(&mut desk);
    desk.fire(&id, "Tapped", vec![]);
    drain(&mut desk);
    assert!(
        desk.scripts
            .trace
            .back()
            .is_some_and(|s| s.message.ends_with("draft")),
        "{:?}",
        desk.scripts.problems
    );
    desk.set_simulation(false);
    assert!(!desk.scripts.running());
    desk.set_simulation(true);
    assert!(desk.allow_scripts().is_err());
    assert!(editor::Project::open(&root)?.screens().is_empty());
    Ok(())
}

#[test]
fn mounting_and_stepping_use_runtime_visibility_even_when_inspect_has_overrides() -> Result<()> {
    let mut desk = demo();
    desk.refresh_scene()?;
    let field = Address {
        route: vec![],
        id: "setpoint".to_owned(),
    };
    let original = desk.tags.clone();
    desk.set_visibility(field.clone(), false);
    desk.refresh_scene()?;
    assert!(!desk.scene.find(&field).unwrap().visible);
    desk.input_at(&field, "Setpoint".into(), Value::from(21));
    assert_eq!(desk.tags, original);
    desk.scripts.problems.clear();
    desk.scripts.operator.manual = true;
    desk.refresh_scene()?;
    assert!(desk.scene.find(&field).unwrap().visible);
    desk.stop_scripts();
    desk.refresh_scene()?;
    assert!(!desk.scene.find(&field).unwrap().visible);
    run(&mut desk);
    assert!(!desk.view.previewing);
    assert!(desk.scene.find(&field).unwrap().visible);
    desk.stop_scripts();
    desk.refresh_scene()?;
    assert!(!desk.scene.find(&field).unwrap().visible);
    desk.switch_screen(1);
    assert!(desk.view.options.visibility.is_empty());
    Ok(())
}

#[test]
fn invalid_line_binding_does_not_displace_a_valid_manual_marker() {
    let mut desk = demo();
    let line = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|node| node["id"] == "hint")
        .unwrap();
    line["objectType"] = json!("HmiLine");
    line["properties"]["Dynamics"] =
        json!({"EndType":{"ObjectType":"HmiTagDynamic","Tag":"Setpoint"}});
    handler(&mut desk, r#"Screen.Items("Hint").EndType = "Arrow";"#);
    desk.set_tag("Setpoint".into(), json!(3));
    run(&mut desk);
    let id = Address {
        id: "hint".into(),
        ..Address::default()
    };
    click(&mut desk, "hold");
    assert_eq!(desk.scene.find(&id).unwrap().properties["EndType"], 2);
    desk.set_tag("Setpoint".into(), json!(4));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&id).unwrap().properties["EndType"], 2);
    desk.set_tag("Setpoint".into(), json!(6));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&id).unwrap().properties["EndType"], 6);
}
