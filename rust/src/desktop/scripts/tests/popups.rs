use super::*;

#[test]
fn closing_restores_the_original_controls_and_module_without_another_load() {
    let mut desk = demo();
    run(&mut desk);
    desk.input_finished("setpoint".into(), "Setpoint".into(), json!(21));
    drain(&mut desk);
    click(&mut desk, "toggle-left");
    desk.zoom = Some(1.25);
    click(&mut desk, "open-popup");
    let popup = &desk.scripts.popup.as_ref().unwrap().1;
    assert_eq!((popup.left, popup.top), (24., 24.));
    assert_eq!(popup.title, "Details panel");
    assert!(!popup.hide_close);
    let ctx = egui::Context::default();
    let _ = ctx.run(Default::default(), |ctx| {
        egui::CentralPanel::default().show(ctx, |ui| desk.canvas(ui).unwrap());
    });
    assert!(desk.scripts.stack_size(egui::Vec2::ZERO).x > 0.);
    click(&mut desk, "close-details");
    assert_eq!(desk.tags["PopupWrites"], 1);
    assert_eq!(desk.zoom, Some(1.25));
    assert_eq!(value(&desk, "readout", "Text"), "21 accepted");
    assert_eq!(value(&desk, "hint", "Visible"), false);
    click(&mut desk, "toggle-left");
    assert!(desk.scripts.trace.back().unwrap().message.ends_with('2'));
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn nested_screens_unwind_independently_and_inspect_drops_the_stack() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"HMIRuntime.UI.SysFct.OpenScreenInPopup("Outer","Main",true,"Parent",0,0,true);"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    assert_eq!(desk.scripts.parents.len(), 1);
    desk.close_popup();
    assert_eq!(desk.scripts.parents.len(), 1);
    click(&mut desk, "open-popup");
    assert_eq!(desk.scripts.parents.len(), 2);
    desk.close_popup();
    drain(&mut desk);
    assert_eq!(desk.scripts.popup.as_ref().unwrap().1.name, "Outer");
    click(&mut desk, "hold");
    assert!(desk.scripts.parents.is_empty() && desk.scripts.popup.is_none());
    click(&mut desk, "hold");
    click(&mut desk, "open-popup");
    assert_eq!(desk.screen, 2);
    desk.stop_scripts();
    assert_eq!(desk.screen, 0);
    assert!(desk.scripts.parents.is_empty() && !desk.scripts.running());
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn invalid_popup_rejects_other_effects_and_duplicate_without_toggle_keeps_state() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"Tags("Pressed").Write(true); HMIRuntime.UI.SysFct.OpenScreenInPopup("../bad","Main",true);"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    assert_eq!(desk.tags["Pressed"], false);
    assert!(desk.scripts.parents.is_empty());
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("Invalid popup")
    );
    let mut desk = demo();
    handler(
        &mut desk,
        r#"HMIRuntime.UI.SysFct.OpenScreenInPopup("Panel","Main",false);"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    click(&mut desk, "hold");
    assert_eq!(desk.scripts.parents.len(), 1);
    desk.choose_screen(1);
    drain(&mut desk);
    assert!(desk.scripts.parents.is_empty() && desk.scripts.popup.is_none());
    assert_eq!(desk.screen, 1);
}

fn details(desk: &mut Desk, code: &str) {
    *desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/Details.screen.VirtualEventModule.hmi.js")
        .unwrap() = format!(
        "export function Details_OnLoaded() {{}} export function CloseDetails_OnDown() {{ {code} }}"
    )
    .into_bytes();
    desk.scripts = Scripts::install(&desk.doc);
}

#[test]
fn parent_qualified_popups_use_mounted_windows_and_branch_relative_paths() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"
        UI.SysFct.OpenScreenInPopup("DetailsPopup", "Details", true, "", 3, 5, true, "/ControlsWindow/Screen");
        UI.SysFct.SetFocusOnElement("\\ControlsWindow\\DetailsPopup\\DetailsStatus");
    "#,
    );
    details(&mut desk, r#"UI.SysFct.ClosePopup("~/");"#);
    run(&mut desk);
    click(&mut desk, "hold");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert_eq!(desk.scripts.branch(), "/ControlsWindow/DetailsPopup");
    assert_eq!(desk.scripts.popup_header(), 0.);
    let address = desk.scripts.focused.as_ref().unwrap();
    assert_eq!(desk.scene.find(address).unwrap().name, "DetailsStatus");
    click(&mut desk, "close-details");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert!(desk.scripts.parents.is_empty() && desk.scripts.popup.is_none());
}

#[test]
fn a_window_opens_a_popup_relative_to_its_own_mount() {
    let mut desk = demo();
    *desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/WindowControls.screen.VirtualEventModule.hmi.js")
        .unwrap() = br#"export function SwitchDisplay_OnDown() {
            UI.SysFct.OpenScreenInPopup("Panel", "Details", true, "", 0, 0, false, "./Screen");
        }"#
    .to_vec();
    details(
        &mut desk,
        r#"UI.SysFct.ClosePopup("/ControlsWindow/Panel");"#,
    );
    run(&mut desk);
    let button = desk
        .scene
        .items
        .iter()
        .find(|h| h.address.id == "switch-display")
        .unwrap()
        .address
        .clone();
    desk.fire_at(&button, "Down", vec![]);
    drain(&mut desk);
    assert_eq!(
        desk.scripts.branch(),
        "/ControlsWindow/Panel",
        "{:?}",
        desk.scripts.problems
    );
    click(&mut desk, "close-details");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert!(desk.scene.find(&button).is_some());
}

#[test]
fn unmounted_or_non_window_parents_cannot_accept_a_popup_or_its_coeffects() {
    for parent in [
        "/Missing",
        "/Setpoint",
        "/ControlsWindow/../../Screen",
        "/DisplayWindow",
    ] {
        let mut desk = demo();
        desk.doc.screens[0]["root"]["children"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|item| item["id"] == "display-window")
            .unwrap()["properties"]["Enabled"] = json!(false);
        handler(
            &mut desk,
            &format!(
                r#"
            Tags("Pressed").Write(true);
            UI.SysFct.OpenScreenInPopup("Test", "Details", true, "", 0, 0, false, "{parent}");
        "#
            ),
        );
        run(&mut desk);
        click(&mut desk, "hold");
        assert!(!desk.scripts.problems.is_empty(), "{parent}");
        assert_eq!(desk.tags["Pressed"], false);
        assert!(desk.scripts.parents.is_empty());
    }
}

#[test]
fn same_leaf_name_on_a_different_branch_is_a_distinct_popup() {
    let mut desk = demo();
    handler(
        &mut desk,
        r#"UI.SysFct.OpenScreenInPopup("DetailsPopup","Main",true,"Outer",0,0,false,"/ControlsWindow");"#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    click(&mut desk, "open-popup");
    assert_eq!(desk.scripts.branch(), "/DetailsPopup");
    assert_eq!(desk.scripts.parents.len(), 2);
    click(&mut desk, "close-details");
    assert_eq!(desk.scripts.branch(), "/ControlsWindow/DetailsPopup");
    click(&mut desk, "hold");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert!(desk.scripts.parents.is_empty());
}

#[test]
fn root_and_popup_change_screen_aliases_have_separate_lifetimes() {
    for window in ["", "//", ".", "~", "~/"] {
        let mut desk = demo();
        details(
            &mut desk,
            &format!(
                r#"
            UI.SysFct.ChangeScreen("Next", "{window}");
            UI.SysFct.SetFocusOnElement("Back screen");
        "#
            ),
        );
        run(&mut desk);
        click(&mut desk, "open-popup");
        click(&mut desk, "close-details");
        assert!(
            desk.scripts.problems.is_empty(),
            "{:?}",
            desk.scripts.problems
        );
        let root = matches!(window, "" | "//");
        assert_eq!(desk.screen, if root { 2 } else { 1 });
        assert_eq!(desk.scripts.branch(), "/DetailsPopup");
        if !root {
            let focus = desk.scripts.focused.as_ref().unwrap();
            assert_eq!(desk.scene.find(focus).unwrap().name, "Back screen");
        }
        desk.close_popup();
        drain(&mut desk);
        assert!(
            desk.scripts.problems.is_empty(),
            "{:?}",
            desk.scripts.problems
        );
        assert_eq!(desk.screen, if root { 1 } else { 0 });
        if root {
            let focus = desk.scripts.focused.as_ref().unwrap();
            assert_eq!(desk.scene.find(focus).unwrap().name, "Back screen");
        }
    }
}

#[test]
fn manual_close_preserves_inflight_effects_before_unloading() {
    let mut desk = demo();
    details(&mut desk, r#"Tags("PopupWrites").Write(42);"#);
    run(&mut desk);
    click(&mut desk, "open-popup");
    desk.fire("close-details", "Down", vec![]);
    desk.run_scripts(&egui::Context::default());
    assert!(desk.scripts.active.as_ref().unwrap().pending.is_some());
    desk.close_popup();
    drain(&mut desk);
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert_eq!(desk.screen, 0);
    assert_eq!(desk.tags["PopupWrites"], 42);
}

#[test]
fn popup_can_change_the_root_and_close_itself_but_not_another_branch() {
    for close in ["~/", "/SomeoneElse"] {
        let mut desk = demo();
        details(
            &mut desk,
            &format!(
                r#"
            Tags("PopupWrites").Write(42);
            UI.SysFct.ChangeScreen("Next", "//");
            UI.SysFct.SetFocusOnElement("/Back screen");
            UI.SysFct.ClosePopup("{close}");
        "#
            ),
        );
        run(&mut desk);
        click(&mut desk, "open-popup");
        click(&mut desk, "close-details");
        if close == "~/" {
            assert_eq!(desk.screen, 1, "{:?}", desk.scripts.problems);
            assert!(desk.scripts.parents.is_empty() && desk.scripts.problems.is_empty());
            assert_eq!(desk.tags["PopupWrites"], 42);
            let focus = desk.scripts.focused.as_ref().unwrap();
            assert_eq!(desk.scene.find(focus).unwrap().name, "Back screen");
        } else {
            assert_eq!(desk.screen, 2);
            assert!(!desk.scripts.problems.is_empty());
            assert_ne!(desk.tags["PopupWrites"], 42);
            desk.close_popup();
            drain(&mut desk);
            assert_eq!(desk.screen, 0);
        }
    }
}
