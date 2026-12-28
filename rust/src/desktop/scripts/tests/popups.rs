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
    assert!(desk.scripts.trace.back().unwrap().ends_with('2'));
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
