use super::*;
use deifinu::{batch, editor};

pub(super) fn stage(project: &Project, operations: Value) -> Result<Project> {
    let request = json!({"screen":"Main","operations":operations});
    let plan = batch::apply(project, &request)?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    project.stage(plan.changes)
}

pub(super) fn example(ops: Value) -> Result<(tempfile::TempDir, Project)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Fields.deifinu");
    editor::create(&root, None)?;
    let p = stage(
        &Project::open(&root)?,
        json!([{"op":"createScreen","name":"Main","width":640,"height":480}]),
    )?;
    Ok((temp, stage(&p, ops)?))
}

fn fixture() -> Value {
    json!({"root":{"children":[
        {"name":"Layer_0","children":[{"name":"Box","objectType":"HmiRectangle","geometry":{},
            "properties":{"BackColor":"0x7f112233","Visible":true}}]},
        {"name":"Layer_1","children":[{"name":"Lamp","objectType":"HmiCircle","geometry":{},
            "properties":{"BackColor":"0x55445566","Visible":false}}]}
    ]}})
}

fn field<'a>(panel: &'a mut Panel, name: &str) -> &'a mut Field {
    panel
        .fields
        .iter_mut()
        .find(|f| f.path == json!([name]))
        .unwrap()
}

#[test]
fn shared_values_intersect_paths_preserve_alpha_and_target_each_layer() {
    let screen = fixture();
    let items = arrange::selected(&screen, &[1, 0]);
    let mut panel = Panel::new(&Document::default(), &screen, &items, "en-US");
    assert!(
        panel
            .fields
            .iter()
            .all(|f| f.path != json!(["Radius"]) && f.path != json!(["Width"]))
    );
    let visible = field(&mut panel, "Visible");
    assert!(visible.input.mixed);
    visible.input.draft = Some("true".into());
    let ops = visible.operations(&items).unwrap();
    assert_eq!(ops.len(), 1);
    assert_eq!(
        ops[0],
        json!({"op":"setTypedProperty","item":"Lamp","layer":"Layer_1","path":["Visible"],"value":true})
    );
    let color = field(&mut panel, "BackColor");
    assert!(color.input.mixed && color.alpha.as_ref().unwrap().mixed);
    color.input.draft = Some("#123456".into());
    let ops = color.operations(&items).unwrap();
    assert_eq!(ops[0]["value"], "#12345655");
    assert_eq!(ops[1]["value"], "#1234567f");
    color.input.draft = None;
    color.alpha.as_mut().unwrap().draft = Some("300".into());
    assert!(color.operations(&items).is_none());
    color.alpha.as_mut().unwrap().draft = Some("128".into());
    let ops = color.operations(&items).unwrap();
    assert_eq!(ops[0]["value"], "#44556680");
    assert_eq!(ops[1]["value"], "#11223380");
}

#[test]
fn a_bound_or_unreadable_secondary_property_cannot_be_written() {
    let mut screen = fixture();
    let secondary = &mut screen["root"]["children"][1]["children"][0]["properties"];
    secondary["Dynamics"] = json!({"Binding":{"Property":".Visible","Tag":"Source"}});
    secondary["BackColor"] = json!("not-a-color");
    let items = arrange::selected(&screen, &[0, 1]);
    let mut panel = Panel::new(&Document::default(), &screen, &items, "en-US");
    for name in ["Visible", "BackColor"] {
        let f = field(&mut panel, name);
        assert!(f.blocked.is_some());
        assert!(f.operations(&items).is_none());
    }
}

#[test]
fn shared_edits_are_one_checked_batch_and_selection_changes_drop_unsubmitted_fields() -> Result<()>
{
    let (_temp, project) = example(json!([
        {"op":"addItem","type":"HmiRectangle","name":"Box"},
        {"op":"addItem","type":"HmiCircle","name":"Lamp"}
    ]))?;
    let mut desk = Desk::default();
    desk.install(Document::from_project(&project)?, Some(project));
    desk.arrange_all();
    let ctx = egui::Context::default();
    let mut frame = ctx.run_ui(
        egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(268., 1000.),
            )),
            ..Default::default()
        },
        |ui| {
            egui::CentralPanel::default().show(ui, |ui| desk.inspector(ui));
        },
    );
    frame.textures_delta.clear();
    let text = frame
        .shapes
        .iter()
        .filter_map(|s| match &s.shape {
            egui::Shape::Text(t) => Some(t.galley.text()),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(text.contains(&"Shared properties"), "{text:?}");
    let screen = &desk.doc.screens[0];
    let items = arrange::selected(screen, &desk.arranged_indices());
    let mut panel = desk.arrange.panel.take().unwrap();
    let f = field(&mut panel, "BackColor");
    f.input.draft = Some("#556677".into());
    let ops = f.operations(&items).unwrap();
    assert_eq!(ops.len(), 2);
    desk.arrange.panel = Some(panel);
    desk.edit_operations(ops);
    let edit = desk.edit.take().unwrap();
    let plan = desk.check_edit(&edit)?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    let request = serde_json::from_str(&edit.input)?;
    desk.apply_checked(request, plan)?;
    assert!(desk.arrange.panel.is_none());
    assert_eq!(desk.arranged_indices(), [0, 1]);
    for item in nodes(&desk.doc.screens[0]) {
        assert_eq!(
            argb(&item["properties"]["BackColor"]).unwrap() & 0xffffff,
            0x556677
        );
    }
    Ok(())
}
