use super::*;

fn frame(desk: &mut Desk) {
    let ctx = egui::Context::default();
    ctx.run_ui(
        egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(850., 720.),
            )),
            ..Default::default()
        },
        |ui| {
            egui::Panel::left("navigator").show(ui, |ui| desk.navigator(ui));
            egui::CentralPanel::default().show(ui, |ui| desk.inspector(ui));
        },
    )
    .drop_without_applying_deltas();
}

#[test]
fn nested_screens_retain_their_own_source_and_reject_stale_instances() -> Result<()> {
    let mut desk = Desk::default();
    desk.script_demo()?;
    desk.refresh_scene()?;
    let target = desk.scene.hit(110., 406.).unwrap().address.clone();
    desk.select_address(target.clone());
    let s = Inspection::from(&desk).unwrap();
    assert_eq!(s.address.id, "switch-display");
    let Owner::Screen(_, screen) = s.owner else {
        panic!()
    };
    assert_eq!(screen["sourcePath"], target.route[0].target_path);
    assert_eq!(s.node["id"], target.id);
    assert!(!s.editable(&desk));
    frame(&mut desk);
    let mut invalid = target.clone();
    invalid.route[0].target_path = "Other/Screens/Fake.screen.hmi.yml".into();
    desk.select_address(invalid);
    assert!(Inspection::from(&desk).is_none());
    // Build the ambiguous scene from its source, including the address index.
    let children = desk.doc.screens[3]["root"]["children"]
        .as_array_mut()
        .unwrap();
    children.push(children[0].clone());
    desk.invalidate();
    desk.refresh_scene()?;
    desk.select_address(target);
    assert!(Inspection::from(&desk).is_none());
    Ok(())
}

#[test]
fn repeated_faceplates_keep_independent_overlays_and_one_retained_definition() -> Result<()> {
    let mut desk = Desk::default();
    desk.script_demo()?;
    desk.refresh_scene()?;
    let left = desk.scene.hit(110., 20.).unwrap().address.clone();
    let right = desk.scene.hit(330., 20.).unwrap().address.clone();
    assert_eq!(left.id, right.id);
    assert_ne!(left.route, right.route);
    desk.scripts
        .overlays
        .properties
        .insert(left.clone(), json!({"Text":"Only left"}));
    desk.invalidate();
    desk.refresh_scene()?;
    for (address, changed) in [(left, true), (right, false)] {
        desk.select_address(address.clone());
        let s = Inspection::from(&desk).unwrap();
        assert_eq!(s.props["Text"] == "Only left", changed);
        assert_ne!(s.node["properties"]["Text"], "Only left");
        let Owner::Definition(path, def) = s.owner else {
            panic!()
        };
        assert_eq!(path, address.route[0].target_path);
        assert_eq!(def["type"], "BitToggle");
        assert!(!s.can_write("ProcessValue", &json!({})));
        frame(&mut desk);
        let host = Address {
            id: address.route[0].item_id.clone(),
            route: vec![],
        };
        desk.select_address(host.clone());
        let s = Inspection::from(&desk).unwrap();
        assert_eq!(s.address, host);
        assert_eq!(s.content(&desk.scene).unwrap().address.route, address.route);
    }
    Ok(())
}

#[test]
fn only_operable_direct_nested_io_offers_input() -> Result<()> {
    let mut desk = Desk::default();
    desk.script_demo()?;
    let field = nodes(&desk.doc.screens[0])
        .into_iter()
        .find(|node| node["id"] == "setpoint")
        .unwrap()
        .clone();
    let target = desk
        .doc
        .screens
        .iter_mut()
        .find(|screen| screen["name"] == "WindowControls")
        .unwrap();
    target["root"]["children"]
        .as_array_mut()
        .unwrap()
        .push(field);
    desk.refresh_scene()?;
    let address = desk
        .scene
        .items
        .iter()
        .find(|hit| hit.address.id == "setpoint" && !hit.address.route.is_empty())
        .unwrap()
        .address
        .clone();
    desk.select_address(address.clone());
    let selected = Inspection::from(&desk).unwrap();
    let binding = &selected.node["properties"]["Dynamics"]["ProcessValue"];
    assert!(selected.can_write("ProcessValue", binding));
    assert!(!selected.can_write("Text", binding));
    desk.input_at(&address, "Setpoint".into(), json!(21));
    assert_eq!(desk.tags["Setpoint"], 21);
    desk.scene
        .items
        .iter_mut()
        .find(|h| h.address == address)
        .unwrap()
        .operable = false;
    let selected = Inspection::from(&desk).unwrap();
    let binding = &selected.node["properties"]["Dynamics"]["ProcessValue"];
    assert!(!selected.can_write("ProcessValue", binding));
    Ok(())
}
