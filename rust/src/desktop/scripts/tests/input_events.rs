use super::*;
use egui::{Event, Key, Modifiers, PointerButton, TouchPhase};

fn bind(desk: &mut Desk, id: &str, events: &[&str]) {
    let item = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|item| item["id"] == id)
        .unwrap();
    let module = desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
        .unwrap();
    for event in events {
        let name = format!("Test_{event}");
        item["properties"]["EventHandlers"][*event] = json!({
            "ObjectType":"HmiScriptEventHandler","Script":format!("VirtualEventModule.{name}"),
        });
        module.extend_from_slice(
            format!(
                r#"
            export function {name}(item, x, y, modifiers, trigger) {{
                HMIRuntime.Trace("{event} " + modifiers + " " + trigger);
            }}
        "#
            )
            .as_bytes(),
        );
    }
    desk.scripts = Scripts::install(&desk.doc);
}

#[test]
fn scripted_focus_dispatches_once_on_change_and_preserves_input_order() {
    let mut desk = demo();
    bind(&mut desk, "setpoint", &["Activated", "Deactivated"]);
    handler(&mut desk, r#"UI.SysFct.SetFocusOnElement("./Setpoint");"#);
    run(&mut desk);
    click(&mut desk, "hold");
    click(&mut desk, "hold");
    assert_eq!(desk.scripts.trace.len(), 1, "{:?}", desk.scripts.problems);
    assert!(desk.scripts.trace[0].message.contains("Activated"));
    desk.stop_scripts();

    let mut desk = demo();
    bind(&mut desk, "setpoint", &["Deactivated"]);
    bind(&mut desk, "hold", &["Activated"]);
    handler(&mut desk, r#"UI.SysFct.SetFocusOnElement("./Setpoint");"#);
    run(&mut desk);
    click(&mut desk, "hold");
    let address = desk
        .scene
        .items
        .iter()
        .find(|h| h.address.id == "hold")
        .unwrap()
        .address
        .clone();
    let mut session = desk.scripts.active.take().unwrap();
    desk.focus_script_item(&mut session, address, 2).unwrap();
    desk.scripts.active = Some(session);
    drain(&mut desk);
    assert_eq!(desk.scripts.trace.len(), 2, "{:?}", desk.scripts.problems);
    assert!(desk.scripts.trace[0].message.contains("Deactivated"));
    assert!(desk.scripts.trace[1].message.contains("Activated"));
}

fn draw(ctx: &egui::Context, desk: &mut Desk, events: Vec<Event>, focused: bool) {
    ctx.run_ui(
        egui::RawInput {
            events,
            focused,
            ..Default::default()
        },
        |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                let (frame, response) =
                    ui.allocate_exact_size(vec2(800., 480.), desk.canvas_sense());
                let hovered = response.hover_pos().and_then(|pos| {
                    let p = pos - frame.min;
                    desk.scene
                        .hit(p.x.into(), p.y.into())
                        .map(|hit| hit.address.clone())
                });
                desk.canvas_events(&response, frame, 1., hovered);
            });
        },
    )
    .drop_without_applying_deltas();
    drain(desk);
}

#[test]
fn touch_release_retains_trigger_and_cancellation_suppresses_taps() {
    let mut desk = demo();
    bind(&mut desk, "hold", &["Down", "Up", "Tapped"]);
    run(&mut desk);
    let ctx = egui::Context::default();
    let pos = egui::pos2(92., 65.);
    let pointer = |pressed| Event::PointerButton {
        pos,
        pressed,
        button: PointerButton::Primary,
        modifiers: Modifiers::NONE,
    };
    let touch = |phase| Event::Touch {
        pos,
        phase,
        id: egui::TouchId(1),
        device_id: egui::TouchDeviceId(1),
        force: None,
    };
    draw(&ctx, &mut desk, vec![], true);
    for phase in [TouchPhase::End, TouchPhase::Cancel] {
        draw(
            &ctx,
            &mut desk,
            vec![
                Event::PointerMoved(pos),
                touch(TouchPhase::Start),
                pointer(true),
            ],
            true,
        );
        draw(&ctx, &mut desk, vec![touch(phase), pointer(false)], true);
    }
    let log = &desk.scripts.trace;
    assert_eq!(log.len(), 5, "{log:?} {:?}", desk.scripts.problems);
    for (line, event) in log.iter().zip(["Down", "Up", "Tapped", "Down", "Up"]) {
        assert!(line.message.ends_with(&format!("{event} 0 1")), "{log:?}");
    }
}

#[test]
fn keyboard_release_uses_current_modifiers_and_blur_only_releases() {
    let mut desk = demo();
    bind(&mut desk, "hold", &["Down", "Up", "Tapped"]);
    run(&mut desk);
    let ctx = egui::Context::default();
    let key = |pressed, modifiers| Event::Key {
        key: Key::Enter,
        physical_key: None,
        pressed,
        repeat: false,
        modifiers,
    };
    desk.scripts.focused = Some(Address {
        route: vec![],
        id: "hold".into(),
    });
    desk.scripts.request_focus = true;
    draw(&ctx, &mut desk, vec![], true);
    draw(&ctx, &mut desk, vec![key(true, Modifiers::NONE)], true);
    draw(&ctx, &mut desk, vec![key(false, Modifiers::SHIFT)], true);
    draw(&ctx, &mut desk, vec![key(true, Modifiers::CTRL)], true);
    draw(&ctx, &mut desk, vec![], false);
    let log = &desk.scripts.trace;
    assert_eq!(log.len(), 5, "{log:?} {:?}", desk.scripts.problems);
    for (line, suffix) in log.iter().zip([
        "Down 0 256",
        "Up 2 256",
        "Tapped 2 256",
        "Down 1 256",
        "Up 1 256",
    ]) {
        assert!(line.message.ends_with(suffix), "{log:?}");
    }
}
