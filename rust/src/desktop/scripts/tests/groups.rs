use super::*;

fn grouped() -> Desk {
    let mut desk = demo();
    let hint = &mut desk.doc.screens[0]["root"]["children"][6];
    assert_eq!(hint["id"], "hint");
    *hint = json!({
        "kind":"group", "objectType":"HmiGroup", "id":"outer", "name":"Panel",
        "properties":{}, "geometry":null, "children":[{
            "kind":"group", "objectType":"HmiGroup", "id":"inner", "name":"Content",
            "properties":{"Visible":"True","Enabled":1}, "children":[hint]
        }]
    });
    desk
}

fn address(id: &str) -> Address {
    Address {
        id: id.into(),
        ..Address::default()
    }
}

#[test]
fn nested_groups_toggle_without_geometry_and_read_own_values_when_hidden() {
    let mut desk = grouped();
    handler(
        &mut desk,
        r#"
        const panel = Screen.Items("Panel");
        const inner = Screen.Items("Content");
        const hint = Screen.Items("Hint");
        if (inner.Visible !== true || inner.Enabled !== true ||
            hint.Visible !== true || hint.Enabled !== true) throw "inherited flags";
        panel.Visible = !panel.Visible;
        panel.Enabled = !panel.Enabled;
    "#,
    );
    let source = desk.doc.screens.clone();
    run(&mut desk);
    let hint = address("hint");
    assert!(desk.scene.find(&hint).unwrap().operable);
    click(&mut desk, "hold");
    let panel = &scope::screen(&desk, &vec![], 0)["root"]["children"][6]["properties"];
    assert_eq!(panel["Visible"], false);
    assert_eq!(panel["Enabled"], false);
    assert!(desk.scene.find(&hint).is_none());
    desk.set_tag("Setpoint".into(), json!(21));
    drain(&mut desk);
    assert!(desk.scene.find(&hint).is_none());
    click(&mut desk, "hold");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    let panel = &scope::screen(&desk, &vec![], 0)["root"]["children"][6]["properties"];
    assert_eq!(panel["Visible"], true);
    assert_eq!(panel["Enabled"], true);
    assert!(desk.scene.find(&hint).unwrap().operable);
    assert_eq!(source, desk.doc.screens);
}

#[test]
fn revealing_exported_hidden_group_restores_inherited_visibility_only() {
    let mut desk = grouped();
    let panel = &mut desk.doc.screens[0]["root"]["children"][6];
    panel["properties"]["Visible"] = json!("False");
    panel["visible"] = json!(false);
    let inner = &mut panel["children"][0];
    inner["visible"] = json!(false);
    inner["children"][0]["visible"] = json!(false);
    inner["children"].as_array_mut().unwrap().push(json!({
        "id":"hidden","name":"Hidden","objectType":"HmiButton","kind":"item","visible":false,
        "geometry":{}, "properties":{"Visible":false,"Width":10,"Height":12}
    }));
    handler(
        &mut desk,
        r#"
        const group = Screen.Items("Panel");
        group.Visible = !group.Visible;
        group.Enabled = !group.Enabled;
    "#,
    );
    run(&mut desk);
    assert!(desk.scene.find(&address("hint")).is_none());
    click(&mut desk, "hold");
    let child = desk.scene.find(&address("hint")).unwrap();
    assert!(child.own_visible && child.visible && !child.operable);
    assert!(desk.scene.find(&address("hidden")).is_none());
}

#[test]
fn duplicate_names_ids_and_protected_groups_are_out_of_scope() -> Result<()> {
    let mut desk = grouped();
    let children = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap();
    let mut duplicate = children[6].clone();
    duplicate["id"] = json!("duplicate");
    duplicate["children"] = json!([]);
    children.push(duplicate);
    children.push(json!({"id":"guard","name":"Protected","kind":"group","objectType":"HmiGroup",
        "properties":{"Authorization":"Operate"},"children":[
            {"id":"blocked","name":"Secret","kind":"group","objectType":"HmiGroup","properties":{}},
            {"id":"inner","name":"Duplicate ID","kind":"group","objectType":"HmiGroup","properties":{}}
        ]}));
    let binding = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .find(|b| b.item == "hold")
        .unwrap();
    let call = scope::snapshot_at(&desk, binding, &BTreeMap::new(), &vec![])?;
    assert!(call.items.contains_key("Hold"));
    for key in ["Panel", "Protected", "Secret", "Content", "Hint"] {
        assert!(!call.items.contains_key(key), "{key}");
        assert!(!call.writable.contains_key(key));
    }
    let mut screen = desk.doc.screens[0].clone();
    let writes = ["Panel", "Secret", "Content"].map(|name| Property {
        item: name.into(),
        property: "Visible".into(),
        value: json!(false),
    });
    scope::apply_properties(&mut screen, writes.into(), &vec![], &mut BTreeMap::new());
    assert!(
        screen["root"]["children"]
            .as_array()
            .unwrap()
            .iter()
            .all(|n| n["properties"]["Visible"] != false)
    );
    Ok(())
}

#[test]
fn unsupported_group_writes_and_focus_fail_in_worker_or_at_host_replay() -> Result<()> {
    let mut desk = grouped();
    handler(
        &mut desk,
        r#"
        try { Screen.Items("Panel").Text = "forbidden"; } catch {
            HMIRuntime.Trace("worker refused");
        }
    "#,
    );
    run(&mut desk);
    click(&mut desk, "hold");
    assert!(
        desk.scripts
            .trace
            .back()
            .unwrap()
            .message
            .ends_with("worker refused")
    );
    let binding = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .find(|b| b.item == "hold")
        .unwrap();
    let call = scope::snapshot_at(&desk, binding, &BTreeMap::new(), &vec![])?;
    let pending = Pending {
        context: 0,
        request: Request {
            timer: None,
            index: 0,
            depth: 1,
            args: vec![],
            changes: Default::default(),
        },
        tags: call.tags,
        writable: call.writable,
        changed: Default::default(),
    };
    for (name, key, value) in [
        ("Panel", "Text", json!("bad")),
        ("Panel", "BackColor", json!(0)),
        ("Hold", "StartType", json!(1)),
        ("Main", "Visible", json!(false)),
    ] {
        let mut report = Report {
            properties: vec![Property {
                item: name.into(),
                property: key.into(),
                value,
            }],
            ..Report::default()
        };
        assert!(
            scope::validate_at(
                &desk,
                &pending,
                binding,
                &BTreeMap::new(),
                &mut report,
                &vec![]
            )
            .is_err()
        );
    }
    assert!(desk.scene.find(&address("outer")).unwrap().operable);
    assert!(placements::object_path(&desk.scene, &vec![], "Panel").is_err());
    assert_eq!(
        placements::object_path(&desk.scene, &vec![], "Hint")?,
        address("hint")
    );
    Ok(())
}
