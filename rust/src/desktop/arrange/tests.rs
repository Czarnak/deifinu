use super::*;
use deifinu::{batch, editor};

fn open() -> Result<(tempfile::TempDir, Desk)> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().canonicalize()?.join("Layout.deifinu");
    editor::create(&path, None)?;
    let mut project = Project::open(&path)?;
    for request in [
        json!({"operations":[{"op":"createScreen","name":"Panel","width":400,"height":300}]}),
        json!({"operations":[{"op":"createScreen","name":"Copy","width":400,"height":300}]}),
        json!({"screen":"Panel","operations":[
            {"op":"addItem","type":"HmiRectangle","name":"First","set":{"Left":12,"Top":10,"Width":80,"Height":60}},
            {"op":"addItem","type":"HmiRectangle","name":"Second","set":{"Left":134,"Top":30,"Width":40,"Height":40}},
            {"op":"addItem","type":"HmiTextBox","name":"Label","text":{"en-US":"Conveyor"}}
        ]}),
    ] {
        let plan = batch::apply(&project, &request)?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        project = project.save(plan.changes)?;
    }
    let mut desk = Desk::default();
    desk.open(&path)?;
    desk.switch_screen(desk.doc.screen("Panel")?);
    desk.refresh_scene()?;
    Ok((temp, desk))
}

fn apply(desk: &mut Desk, operations: Vec<Value>) -> Result<()> {
    let request =
        json!({"screen":desk.doc.screens[desk.screen]["sourcePath"],"operations":operations});
    let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    desk.apply_checked(request, plan)?;
    desk.refresh_scene()
}

fn click(desk: &mut Desk, i: usize, extend: bool) {
    let node = nodes(&desk.doc.screens[desk.screen])[i];
    let address = Address {
        id: text(&node["id"]).to_owned(),
        route: vec![],
    };
    desk.arrange_click(Some(address), extend);
}

#[test]
fn shift_selection_keeps_reference_order_and_normal_click_resets_it() -> Result<()> {
    let (_temp, mut desk) = open()?;
    click(&mut desk, 1, false);
    click(&mut desk, 0, true);
    click(&mut desk, 2, true);
    assert_eq!(desk.arranged_indices(), [1, 0, 2]);
    click(&mut desk, 1, true);
    assert_eq!(desk.arranged_indices(), [0, 2]);
    click(&mut desk, 2, true);
    assert_eq!(desk.arranged_indices(), [0]);
    desk.arrange_all();
    assert_eq!(desk.arranged_indices(), [0, 1, 2]);
    click(&mut desk, 1, false);
    assert_eq!(desk.arranged_indices(), [1]);
    desk.arrange_click(None, false);
    assert!(desk.arranged_indices().is_empty());
    Ok(())
}

#[test]
fn alignment_group_order_and_layer_edits_keep_the_original_on_disk() -> Result<()> {
    let (_temp, mut desk) = open()?;
    let project = desk.project.as_ref().unwrap();
    let root = project.root().to_path_buf();
    let before = project.revision();
    click(&mut desk, 1, false);
    click(&mut desk, 0, true);
    let items = selected(&desk.doc.screens[desk.screen], &desk.arranged_indices());
    assert!(groupable(&items));
    for (vertical, expected) in [(false, [122, 102, 82]), (true, [20, 10, 0])] {
        for (fraction, d) in [0., 0.5, 1.].into_iter().zip(expected) {
            let ops = alignment(&desk.scene, &items, vertical, fraction);
            if d == 0 {
                assert!(ops.is_empty());
                continue;
            }
            assert_eq!(ops.len(), 1);
            assert_eq!(ops[0]["item"], "First");
            assert_eq!(ops[0][if vertical { "dy" } else { "dx" }], d);
        }
    }
    let ops = alignment(&desk.scene, &items, true, 0.);
    apply(&mut desk, ops)?;
    assert_eq!(desk.arranged_indices(), [1, 0]);
    apply(
        &mut desk,
        vec![json!({"op":"groupItems","name":"Pair","layer":"Layer_0","items":["Second","First"]})],
    )?;
    assert_eq!(desk.arranged_indices(), [0]);
    click(&mut desk, 1, true);
    let items = selected(&desk.doc.screens[desk.screen], &desk.arranged_indices());
    assert!(items[0].group());
    assert!(items[1].covered);
    assert!(!groupable(&items));
    // Operating on a selected parent and child must include the child once.
    desk.arrange_copy()?;
    let clip = desk
        .arrange
        .clipboard
        .as_ref()
        .unwrap()
        .operation("Layer_0");
    assert_eq!(array(&clip["clipboard"]["items"]).len(), 1);
    apply(
        &mut desk,
        vec![json!({"op":"ungroupItem","item":"Pair","layer":"Layer_0"})],
    )?;
    apply(
        &mut desk,
        vec![
            json!({"op":"orderItem","layer":"Layer_0","item":"First","index":1}),
            json!({"op":"createLayer","index":3}),
            json!({"op":"moveItemToLayer","item":"First","layer":"Layer_0","toLayer":"Layer_3"}),
            json!({"op":"setLayerVisibility","layer":"Layer_3","visible":false}),
        ],
    )?;
    let layers = array(&desk.doc.screens[desk.screen]["root"]["children"]);
    assert_eq!(layers[1]["children"][0]["name"], "First");
    assert_eq!(layers[1]["visible"], false);
    assert_eq!(Project::open(&root)?.revision(), before);
    Ok(())
}

#[test]
fn clipboard_is_a_frozen_same_device_snapshot_with_its_text_library() -> Result<()> {
    let (_temp, mut desk) = open()?;
    click(&mut desk, 2, false);
    desk.arrange_copy()?;
    apply(
        &mut desk,
        vec![json!({"op":"deleteItem","item":"Label","layer":"Layer_0"})],
    )?;
    desk.switch_screen(desk.doc.screen("Copy")?);
    assert!(desk.arranged_indices().is_empty());
    let clip = desk.arrange.clipboard.as_ref().unwrap();
    let project = desk.project.as_ref().unwrap();
    assert!(clip.usable(project, &desk.doc.screens[desk.screen]));
    assert!(!clip.usable(
        project,
        &json!({"sourcePath":"Other/Screens/Copy.screen.hmi.yml"})
    ));
    let operation = clip.operation("Layer_0");
    assert!(text(&operation["clipboard"]["textLibrary"]).contains("Conveyor"));
    apply(&mut desk, vec![operation])?;
    let copy = &desk.doc.screens[desk.screen];
    assert_eq!(nodes(copy)[0]["name"], "Label_Copy");
    let bytes = &desk.doc.files["source/Screens/Copy.screen.TextLibrary.hmi.yml"];
    assert!(std::str::from_utf8(bytes)?.contains("Conveyor"));
    Ok(())
}

#[test]
fn series_preview_verifies_tag_destinations_and_offsets_before_staging() -> Result<()> {
    let (_temp, mut desk) = open()?;
    let path = "source/HMI tags/Signals.hmi.yml";
    // A captured direct binding is supported. A screen-local converter
    // created by setItemBinding cannot be moved to a new series.
    let captured = "#Version: 2.0
Screens:
  Demo:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Motor:
            ObjectType: HmiRectangle
            Left: 12
            Top: 10
            Width: 80
            Height: 60
            Dynamics:
              Visible:
                ObjectType: HmiTagDynamic
                Property: Visible
                Tag: Ready01
";
    apply(
        &mut desk,
        vec![
            json!({"op":"createTagTable","path":path}),
            json!({"op":"upsertInternalTags","path":path,"rows":[
                {"name":"Ready01","dataType":"Bool"},{"name":"Ready02","dataType":"Bool"},{"name":"Ready03","dataType":"Bool"}
            ]}),
            json!({"op":"pasteItems","layer":"Layer_0","clipboard":{"screen":"Demo","source":captured,
                "items":[{"layer":"Layer_0","item":"Motor"}]}}),
            json!({"op":"renameItem","item":"Motor_Copy","name":"Motor01"}),
        ],
    )?;
    let screen = &desk.doc.screens[desk.screen];
    let mut op = series::operation(&selected(screen, &[3])[0]);
    assert_eq!(op["namePattern"], "Motor{n}");
    assert_eq!(op["start"], 2);
    assert_eq!(op["count"], 9);
    assert_eq!(op["padding"], 2);
    assert_eq!(op["dx"], 92);
    op["count"] = json!(2);
    op["dy"] = json!(-2);
    op["tagRules"] = json!([{"from":"Ready01","pattern":"Absent{n}"}]);
    let project = desk.project.as_ref().unwrap();
    let request = |op: &Value| json!({"screen":screen["sourcePath"],"operations":[op]});
    let rejected = batch::apply(project, &request(&op))?;
    assert!(!rejected.success());
    assert!(
        rejected
            .diagnostics
            .iter()
            .any(|d| d["code"] == "tag_not_found"),
        "{:?}",
        rejected.diagnostics
    );
    op["tagRules"][0]["pattern"] = json!("Ready{n}");
    let batch = request(&op);
    let plan = batch::apply(project, &batch)?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    let rows = plan.series_preview.as_ref().unwrap();
    assert_eq!(
        rows[1],
        json!({"index":3,"name":"Motor03","dx":184,"dy":-4,
        "tags":[{"item":"Motor03","from":"Ready01","to":"Ready03"}]})
    );
    let ctx = egui::Context::default();
    ctx.run_ui(Default::default(), |ui| {
        egui::CentralPanel::default().show(ui, |ui| {
            assert!(!series::form(ui, &mut op));
            series::preview(ui, rows);
        });
    })
    .drop_without_applying_deltas();
    let before = Project::open(project.root())?.revision();
    desk.apply_checked(batch, plan)?;
    let items = nodes(&desk.doc.screens[desk.screen]);
    assert_eq!(items[5]["name"], "Motor03");
    assert_eq!(
        items[5]["properties"]["Dynamics"]["Visible"]["Tag"],
        "Ready03"
    );
    assert_eq!(
        Project::open(desk.project.as_ref().unwrap().root())?.revision(),
        before
    );
    Ok(())
}
