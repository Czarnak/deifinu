use super::*;
use deifinu::{batch, editor};
use egui::{Event, Key, Modifiers, PointerButton, Rect};

fn start(root: &Path) -> Result<Project> {
    editor::create(root, None)?;
    let project = Project::open(root)?;
    let plan = batch::apply(
        &project,
        &json!({"operations":[{"op":"createScreen","name":"Panel","width":320,"height":200}]}),
    )?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    project.save(plan.changes)
}

#[test]
fn every_offered_catalogue_item_can_be_staged_in_the_chosen_layer() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Catalog.deifinu");
    let project = start(&root)?;
    let doc = Document::from_project(&project)?;
    let palette = tools(&doc);
    assert_eq!(palette.len(), 18);
    assert!(palette.iter().any(|t| t.matches("slider")));
    let mut ops = vec![json!({"op":"createLayer","index":2})];
    for tool in &palette {
        let op = tool.operation(&doc.screens[0], "Layer_2", [31, 42]);
        if tool.kind == "HmiCircle" || tool.kind == "HmiEllipticalArc" {
            assert_eq!(op["set"], json!({"CenterX":31,"CenterY":42}));
        } else {
            assert_eq!(op["set"], json!({"Left":31,"Top":42}));
        }
        ops.push(op);
    }
    let plan = batch::apply(&project, &json!({"screen":"Panel","operations":ops}))?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    let next = project.stage(plan.changes)?;
    let staged = Document::from_project(&next)?;
    let layer = array(&staged.screens[0]["root"]["children"])
        .iter()
        .find(|l| l["name"] == "Layer_2")
        .unwrap();
    assert_eq!(array(&layer["children"]).len(), 18);
    let rect = palette.iter().find(|t| t.kind == "HmiRectangle").unwrap();
    assert_eq!(
        rect.operation(&staged.screens[0], "Layer_0", [0, 0])["name"],
        "Rectangle_2"
    );
    assert!(nodes(&Document::from_project(&project)?.screens[0]).is_empty());
    Ok(())
}

#[test]
fn embedded_faceplates_use_verified_tokens_and_actual_dimensions() -> Result<()> {
    let mut doc = Document::open(Path::new("../examples/script-demo.deifinu"))?;
    assert!(!tools(&doc).iter().any(|t| t.capture.is_some()));
    doc.manifest["contents"]["faceplates"][0]["contentHash"] = json!("c".repeat(64));
    let tool = tools(&doc)
        .into_iter()
        .find(|t| t.capture.is_some())
        .unwrap();
    let op = tool.operation(&doc.screens[0], "Layer_0", [14, 28]);
    let def = &doc.definitions.values().next().unwrap();
    assert_eq!(op["set"]["ContainedType"], def["compiledName"]);
    assert_eq!(op["set"]["Width"], def["faceplate"]["properties"]["Width"]);
    let refs = doc.manifest["contents"]["faceplates"]
        .as_array_mut()
        .unwrap();
    refs.push(refs[0].clone());
    assert!(!tools(&doc).iter().any(|t| t.capture.is_some()));
    Ok(())
}

fn frame(ctx: &egui::Context, desk: &mut Desk, events: Vec<Event>) -> (Rect, bool) {
    let mut bounds = Rect::NOTHING;
    let mut consumed = false;
    ctx.run_ui(
        egui::RawInput {
            events,
            ..Default::default()
        },
        |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                let (rect, response) =
                    ui.allocate_exact_size(vec2(640., 400.), egui::Sense::click_and_drag());
                bounds = rect;
                consumed = desk.place_on_canvas(ui, &response, rect, 2.);
            });
        },
    )
    .drop_without_applying_deltas();
    (bounds, consumed)
}

#[test]
fn toolbox_applies_keyboard_and_click_placements_only_to_the_draft() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Place.deifinu");
    let original = start(&root)?.revision();
    let mut desk = Desk::default();
    desk.open(&root)?;
    let ctx = egui::Context::default();
    let (canvas, consumed) = frame(&ctx, &mut desk, vec![]);
    assert!(!consumed);
    let tool = tools(&desk.doc)
        .into_iter()
        .find(|t| t.kind == "HmiCircle")
        .unwrap();
    let key = |key| Event::Key {
        key,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers: Modifiers::NONE,
    };
    desk.toolbox.layer = "Layer_0".into();
    desk.toolbox.query = "circle".into();
    desk.toolbox.armed = Some(tool.clone());
    assert!(frame(&ctx, &mut desk, vec![key(Key::Escape)]).1);
    assert!(desk.toolbox.armed.is_none());
    assert!(desk.edit.is_none());
    desk.toolbox.armed = Some(tool.clone());
    frame(&ctx, &mut desk, vec![key(Key::Enter)]);
    assert!(desk.edit.is_none() && desk.dirty(), "{:?}", desk.error);
    assert_eq!(desk.selected, Some(0));
    assert_eq!(desk.toolbox.layer, "Layer_0");
    assert_eq!(desk.toolbox.query, "circle");
    desk.toolbox.armed = Some(tool);
    let pos = canvas.min + vec2(60., 80.);
    let pointer = |pressed| Event::PointerButton {
        pos,
        pressed,
        button: PointerButton::Primary,
        modifiers: Modifiers::NONE,
    };
    assert!(
        frame(
            &ctx,
            &mut desk,
            vec![Event::PointerMoved(pos), pointer(true)]
        )
        .1
    );
    assert!(frame(&ctx, &mut desk, vec![pointer(false)]).1);
    assert!(desk.edit.is_none());
    assert_eq!(desk.selected, Some(1));
    let placed = nodes(&desk.doc.screens[0]);
    assert_eq!(placed.len(), 2);
    assert_eq!(placed[1]["properties"]["CenterX"], 30);
    assert_eq!(placed[1]["properties"]["CenterY"], 40);
    assert!(desk.toolbox.armed.is_none());
    assert_eq!(Project::open(&root)?.revision(), original);
    Ok(())
}
