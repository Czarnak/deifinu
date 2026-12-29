use super::*;
use deifinu::editor;
use serde_json::json;
use std::fs;

fn blank() -> Result<(tempfile::TempDir, PathBuf, Desk)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?.join("Panel.deifinu");
    editor::create(&root, None)?;
    let mut desk = Desk::default();
    desk.open(&root)?;
    Ok((dir, root, desk))
}

fn apply(desk: &mut Desk, request: Value) -> Result<()> {
    let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
    ensure!(plan.success(), "{:?}", plan.diagnostics);
    desk.apply_checked(request, plan)
}

fn create(desk: &mut Desk) -> Result<()> {
    apply(
        desk,
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]}),
    )
}

fn add(desk: &mut Desk, name: &str) -> Result<()> {
    apply(
        desk,
        json!({"screen":"Panel","operations":[{"op":"addItem","type":"HmiRectangle","name":name}]}),
    )
}

fn recover(desk: &mut Desk) -> Result<()> {
    let Some(Dialog::Recover(record)) = desk.draft.dialog.take() else {
        anyhow::bail!("Expected recoverable draft")
    };
    desk.restore_draft(&record)
}

#[test]
fn edits_update_the_preview_and_selection_then_commit_as_one_disk_undo_step() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    let original = desk.project.as_ref().unwrap().revision();
    create(&mut desk)?;
    add(&mut desk, "First")?;
    add(&mut desk, "Second")?;
    assert_eq!(desk.selected, Some(1));
    desk.selected = Some(0);
    desk.arrange.set_additional(vec![1]);
    let request = json!({"screen":desk.doc.screens[0]["sourcePath"],"operations":[
        {"op":"moveItemBy","item":"First","dx":7,"dy":4},
        {"op":"moveItemBy","item":"Second","dx":7,"dy":4}
    ]});
    apply(&mut desk, request)?;
    let moved = desk.project.as_ref().unwrap().revision();
    assert_eq!(desk.arranged_indices(), [0, 1]);
    assert!(desk.dirty() && desk.draft.history.can_undo());
    assert_eq!(Project::open(&root)?.revision(), original);
    assert!(!desk.project.as_ref().unwrap().diff(None)?.is_empty());
    assert!(desk.example().is_err() && desk.open(&root).is_err());
    desk.history_step(false)?;
    assert_ne!(desk.project.as_ref().unwrap().revision(), moved);
    assert_eq!(desk.arranged_indices(), [0, 1]);
    desk.history_step(true)?;
    assert_eq!(desk.project.as_ref().unwrap().revision(), moved);
    assert_eq!(desk.arranged_indices(), [0, 1]);
    desk.publish(Changes::new(), None)?;
    assert!(!desk.dirty() && !desk.draft.history.can_undo());
    assert_eq!(desk.arranged_indices(), [0, 1]);
    assert!(Project::open(&root)?.read_recovery()?.is_none());
    assert_eq!(Project::open(&root)?.revision(), moved);
    editor::undo(&root)?;
    assert_eq!(Project::open(&root)?.revision(), original);
    Ok(())
}

#[test]
fn recovery_replays_checked_operations_and_preserves_a_newer_windows_copy() -> Result<()> {
    let (_dir, root, mut first) = blank()?;
    create(&mut first)?;
    add(&mut first, "One")?;
    let mut second = Desk::default();
    second.open(&root)?;
    assert!(second.doc.screens.is_empty() && second.workspace_modal());
    recover(&mut second)?;
    assert!(second.dirty() && !second.scripts.running());
    assert_eq!(nodes(&second.doc.screens[0])[0]["name"], "One");
    add(&mut second, "Two")?;
    let active = second.project.as_ref().unwrap().read_recovery()?;
    second.verify_close()?;
    assert!(first.verify_close().is_err());
    assert!(first.publish(Changes::new(), None).is_err());
    assert!(first.discard_draft().is_err());
    assert!(first.history_step(false).is_err());
    assert!(first.dirty() && first.draft.history.cursor == 2);
    assert_eq!(first.project.as_ref().unwrap().read_recovery()?, active);
    second.history_step(false)?;
    second.history_step(false)?;
    assert!(nodes(&second.doc.screens[0]).is_empty());
    second.history_step(false)?;
    assert!(second.doc.screens.is_empty() && !second.dirty());
    assert!(second.project.as_ref().unwrap().read_recovery()?.is_none());
    second.history_step(true)?;
    add(&mut second, "Replacement")?;
    assert!(!second.draft.history.can_redo());
    second.discard_draft()?;
    assert!(second.doc.screens.is_empty() && !second.workspace_modal());
    Ok(())
}

#[test]
fn stale_and_malformed_recovery_never_overwrite_an_external_edit() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    let disk = Project::open(&root)?;
    let old = disk.read_recovery()?;
    let plan = batch::apply(
        &disk,
        &json!({"operations":[{"op":"createScreen","name":"External","width":640,"height":360}]}),
    )?;
    let changed = disk.save(plan.changes)?;
    assert!(desk.publish(Changes::new(), None).is_err());
    assert!(desk.verify_close().is_err());
    assert!(desk.dirty());
    let mut reopened = Desk::default();
    reopened.open(&root)?;
    assert!(matches!(reopened.draft.dialog, Some(Dialog::Conflict(_))));
    reopened.resolve_copy(false)?;
    assert!(!reopened.editing());
    assert_eq!(reopened.doc.screens[0]["name"], "External");
    assert_eq!(changed.read_recovery()?, old);
    changed.update_recovery(old.as_deref(), Some(b"invalid"))?;
    reopened.open(&root)?;
    assert!(matches!(reopened.draft.dialog, Some(Dialog::Conflict(_))));
    assert!(reopened.draft.recovery.is_none());
    assert_eq!(changed.read_recovery()?.unwrap(), b"invalid");
    Ok(())
}

#[test]
fn only_a_confirmed_save_can_clear_matching_recovery_on_reopen() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    let current = desk.project.as_ref().unwrap();
    current.save(Changes::new())?;
    assert!(current.read_recovery()?.is_some());
    let mut reopened = Desk::default();
    reopened.open(&root)?;
    assert!(!reopened.workspace_modal() && !reopened.dirty());
    assert!(current.read_recovery()?.is_none());
    assert_eq!(reopened.doc.screens[0]["name"], "Panel");
    Ok(())
}

#[test]
fn a_modified_recovery_file_is_never_treated_as_an_authorized_file_patch() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    let record = root.join(".editor/native-draft.json");
    let mut value: Value = serde_json::from_slice(&fs::read(&record)?)?;
    value["requests"][0]["operations"][0]["name"] = json!("Replaced");
    fs::write(&record, serde_json::to_vec(&value)?)?;
    let mut reopened = Desk::default();
    reopened.open(&root)?;
    assert!(recover(&mut reopened).is_err());
    assert!(reopened.doc.screens.is_empty() && !reopened.dirty());
    assert!(Project::open(&root)?.screens().is_empty());
    Ok(())
}

#[test]
fn draft_simulation_includes_new_event_sources_and_never_reuses_permission() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    add(&mut desk, "Box")?;
    apply(
        &mut desk,
        json!({"screen":"Panel","operations":[{"op":"setEvent","item":"Box","event":"Tapped",
        "action":{"kind":"script","script":"HMIRuntime.Trace('draft');"}}]}),
    )?;
    desk.set_simulation(true);
    assert!(!desk.editing() && !desk.scripts.running());
    assert!(
        desk.doc
            .files
            .iter()
            .any(|(path, data)| path.ends_with(".hmi.js")
                && String::from_utf8_lossy(data).contains("Trace('draft')"))
    );
    assert!(Project::open(&root)?.screens().is_empty());
    desk.set_simulation(false);
    desk.history_step(false)?;
    assert!(desk.editing() && !desk.scripts.running());
    assert!(!desk.doc.files.keys().any(|p| p.ends_with(".hmi.js")));
    Ok(())
}

#[test]
fn desktop_shortcuts_respect_review_and_simulation_and_intercept_unsaved_close() -> Result<()> {
    use egui::{Event, Key, Modifiers};
    let (_dir, _root, mut desk) = blank()?;
    create(&mut desk)?;
    add(&mut desk, "Lamp")?;
    let ctx = egui::Context::default();
    theme(&ctx);
    let frame = |desk: &mut Desk, shortcut: Option<(Modifiers, Key)>, close: bool| {
        let mut input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(1280., 810.),
            )),
            ..Default::default()
        };
        if let Some((modifiers, key)) = shortcut {
            input.events.push(Event::ModifiersChanged(modifiers));
            for pressed in [true, false] {
                input.events.push(Event::Key {
                    key,
                    physical_key: None,
                    pressed,
                    repeat: false,
                    modifiers,
                });
            }
            input
                .events
                .push(Event::ModifiersChanged(egui::Modifiers::NONE));
        } else {
            input
                .events
                .push(Event::ModifiersChanged(egui::Modifiers::NONE));
        }
        if close {
            input
                .viewports
                .get_mut(&egui::ViewportId::ROOT)
                .unwrap()
                .events
                .push(egui::ViewportEvent::Close);
        }
        let mut output = ctx.run_ui(input, |ui| desk.draw(ui));
        output.textures_delta.clear();
        assert!(desk.error.is_none(), "{:?}", desk.error);
        assert!(
            !ctx.tessellate(output.shapes, output.pixels_per_point)
                .is_empty()
        );
        output.viewport_output[&egui::ViewportId::ROOT]
            .commands
            .iter()
            .any(|c| matches!(c, egui::ViewportCommand::CancelClose))
    };
    let undo = Some((Modifiers::COMMAND, Key::Z));
    let redo = Some((Modifiers::COMMAND | Modifiers::SHIFT, Key::Z));
    frame(&mut desk, None, false);
    frame(&mut desk, undo, false);
    assert_eq!(desk.draft.history.cursor, 1);
    frame(&mut desk, redo, false);
    assert_eq!(desk.draft.history.cursor, 2);
    desk.set_simulation(true);
    frame(&mut desk, undo, false);
    assert_eq!(desk.draft.history.cursor, 2);
    desk.set_simulation(false);
    frame(&mut desk, Some((Modifiers::COMMAND, Key::S)), false);
    assert!(matches!(desk.draft.dialog, Some(Dialog::Save)));
    frame(&mut desk, undo, false);
    assert_eq!(desk.draft.history.cursor, 2);
    assert!(frame(&mut desk, None, true));
    assert!(matches!(desk.draft.dialog, Some(Dialog::Close)));
    Ok(())
}

#[test]
fn returning_to_the_saved_bytes_starts_a_fresh_recovery_without_losing_undo() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    add(&mut desk, "Lamp")?;
    let translate = |dx| json!({"screen":"Panel","operations":[{"op":"moveItemBy","item":"Lamp","dx":dx,"dy":0}]});
    // Make both coordinates explicit before taking the snapshot.
    apply(&mut desk, translate(10))?;
    desk.publish(Changes::new(), None)?;
    apply(&mut desk, translate(9))?;
    apply(&mut desk, translate(-9))?;
    assert!(
        !desk.dirty() && desk.draft.history.applied().is_empty(),
        "{:?}",
        desk.project.as_ref().unwrap().pending().keys()
    );
    assert!(Project::open(&root)?.read_recovery()?.is_none());
    desk.history_step(false)?;
    assert!(desk.dirty());
    desk.history_step(true)?;
    add(&mut desk, "Second")?;
    assert_eq!(desk.draft.history.applied().len(), 1);
    let mut second = Desk::default();
    second.open(&root)?;
    recover(&mut second)?;
    assert_eq!(second.draft.history.cursor, 1);
    assert_eq!(
        second.project.as_ref().unwrap().revision(),
        desk.project.as_ref().unwrap().revision()
    );
    Ok(())
}

// Use the painted labels so the test exercises the same modal handoff,
// focus and button wiring as a pointer, independent of OS or DPI.
fn press(ctx: &egui::Context, desk: &mut Desk, label: &str) {
    let mut draw = |events| {
        let mut output = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(1280., 810.),
                )),
                events,
                ..Default::default()
            },
            |ui| desk.draw(ui),
        );
        output.textures_delta.clear();
        output
    };
    // Allow the new modal to measure itself before locating its controls.
    draw(vec![]);
    let output = draw(vec![]);
    let pos = output
        .shapes
        .iter()
        .rev()
        .find_map(|s| match &s.shape {
            egui::Shape::Text(t) if t.galley.text() == label => {
                Some(t.visual_bounding_rect().center())
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("Missing {label}"));
    for pressed in [true, false] {
        draw(vec![
            egui::Event::PointerMoved(pos),
            egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: Default::default(),
            },
        ]);
    }
    assert!(desk.error.is_none(), "After {label}: {:?}", desk.error);
}

#[test]
fn desktop_buttons_apply_recover_and_review_before_saving() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    let ctx = egui::Context::default();
    theme(&ctx);
    for label in ["New screen…", "Check changes", "Apply to draft", "Simulate"] {
        press(&ctx, &mut desk, label);
    }
    assert!(desk.dirty() && !desk.editing() && !desk.scripts.running());
    assert!(Project::open(&root)?.screens().is_empty());
    drop(desk);
    let mut reopened = Desk::default();
    reopened.open(&root)?;
    assert!(!reopened.editing());
    press(&ctx, &mut reopened, "Restore draft");
    assert!(reopened.editing() && reopened.dirty());
    press(&ctx, &mut reopened, "Save project…");
    assert!(Project::open(&root)?.screens().is_empty());
    press(&ctx, &mut reopened, "Save project");
    assert!(!reopened.dirty() && !reopened.workspace_modal());
    assert_eq!(Project::open(&root)?.screens()[0].name, "Main");
    Ok(())
}

fn parallel_edits(external_screen: &str) -> Result<(tempfile::TempDir, PathBuf, Desk)> {
    let (dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    apply(
        &mut desk,
        json!({"operations":[{"op":"createScreen","name":"Side","width":320,"height":200}]}),
    )?;
    desk.publish(Changes::new(), None)?;
    add(&mut desk, "Local")?;
    external(&root, external_screen, "Remote")?;
    desk.review_external_edits()?;
    Ok((dir, root, desk))
}

fn external(root: &Path, screen: &str, name: &str) -> Result<()> {
    let disk = Project::open(root)?;
    let plan = batch::apply(
        &disk,
        &json!({"screen":screen,"operations":[{"op":"addItem","type":"HmiRectangle","name":name}]}),
    )?;
    ensure!(plan.success(), "{:?}", plan.diagnostics);
    disk.save(plan.changes)?;
    Ok(())
}

#[test]
fn refresh_keeps_unrelated_edits_across_recovery_and_undo() -> Result<()> {
    let (_dir, root, mut desk) = parallel_edits("Side")?;
    let disk = Project::open(&root)?;
    let remote = disk.revision();
    let recovery_before = disk.read_recovery()?;
    let Some(Dialog::Refresh(review)) = desk.draft.dialog.take() else {
        unreachable!()
    };
    assert!(review.can_replay());
    assert!(desk.publish(Changes::new(), None).is_err());
    desk.refresh_draft(&review)?;
    assert_eq!(Project::open(&root)?.revision(), remote);
    assert_ne!(disk.read_recovery()?, recovery_before);
    assert!(desk.dirty());
    assert_eq!(desk.project.as_ref().unwrap().base_revision(), remote);
    let mut second = Desk::default();
    second.open(&root)?;
    recover(&mut second)?;
    assert_eq!(nodes(&second.doc.screens[0])[0]["name"], "Local");
    assert_eq!(nodes(&second.doc.screens[1])[0]["name"], "Remote");
    second.history_step(false)?;
    assert_eq!(second.project.as_ref().unwrap().revision(), remote);
    second.history_step(true)?;
    second.publish(Changes::new(), None)?;
    editor::undo(&root)?;
    assert_eq!(Project::open(&root)?.revision(), remote);
    Ok(())
}

#[test]
fn refresh_cannot_overwrite_overlap_a_newer_disk_revision_or_another_draft() -> Result<()> {
    for case in ["overlap", "changed", "recovery"] {
        let (_dir, root, mut desk) =
            parallel_edits(if case == "overlap" { "Panel" } else { "Side" })?;
        let Some(Dialog::Refresh(review)) = desk.draft.dialog.take() else {
            unreachable!()
        };
        match case {
            "overlap" => assert!(!review.can_replay()),
            "changed" => external(&root, "Side", "Another")?,
            _ => {
                let current = Project::open(&root)?;
                current
                    .update_recovery(current.read_recovery()?.as_deref(), Some(b"other draft"))?;
            }
        }
        let disk = Project::open(&root)?;
        let before = disk.read_recovery()?;
        let original = desk.project.as_ref().unwrap().revision();
        assert!(desk.refresh_draft(&review).is_err());
        assert_eq!(desk.project.as_ref().unwrap().revision(), original);
        assert_eq!(disk.read_recovery()?, before);
        assert_eq!(Project::open(&root)?.revision(), disk.revision());
    }
    Ok(())
}

#[test]
fn comparison_snapshot_survives_same_project_save_and_discard_only() -> Result<()> {
    let (_dir, _, mut desk) = blank()?;
    create(&mut desk)?;
    let source =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/script-demo.deifinu/source");
    desk.select_workspace(deifinu::vci::Workspace::read(&source)?)?;
    desk.publish(Changes::new(), None)?;
    assert!(desk.workspace.is_some());
    add(&mut desk, "Local")?;
    desk.discard_draft()?;
    assert!(desk.workspace.is_some());
    desk.example()?;
    assert!(desk.workspace.is_none());
    Ok(())
}

#[test]
fn display_name_is_recoverable_without_renaming_sources_or_folders() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    let original = desk.doc.manifest.clone();
    let edit = |name: &str| json!({"operations":[{"op":"setProjectName","name":name}]});
    assert!(apply(&mut desk, edit("  ")).is_err());
    apply(&mut desk, edit("  Łódź • Line 1  "))?;
    assert_eq!(desk.doc.manifest["name"], "Łódź • Line 1");
    assert_eq!(
        desk.project
            .as_ref()
            .unwrap()
            .pending()
            .keys()
            .collect::<Vec<_>>(),
        ["bundle.json"]
    );
    desk.history_step(false)?;
    assert_eq!(desk.doc.manifest, original);
    desk.history_step(true)?;
    drop(desk);
    let mut again = Desk::default();
    again.open(&root)?;
    recover(&mut again)?;
    assert_eq!(again.doc.manifest["name"], "Łódź • Line 1");
    again.publish(Changes::new(), None)?;
    assert_eq!(Project::open(&root)?.name(), "Łódź • Line 1");
    editor::undo(&root)?;
    assert_eq!(Project::open(&root)?.manifest(), &original);
    Ok(())
}

#[test]
fn routine_fields_apply_in_one_click_and_reject_invalid_edits() -> Result<()> {
    let (_dir, root, mut desk) = blank()?;
    create(&mut desk)?;
    add(&mut desk, "Box")?;
    let ctx = egui::Context::default();
    theme(&ctx);
    desk.edit_screen(json!({"op":"moveItemBy","item":"Box","dx":32,"dy":14}));
    press(&ctx, &mut desk, "Apply to draft");
    assert!(desk.edit.is_none());
    assert_eq!(nodes(&desk.doc.screens[0])[0]["properties"]["Left"], 32);
    let revision = desk.project.as_ref().unwrap().revision();
    let recovery = desk.draft.recovery.clone();
    desk.edit_screen(json!({"op":"moveItem","item":"Missing","left":4,"top":8}));
    press(&ctx, &mut desk, "Apply to draft");
    assert!(
        !desk
            .edit
            .as_ref()
            .unwrap()
            .preview
            .as_ref()
            .unwrap()
            .success()
    );
    assert_eq!(desk.draft.recovery, recovery);
    assert_eq!(desk.project.as_ref().unwrap().revision(), revision);
    press(&ctx, &mut desk, "Cancel");
    desk.history_step(false)?;
    assert_ne!(desk.project.as_ref().unwrap().revision(), revision);
    desk.history_step(true)?;
    assert_eq!(desk.project.as_ref().unwrap().revision(), revision);
    assert!(Project::open(&root)?.screens().is_empty());
    Ok(())
}
