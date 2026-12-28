use super::*;
use deifinu::{batch, editor};
use serde_json::json;

fn find<'a>(index: &'a Index, kind: Kind, role: Role, name: &str) -> &'a Row {
    index
        .rows
        .iter()
        .find(|r| r.symbol.kind == kind && r.role == role && r.symbol.name == name)
        .unwrap_or_else(|| panic!("Missing {kind:?} {role:?} {name}"))
}

#[test]
fn retained_demo_links_handlers_placements_local_tags_and_navigation() -> Result<()> {
    let mut desk = Desk::default();
    desk.script_demo()?;
    let index = Index::read(&desk.doc);
    let locate = find(&index, Kind::Tag, Role::Use, "Pressed");
    assert_eq!(locate.source.line, Some(2));
    assert!(source_view(&desk.doc, locate).1.contains("›    2"));
    assert!(index.definition(locate).is_some());
    let handler = find(
        &index,
        Kind::Script,
        Role::Use,
        "VirtualEventModule.Hold_OnDown",
    );
    assert_eq!(
        index.rows[index.definition(handler).unwrap()].source.id,
        locate.source.id
    );
    let target = find(&index, Kind::Screen, Role::Use, "Details");
    assert_eq!(target.detail, "HMIRuntime.UI.SysFct.OpenScreenInPopup");
    let screen = &index.rows[index.definition(target).unwrap()].source;
    desk.locate_use(screen);
    assert_eq!(desk.doc.screens[desk.screen]["name"], "Details");
    desk.locate_use(&locate.source);
    assert_eq!(desk.screen, 0);
    assert_eq!(
        nodes(&desk.doc.screens[0])[desk.selected.unwrap()]["id"],
        locate.source.id
    );
    assert!(
        index
            .definition(find(&index, Kind::Screen, Role::Use, "WindowControls"))
            .is_some()
    );
    let local = find(&index, Kind::Tag, Role::Use, "Bits");
    assert_eq!(
        index.rows[index.definition(local).unwrap()].detail,
        "Faceplate local tag"
    );
    let filter = Filter {
        related: Some(
            find(&index, Kind::Faceplate, Role::Definition, "BitToggle_V_1_0")
                .symbol
                .clone(),
        ),
        role: Some(Role::Use),
        ..Default::default()
    };
    assert_eq!(filter.match_rows(&index).len(), 2);
    let filter = Filter {
        text: "inputBITS left".into(),
        kind: Some(Kind::Tag),
        role: Some(Role::Use),
        ..Default::default()
    };
    let hits = filter.match_rows(&index);
    assert_eq!(hits.len(), 1);
    assert_eq!(index.rows[hits[0]].symbol.name, "LeftBits");
    assert!(!desk.scripts.running());
    Ok(())
}

#[test]
fn direct_calls_decode_literals_and_keep_dynamic_and_shadowed_targets_separate() {
    let mut index = Index::default();
    let source = Source {
        device: "line".into(),
        path: "source/Line/Scripts/Lib.hmi.js".into(),
        ..Default::default()
    };
    index.module(
        &source,
        "Lib",
        r#"
        // Tags("comment")
        import * as other from "Math";
        export function Do(tag) {
            const x = 'Tags("inert")';
            other.calc();
            Tags.CreateTagSet(["A", "B", tag]);
            HMIRuntime.Tags.SysFct.SetTagValue("\u0394",true);
            UI.SysFct.ChangeScreen("Panel" + tag);
            Screen.Items("Box");
        }
    "#,
    );
    for name in ["A", "B", "Δ"] {
        find(&index, Kind::Tag, Role::Use, name);
    }
    find(&index, Kind::Item, Role::Use, "Box");
    find(&index, Kind::Script, Role::Use, "Math");
    find(&index, Kind::Script, Role::Use, "Math.calc");
    find(&index, Kind::Tag, Role::Dynamic, "tag");
    find(&index, Kind::Screen, Role::Dynamic, "\"Panel\" + tag");
    index.module(&source, "Shadow", "export function host(Tags){Tags('X');}");
    find(&index, Kind::Tag, Role::Uncertain, "'X'");
    index.module(&source, "Broken", "export function host( { Tags('ghost') }");
    find(&index, Kind::Script, Role::Uncertain, "Broken");
    assert_eq!(
        index
            .rows
            .iter()
            .filter(|r| r.symbol.kind == Kind::Tag && r.role == Role::Use)
            .count(),
        3
    );
}

#[test]
fn expressions_and_scope_never_guess_a_definition_or_follow_a_reference() {
    let mut doc = Document::default();
    doc.screens.push(json!({"sourcePath":"Line/Screens/S.screen.hmi.yml","name":"Panel","root":{"properties":{
        "Dynamics":{"V":{"Expression AS String":"'Bob''s tag' == 1 AND 'A' == 1"},"B":{"Expression":"malformed('Unknown')"}},
        "EventHandlers":{"Tap":{"Script":"../../secret.hmi.js"}}
    }}}));
    for device in ["LINE", "foreign"] {
        doc.libraries.insert(format!("source/{device}/HMI tags/table.hmi.yml"),json!({"TagTables":{"Table":{"SimpleTags":{"A":{},"Bob's tag":{}}},"Duplicate":{"SimpleTags":{"A":{}}}}}));
    }
    doc.files
        .insert("../../secret.hmi.js".into(), b"Tags('hidden')".to_vec());
    let index = Index::read(&doc);
    let known = find(&index, Kind::Tag, Role::Use, "Bob's tag");
    assert_eq!(
        index.rows[index.definition(known).unwrap()]
            .source
            .device
            .as_ref(),
        "line"
    );
    assert!(
        index
            .definition(find(&index, Kind::Tag, Role::Use, "A"))
            .is_none()
    );
    find(&index, Kind::Tag, Role::Uncertain, "malformed('Unknown')");
    let untrusted = find(&index, Kind::Script, Role::Use, "../../secret.hmi.js");
    assert!(!source_view(&doc, untrusted).1.contains("hidden"));
    assert!(
        !index
            .rows
            .iter()
            .any(|r| r.symbol.name == "hidden" || r.symbol.name == "Unknown")
    );
}

#[test]
fn staged_edits_are_visible_before_save_and_the_browser_is_read_only() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Usage.deifinu");
    editor::create(&root, None)?;
    let mut desk = Desk::default();
    desk.open(&root)?;
    let revision = Project::open(&root)?.revision();
    for request in [
        json!({"operations":[{"op":"createScreen","name":"Panel","width":800,"height":480}]}),
        json!({"screen":"Panel","operations":[{"op":"addItem","type":"HmiRectangle","name":"Lamp"}]}),
        json!({"screen":"Panel","operations":[{"op":"setEvent","item":"Lamp","event":"Tapped","action":{"kind":"script","script":"Tags('Unsaved').Read();"}}]}),
    ] {
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        desk.apply_checked(request, plan)?;
    }
    let view = View::new(&desk.doc);
    let row = find(&view.index, Kind::Tag, Role::Use, "Unsaved");
    assert!(row.source.object.contains("Lamp"));
    assert!(source_view(&desk.doc, row).1.contains("Unsaved"));
    desk.usages.0 = Some(view);
    assert!(desk.workspace_modal());
    let ctx = egui::Context::default();
    let mut output = ctx.run_ui(Default::default(), |ui| desk.usage_dialog(ui.ctx()));
    output.textures_delta.clear();
    assert!(!output.shapes.is_empty());
    assert!(desk.dirty() && !desk.scripts.running());
    assert_eq!(Project::open(&root)?.revision(), revision);
    Ok(())
}
