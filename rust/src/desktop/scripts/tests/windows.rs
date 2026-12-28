use super::*;

fn target(desk: &Desk, x: f64, y: f64) -> Address {
    let hit = desk.scene.hit(x, y).expect("fixture hit");
    assert!(hit.operable, "{:?}", hit.address);
    hit.address.clone()
}

fn press(desk: &mut Desk, address: &Address) {
    desk.fire_at(address, "Down", vec![]);
    drain(desk);
}

fn controls(desk: &mut Desk, source: &str) {
    *desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/WindowControls.screen.VirtualEventModule.hmi.js")
        .unwrap() = source.as_bytes().to_vec();
    desk.scripts = Scripts::install(&desk.doc);
}

fn twins(desk: &mut Desk) {
    let windows = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap();
    let host = windows
        .iter_mut()
        .find(|item| item["id"] == "display-window")
        .unwrap();
    host["properties"]["Screen"] = json!("WindowControls");
}

#[test]
fn the_demo_navigates_a_sibling_and_runs_only_its_loaded_handler() {
    let mut desk = demo();
    let source = desk.doc.screens.clone();
    run(&mut desk);
    let controls = target(&desk, 110., 406.);
    assert_eq!(controls.id, "switch-display");
    let display = target(&desk, 330., 406.);
    assert_eq!(display.id, "display-start-label");
    press(&mut desk, &controls);
    assert_eq!(desk.screen, 0);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert!(desk.scene.find(&display).is_none());
    assert_eq!(target(&desk, 110., 406.), controls);
    let label = target(&desk, 330., 382.);
    assert_eq!(label.id, "details-status");
    assert_eq!(
        desk.scene.find(&label).unwrap().properties["Text"],
        "Details ready"
    );
    assert_eq!(desk.doc.screens, source);
    desk.stop_scripts();
    desk.refresh_scene().unwrap();
    assert_eq!(target(&desk, 330., 406.), display);
}

#[test]
fn two_windows_share_device_tags_but_isolate_modules_timers_and_item_changes() {
    let mut desk = demo();
    twins(&mut desk);
    controls(
        &mut desk,
        r#"
        let count = 0;
        export function SwitchDisplay_OnDown(item) {
            item.Text = "Count " + (++count);
            Tags("Pressed").Write(true);
            HMIRuntime.Timers.SetTimeout(() => HMIRuntime.Trace("timer " + count), 60000);
        }
    "#,
    );
    run(&mut desk);
    let a = target(&desk, 110., 406.);
    let b = target(&desk, 330., 406.);
    assert_eq!(a.id, b.id);
    assert_ne!(a.route, b.route);
    press(&mut desk, &a);
    assert_eq!(desk.tags["Pressed"], true);
    assert_eq!(
        desk.scene.find(&b).unwrap().properties["Text"],
        "Switch display"
    );
    press(&mut desk, &a);
    press(&mut desk, &b);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "Count 2");
    assert_eq!(desk.scene.find(&b).unwrap().properties["Text"], "Count 1");
    assert_eq!(desk.scripts.active.as_ref().unwrap().timers.len(), 3);
    handler(
        &mut desk,
        r#"UI.SysFct.ChangeScreen("Details","DisplayWindow");"#,
    );
    run(&mut desk);
    press(&mut desk, &a);
    press(&mut desk, &b);
    click(&mut desk, "hold");
    assert_eq!(desk.scripts.active.as_ref().unwrap().timers.len(), 1);
    assert!(!desk.scripts.overlays.screens.contains_key(&b.route));
    press(&mut desk, &a);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "Count 2");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn unload_runs_before_a_window_is_replaced_and_only_for_that_instance() {
    let mut desk = demo();
    twins(&mut desk);
    desk.doc.screens[3]["root"]["properties"]["EventHandlers"]["Unloaded"] =
        json!({"ObjectType":"HmiScriptEventHandler","Script":"VirtualEventModule.Exit"});
    controls(
        &mut desk,
        r#"
        let state = "untouched";
        export function SwitchDisplay_OnDown() {
            state = "clicked";
            UI.SysFct.ChangeScreen("Details",".");
        }
        export function Exit() { HMIRuntime.Trace("closing " + state); }
    "#,
    );
    run(&mut desk);
    let a = target(&desk, 110., 406.);
    let b = target(&desk, 330., 406.);
    press(&mut desk, &a);
    assert_eq!(desk.scripts.trace.len(), 1, "{:?}", desk.scripts.problems);
    assert!(desk.scripts.trace[0].message.ends_with("closing clicked"));
    assert!(desk.scene.find(&a).is_none());
    assert!(desk.scene.find(&b).is_some());
    desk.choose_screen(1);
    drain(&mut desk);
    assert_eq!(desk.scripts.trace.len(), 2);
    assert!(desk.scripts.trace[1].message.ends_with("closing untouched"));
}

#[test]
fn invalid_nested_navigation_rejects_all_effects_without_modifying_other_screens() {
    for path in [
        "../../DisplayWindow",
        "../Hold",
        "../Unknown",
        "../ControlsWindow",
    ] {
        let mut desk = demo();
        controls(
            &mut desk,
            &format!(
                r#"
            export function SwitchDisplay_OnDown() {{
                Tags("Pressed").Write(true);
                UI.SysFct.ChangeScreen("Main","{path}");
            }}
        "#
            ),
        );
        run(&mut desk);
        let hit = target(&desk, 110., 406.);
        press(&mut desk, &hit);
        assert_eq!(desk.tags["Pressed"], false, "{path}");
        assert_eq!(desk.scripts.problems.len(), 1);
        assert_eq!(desk.screen, 0);
    }
}

#[test]
fn sibling_controls_with_the_same_event_only_change_the_clicked_instance() {
    let mut desk = demo();
    let def = desk.doc.definitions.values_mut().next().unwrap();
    let props = &mut def["screenItems"][0]["properties"];
    props["Width"] = json!(84);
    let mut second = def["screenItems"][0].clone();
    second["elementId"] = json!(2);
    second["properties"]["Name"] = json!("Second");
    second["properties"]["Left"] = json!(92);
    def["screenItems"].as_array_mut().unwrap().push(second);
    def["scriptModules"][0]["scripts"][0]["code"] = json!(
        r#"
        export function Toggle_OnDown(item) {
            item.Text=item.Name+" "+(++toggleCount);
            Tags.SysFct.InvertBitInTag("Bits",0);
        }
    "#
    );
    let originals = desk.doc.definitions.clone();
    desk.scripts = Scripts::install(&desk.doc);
    run(&mut desk);
    let left = target(&desk, 49., 20.);
    let second = target(&desk, 132., 20.);
    let right = target(&desk, 351., 20.);
    assert_eq!(left.id, "1");
    assert_eq!(second.id, "2");
    assert_ne!(right.route, second.route);
    press(&mut desk, &second);
    assert_eq!(desk.tags["LeftBits"], 1);
    assert_eq!(desk.tags["RightBits"], 0);
    assert_eq!(
        desk.scene.find(&second).unwrap().properties["Text"],
        "Second 1"
    );
    assert_eq!(
        desk.scene.find(&left).unwrap().properties["Text"],
        "Toggle bit"
    );
    assert_eq!(
        desk.scene.find(&right).unwrap().properties["Text"],
        "Toggle bit"
    );
    press(&mut desk, &left);
    press(&mut desk, &right);
    assert_eq!(
        desk.scene.find(&left).unwrap().properties["Text"],
        "Toggle bit 2"
    );
    assert_eq!(
        desk.scene.find(&right).unwrap().properties["Text"],
        "Second 1"
    );
    desk.stop_scripts();
    desk.refresh_scene().unwrap();
    assert_eq!(
        desk.scene.find(&second).unwrap().properties["Text"],
        "Toggle bit"
    );
    assert_eq!(desk.doc.definitions, originals);
}

#[test]
fn focus_paths_and_direct_screen_assignments_target_the_correct_window() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"UI.SysFct.SetFocusOnElement("~/ControlsWindow/Switch display");"#,
    );
    run(&mut desk);
    let hit = target(&desk, 110., 406.);
    click(&mut desk, "hold");
    assert_eq!(desk.inspected.as_ref(), Some(&hit));
    assert_eq!(desk.scripts.focused.as_ref(), Some(&hit));
    desk.stop_scripts();
    let mut desk = demo();
    handler(
        &mut desk,
        r#"Screen.Items("ControlsWindow").Screen = "Details";"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    assert_eq!(target(&desk, 110., 382.).id, "details-status");
    assert_eq!(target(&desk, 330., 406.).id, "display-start-label");
    assert_eq!(desk.screen, 0);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn cross_device_and_ambiguous_window_destinations_remain_off_limits() {
    for cross_device in [true, false] {
        let mut desk = demo();
        if cross_device {
            desk.doc.screens[2]["sourcePath"] = json!("Remote/Screens/Details.screen.hmi.yml");
        } else {
            let mut other = desk.doc.screens[2].clone();
            other["sourcePath"] = json!("Simulator/Screens/Copy.screen.hmi.yml");
            desk.doc.screens.push(other);
        }
        desk.scripts = Scripts::install(&desk.doc);
        desk.scripts.review = true;
        desk.allow_scripts().unwrap();
        drain(&mut desk);
        let hit = target(&desk, 110., 406.);
        let prior = desk.scripts.problems.len();
        press(&mut desk, &hit);
        assert_eq!(target(&desk, 330., 406.).id, "display-start-label");
        assert_eq!(desk.scripts.problems.len(), prior + 1);
    }
}

#[test]
fn egui_press_and_release_use_local_coordinates_even_outside_the_window() {
    let mut desk = demo();
    desk.doc.screens[3]["root"]["children"][0]["properties"]["EventHandlers"]["Up"] =
        json!({"ObjectType":"HmiScriptEventHandler","Script":"VirtualEventModule.Release"});
    controls(
        &mut desk,
        r#"
        export function SwitchDisplay_OnDown(item,x,y){ HMIRuntime.Trace("Down " + x + " " + y); }
        export function Release(item,x,y){ HMIRuntime.Trace("Up " + x + " " + y); }
    "#,
    );
    run(&mut desk);
    let ctx = egui::Context::default();
    theme(&ctx);
    desk.zoom = Some(1.);
    let frame = |desk: &mut Desk, events| {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(1440., 1000.),
            )),
            events,
            ..Default::default()
        };
        let mut output = ctx.run_ui(input, |ui| desk.draw(ui));
        output.textures_delta.clear();
        output
    };
    frame(&mut desk, vec![]);
    let output = frame(&mut desk, vec![]);
    let id = desk.texture.as_ref().unwrap().id();
    let bounds = ctx
        .tessellate(output.shapes, output.pixels_per_point)
        .into_iter()
        .find_map(|s| match s.primitive {
            egui::epaint::Primitive::Mesh(m) if m.texture_id == id => Some(m.calc_bounds()),
            _ => None,
        })
        .unwrap();
    for (x, pressed) in [(110., true), (330., false)] {
        let pos = bounds.min + vec2(x, 406.);
        frame(
            &mut desk,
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
        drain(&mut desk);
    }
    assert_eq!(desk.scripts.trace.len(), 2, "{:?}", desk.scripts.problems);
    assert!(
        desk.scripts.trace[0].message.ends_with("Down 86 40"),
        "{:?}",
        desk.scripts.trace
    );
    assert!(
        desk.scripts.trace[1].message.ends_with("Up 306 40"),
        "{:?}",
        desk.scripts.trace
    );
}

#[test]
fn an_empty_window_can_open_and_focus_a_child_in_one_handler() {
    let mut desk = demo();
    let node = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == "display-window")
        .unwrap();
    node["properties"]["Screen"] = json!("");
    controls(
        &mut desk,
        r#"
        export function SwitchDisplay_OnDown() {
            UI.SysFct.ChangeScreen("Details","../DisplayWindow");
            UI.SysFct.SetFocusOnElement("../DisplayWindow/DetailsStatus");
        }
    "#,
    );
    run(&mut desk);
    let controls = target(&desk, 110., 406.);
    press(&mut desk, &controls);
    assert_eq!(
        desk.scripts.focused.as_ref(),
        Some(&target(&desk, 330., 382.)),
        "{:?}",
        desk.scripts.problems
    );
    assert_eq!(desk.inspected.as_ref().unwrap().id, "details-status");
    assert_eq!(desk.screen, 0);
}

#[test]
fn remount_keeps_a_failed_child_disabled_without_poisoning_a_sibling() {
    let mut desk = demo();
    twins(&mut desk);
    controls(
        &mut desk,
        r#"
        export function SwitchDisplay_OnDown() {
            if (!Tags("Pressed").Read()) throw new Error("cancel");
            HMIRuntime.Trace("operated");
        }
    "#,
    );
    run(&mut desk);
    let left = target(&desk, 110., 406.);
    let right = target(&desk, 330., 406.);
    press(&mut desk, &left);
    assert_eq!(desk.scripts.problems.len(), 1);
    desk.set_tag("Pressed".into(), json!(true));
    desk.choose_screen(1);
    drain(&mut desk);
    desk.choose_screen(0);
    drain(&mut desk);
    press(&mut desk, &left);
    assert!(desk.scripts.trace.is_empty());
    press(&mut desk, &right);
    assert!(
        desk.scripts
            .trace
            .back()
            .unwrap()
            .message
            .ends_with("operated")
    );
}

#[test]
fn a_scenario_seeds_only_the_named_instance_and_is_rejected_as_a_unit_if_stale() {
    let mut desk = demo();
    let mut doc = std::mem::take(&mut desk.doc);
    let plate = "faceplates/BitToggle/1.0/definition.json";
    let def = doc.definitions.get_mut(plate).unwrap();
    def["localTags"].as_array_mut().unwrap().push(json!({
        "name":"Private","dataType":"Int","startValue":"5"
    }));
    def["scriptModules"][0]["scripts"][0]["code"] = json!(
        r#"
        export function Toggle_OnDown(){
            Tags.SysFct.IncreaseTag("Private",1);
        }
    "#
    );
    doc.files
        .insert(plate.into(), serde_json::to_vec(def).unwrap());
    let hashes =
        [plate, "screens/Main.json"].map(|p| (p, deifinu::hash::sha256_hex(&doc.files[p])));
    let hashes = BTreeMap::from(hashes);
    let left = vec![deifinu::render::Step {
        item_id: "toggle-left".into(),
        target_path: plate.into(),
    }];
    let right = vec![deifinu::render::Step {
        item_id: "toggle-right".into(),
        target_path: plate.into(),
    }];
    doc.scenarios = vec![json!({
        "schemaVersion":"0.6","name":"Placed input",
        "values":{"Pressed":true},"user":{"name":"Offline","roles":["Can operate"]},
        "instances":[{"rootScreen":doc.screens[0]["sourcePath"],"route":left,
                      "contentHashes":hashes,"values":{"Private":12}}]
    })];
    desk.install(doc, None);
    assert_eq!(desk.tags["Pressed"], true);
    assert_eq!(desk.scripts.user, "Offline");
    run(&mut desk);
    click(&mut desk, "toggle-left");
    click(&mut desk, "toggle-right");
    assert_eq!(desk.scripts.overlays.locals[&left]["Private"], 13);
    assert_eq!(desk.scripts.overlays.locals[&right]["Private"], 6);
    desk.stop_scripts();
    assert_eq!(desk.scripts.overlays.locals[&left]["Private"], 12);
    assert!(!desk.scripts.overlays.locals.contains_key(&right));
    assert_eq!(
        desk.doc.scenarios[0]["instances"][0]["values"]["Private"],
        12
    );
    run(&mut desk);
    desk.doc.files.get_mut(plate).unwrap().push(b' ');
    desk.apply_scenario();
    assert!(desk.scenario.is_none() && !desk.scripts.running());
    assert!(desk.scripts.user.is_empty() && desk.scripts.roles.is_empty());
    assert!(desk.inputs.is_empty() && desk.scripts.overlays.locals.is_empty());
    assert_eq!(desk.tags["Pressed"], false);
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("content has changed")
    );
}

#[test]
fn a_protected_compiled_dynamic_cannot_run_or_stop_unrelated_controls() {
    let mut desk = demo();
    let def = desk.doc.definitions.values_mut().next().unwrap();
    let protected = &mut def["screenItems"][0];
    protected["properties"]["Authorization"] = json!("Protected");
    protected["dynamics"] = json!({"Width":{"dynamicType":"ScriptDynamic","scriptDynamic":{
        "tagTriggerMode":"Automatic","scriptHandler":{"objectId":1,"elementId":1}
    }}});
    desk.scripts = Scripts::install(&desk.doc);
    desk.scripts.review = true;
    desk.allow_scripts().unwrap();
    drain(&mut desk);
    assert!(desk.scripts.running());
    assert_eq!(desk.tags["LeftBits"], 0);
    assert_eq!(desk.tags["RightBits"], 0);
    assert!(desk.scripts.trace.is_empty());
    assert!(desk.scripts.overlays.properties.is_empty());
    click(&mut desk, "hold");
    assert_eq!(desk.tags["Pressed"], true);
}

#[test]
fn manual_writes_release_per_property_even_when_a_binding_hides_the_item() {
    let mut desk = demo();
    let dynamics = json!({
        "visibility": {"Property":".Visible", "ObjectType":"HmiTagDynamic", "Tag":"Pressed"},
        "BackColor": {"ObjectType":"HmiFlashingDynamic", "FlashingCondition":"Always",
            "FlashingRate":"Fast", "Value":0xff0000ff_u32, "AlternateValue":0xffff0000_u32}
    });
    let hint = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|node| node["id"] == "hint")
        .unwrap();
    hint["properties"]["Dynamics"] = dynamics.clone();
    handler(
        &mut desk,
        r#"
        const hint = Screen.Items("Hint");
        hint.Visible = true;
        hint.BackColor = 0xff00ff00;
        hint.Top = 30;
    "#,
    );
    desk.set_tag("Pressed".into(), json!(true));
    run(&mut desk);
    let id = Address {
        id: "hint".into(),
        ..Address::default()
    };
    click(&mut desk, "hold");
    assert_eq!(
        desk.scene.find(&id).unwrap().properties["BackColor"],
        0xff00ff00_u32
    );
    assert_eq!(value(&desk, "hint", "Dynamics"), &dynamics);
    desk.set_tag("Pressed".into(), json!(false));
    drain(&mut desk);
    assert!(desk.scene.find(&id).is_none());
    assert_eq!(
        desk.scripts.overlays.properties[&id],
        json!({"BackColor":0xff00ff00_u32})
    );
    desk.phases = deifinu::render::FlashPhases::at(Duration::from_millis(500));
    desk.invalidate();
    drain(&mut desk);
    assert!(!desk.scripts.overlays.properties.contains_key(&id));
    desk.set_tag("Pressed".into(), json!(true));
    drain(&mut desk);
    let props = &desk.scene.find(&id).unwrap().properties;
    assert_eq!(props["BackColor"], 0xffff0000_u32);
    assert_eq!(props["Top"], 30);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn manual_writes_in_repeated_windows_follow_resolved_values_not_input_changes() {
    let mut desk = demo();
    twins(&mut desk);
    desk.doc.screens[3]["root"]["children"][0]["properties"]["Dynamics"] = json!({
        "Text": {"ObjectType":"HmiTagDynamic", "Tag":"Setpoint",
           "ValueConverter":{"ConditionType":"Range", "Default":"high",
              "Entries":[{"RangeType":"To", "To":20, "Value":"low"}]}}
    });
    controls(
        &mut desk,
        r#"
        export function SwitchDisplay_OnDown(item) {
            item.Text = item.Text === "manual" ? "read back" : "manual";
            item.Top = 15;
        }
    "#,
    );
    desk.set_tag("Setpoint".into(), json!(12));
    run(&mut desk);
    let a = target(&desk, 110., 406.);
    let b = target(&desk, 330., 406.);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "low");
    press(&mut desk, &a);
    desk.set_tag("Setpoint".into(), json!(19));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "manual");
    assert_eq!(desk.scene.find(&b).unwrap().properties["Text"], "low");
    press(&mut desk, &a);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "read back");
    desk.set_tag("Setpoint".into(), json!(24));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "high");
    assert_eq!(desk.scene.find(&b).unwrap().properties["Text"], "high");
    desk.set_tag("Setpoint".into(), json!(12));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&a).unwrap().properties["Text"], "low");
    assert_eq!(desk.scene.find(&a).unwrap().properties["Top"], 15);
    assert_eq!(desk.scene.find(&b).unwrap().properties["Top"], 19);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn manual_writes_on_faceplates_only_release_in_the_changed_alias_scope() {
    let mut desk = demo();
    let def = desk.doc.definitions.values_mut().next().unwrap();
    def["screenItems"][0]["dynamics"] = json!({
        "Left": {"dynamicType":"TagDynamic", "tagDynamic":{"tag":{"name":"Bits"}}}
    });
    def["scriptModules"][0]["scripts"][0]["code"] =
        json!(r#"export function Toggle_OnDown(item) { item.Left = 11; item.Text = "held"; }"#);
    desk.scripts = Scripts::install(&desk.doc);
    run(&mut desk);
    let left = target(&desk, 49., 20.);
    let right = target(&desk, 351., 20.);
    press(&mut desk, &left);
    press(&mut desk, &right);
    assert_eq!(desk.scene.find(&left).unwrap().properties["Left"], 11);
    desk.set_tag("LeftBits".into(), json!(7));
    drain(&mut desk);
    let props = &desk.scene.find(&left).unwrap().properties;
    assert_eq!(props["Left"], 7);
    assert_eq!(props["Text"], "held");
    assert_eq!(desk.scene.find(&right).unwrap().properties["Left"], 11);
    assert_eq!(
        desk.scripts.overlays.properties[&left],
        json!({"Text":"held"})
    );
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn manual_writes_wait_for_a_valid_result_and_forget_retired_placements() {
    let mut desk = demo();
    desk.doc.screens[3]["root"]["children"][0]["properties"]["Dynamics"] = json!({
        "Text": {"ObjectType":"HmiTagDynamic", "Tag":"Setpoint",
           "ValueConverter":{"ConditionType":"Range", "Default":"ready",
              "Entries":[{"RangeType":"To", "To":20, "Value":9}]}}
    });
    controls(
        &mut desk,
        r#"export function SwitchDisplay_OnDown(item) { item.Text = "manual"; }"#,
    );
    handler(
        &mut desk,
        r#"UI.SysFct.ChangeScreen("Details","ControlsWindow");"#,
    );
    desk.set_tag("Setpoint".into(), json!(12));
    run(&mut desk);
    let id = target(&desk, 110., 406.);
    press(&mut desk, &id);
    desk.set_tag("Setpoint".into(), json!(19));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&id).unwrap().properties["Text"], "manual");
    desk.set_tag("Setpoint".into(), json!(24));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&id).unwrap().properties["Text"], "ready");
    press(&mut desk, &id);
    assert!(
        desk.scripts
            .active
            .as_ref()
            .unwrap()
            .manual_inputs
            .contains_key(&id)
    );
    click(&mut desk, "hold");
    assert!(
        !desk
            .scripts
            .active
            .as_ref()
            .unwrap()
            .manual_inputs
            .contains_key(&id)
    );
    assert!(!desk.scripts.overlays.properties.contains_key(&id));
}

#[test]
fn manual_writes_release_on_newly_revealed_children_before_script_dispatch() {
    let mut desk = demo();
    let children = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap();
    let hint = children
        .iter_mut()
        .find(|node| node["id"] == "hint")
        .unwrap();
    hint["properties"]["Dynamics"] = json!({
        "Top":{"ObjectType":"HmiTagDynamic", "Tag":"Setpoint"}
    });
    *hint = json!({
        "id":"group", "name":"Panel", "objectType":"HmiGroup", "kind":"group", "geometry":{},
        "properties":{"Width":440, "Height":280, "Dynamics":{
            "Visible":{"ObjectType":"HmiTagDynamic", "Tag":"Pressed"}
        }},
        "children":[hint]
    });
    handler(
        &mut desk,
        r#"
        if (Tags("Pressed").Read()) Screen.Items("Hint").Top = 42;
        else Screen.Items("Panel").Visible = false;
    "#,
    );
    desk.set_tag("Setpoint".into(), json!(30));
    desk.set_tag("Pressed".into(), json!(true));
    run(&mut desk);
    let id = Address {
        id: "hint".into(),
        ..Address::default()
    };
    click(&mut desk, "hold");
    assert_eq!(desk.scene.find(&id).unwrap().properties["Top"], 42);
    desk.set_tag("Pressed".into(), json!(false));
    drain(&mut desk);
    click(&mut desk, "hold");
    assert!(desk.scene.find(&id).is_none());
    desk.set_tag("Setpoint".into(), json!(65));
    desk.set_tag("Pressed".into(), json!(true));
    drain(&mut desk);
    assert_eq!(desk.scene.find(&id).unwrap().properties["Top"], 65);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}
