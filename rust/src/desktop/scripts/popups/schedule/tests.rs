use super::*;
use crate::scripts::tests::{demo, run};

fn project(callback: &str, popup: &str) -> Desk {
    let mut desk = demo();
    let main = desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
        .unwrap();
    *main = std::str::from_utf8(main)
        .unwrap()
        .replace(
            r#"Tags("Pressed").Write(true);"#,
            &format!(
                r#"
       HMIRuntime.Timers.SetTimeout(()=>{{ {callback} }},60000);
       UI.SysFct.OpenScreenInPopup("Left","Details",false,"First",5,15);
       UI.SysFct.OpenScreenInPopup("Right","Details",false,"Second",95,145);
    "#
            ),
        )
        .into_bytes();
    *desk
        .doc
        .files
        .get_mut("source/Simulator/Screens/Details.screen.VirtualEventModule.hmi.js")
        .unwrap() = format!(
        r#"
        export function Details_OnLoaded() {{ {popup} }}
        export function CloseDetails_OnDown() {{ Tags("Pressed").Write(true); }}
    "#
    )
    .into_bytes();
    desk.scripts = Scripts::install(&desk.doc);
    desk
}

fn start(desk: &mut Desk, background: bool) {
    desk.scripts.nonmodal = true;
    desk.scripts.schedule.enabled = background;
    run(desk);
    desk.fire("hold", "Down", vec![]);
    settle(desk);
    assert_eq!(
        desk.scripts.branch(),
        "/Right",
        "{:?}",
        desk.scripts.problems
    );
    assert_eq!(desk.scripts.parents.len(), 2);
}

fn settle(desk: &mut Desk) {
    let ctx = egui::Context::default();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        desk.run_scripts(&ctx);
        if !desk.scripts.running() {
            break;
        }
        let active = desk.scripts.active.as_ref().unwrap();
        let scripts = &desk.scripts;
        if scripts.schedule.enabled {
            scripts.check_schedule(active).unwrap();
        }
        let idle = |s: &Session| {
            s.pending.is_none()
                && s.leaving.is_none()
                && !s.dismiss
                && s.queue.is_empty()
                && s.timers.values().all(|t| t.due > Instant::now())
        };
        if scripts.navigation.is_empty()
            && idle(active)
            && (!scripts.schedule.enabled
                || scripts
                    .parents
                    .iter()
                    .all(|p| idle(&p.session) && p.session.scene_revision.is_some()))
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "Background scheduler did not settle"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn root_timer(desk: &mut Desk) {
    let root = &mut desk.scripts.parents[0];
    assert!(root.popup.is_none());
    root.session.timers.values_mut().next().unwrap().due = Instant::now();
}

fn launch_root(desk: &mut Desk) {
    root_timer(desk);
    for _ in 0..10 {
        desk.run_scripts(&egui::Context::default());
        if desk.scripts.schedule.pending() {
            break;
        }
    }
    assert!(desk.scripts.schedule.pending());
    assert!(desk.scripts.active.as_ref().unwrap().pending.is_none());
    assert!(desk.scripts.parents[0].session.pending.is_some());
}

#[test]
fn three_surfaces_share_one_execution_slot_and_retain_independent_locals() {
    let mut desk = project(
        r#"Tags.SysFct.IncreaseTag("PopupWrites",1);
                           HMIRuntime.Trace("Main");"#,
        r#"HMIRuntime.Timers.SetTimeout(()=>{
            Tags.SysFct.IncreaseTag("PopupWrites",1);
            Screen.Items("DetailsStatus").Text="Timer "+Tags("PopupWrites").Read();
            HMIRuntime.Trace("Details");
        },60000);"#,
    );
    start(&mut desk, true);
    let s = &mut desk.scripts;
    let active = s.active.as_mut().unwrap();
    for session in s
        .parents
        .iter_mut()
        .map(|p| &mut p.session)
        .chain(std::iter::once(active))
    {
        session.timers.values_mut().next().unwrap().due = Instant::now();
    }
    let before = desk.screen;
    settle(&mut desk);
    assert_eq!(desk.tags["PopupWrites"], 3, "{:?}", desk.scripts.problems);
    assert_eq!(desk.scripts.trace.len(), 3);
    assert_eq!(desk.screen, before);
    assert_eq!(desk.scripts.branch(), "/Right");
    let label = |preview: &Option<Value>| {
        preview.as_ref().unwrap()["root"]["children"][0]["properties"]["Text"].clone()
    };
    let left = label(&desk.scripts.parents[1].preview);
    let right = label(&desk.scripts.preview);
    assert_ne!(left, right);
    assert!(text(&left).starts_with("Timer ") && text(&right).starts_with("Timer "));
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
    assert!(desk.inputs.is_empty());
}

#[test]
fn sleeping_sessions_only_receive_timer_service_when_separately_approved() {
    let mut desk = project(r#"Tags("PopupWrites").Write(42);"#, "");
    start(&mut desk, false);
    root_timer(&mut desk);
    for _ in 0..8 {
        desk.run_scripts(&egui::Context::default());
    }
    assert_eq!(desk.tags["PopupWrites"], 0);
    assert!(desk.scripts.parents[0].session.pending.is_none());
    desk.activate_surface("");
    settle(&mut desk);
    assert_eq!(desk.tags["PopupWrites"], 42);
    desk.stop_scripts();
    assert!(!desk.scripts.schedule.enabled);
}

#[test]
fn inactive_watchers_and_cyclic_properties_refresh_without_a_foreground_switch() {
    let mut desk = project("", "");
    desk.doc.screens[0]["root"]["children"][6]["properties"]["Dynamics"] = json!({"Visible":{"ObjectType":"HmiScriptDynamic","Script":"VirtualTriggerModule.FromFlag","TagTriggerMode":"Automatic"}});
    desk.doc
        .files
        .get_mut("source/Simulator/Screens/Main.screen.VirtualTriggerModule.hmi.js")
        .unwrap()
        .extend_from_slice(b"\nexport function FromFlag(){ return Tags('Pressed').Read(); }");
    desk.scripts = Scripts::install(&desk.doc);
    start(&mut desk, true);
    let root = &mut desk.scripts.parents[0];
    *root.session.deadlines.values_mut().next().unwrap() = Instant::now();
    desk.fire("close-details", "Down", vec![]);
    settle(&mut desk);
    let root = desk.scripts.root_surface().unwrap();
    let items = nodes(root.preview.as_ref().unwrap());
    assert_eq!(
        items.iter().find(|n| n["id"] == "hint").unwrap()["properties"]["Visible"],
        true
    );
    assert_eq!(
        text(&items.iter().find(|n| n["id"] == "clock").unwrap()["properties"]["Text"]).len(),
        8
    );
    assert_eq!(desk.scripts.branch(), "/Right");
    assert!(
        desk.scripts.problems.is_empty(),
        "{:?}",
        desk.scripts.problems
    );
}

#[test]
fn background_navigation_focus_language_and_login_reject_the_entire_report() {
    for effect in [
        r#"UI.SysFct.ChangeScreen("Next","//");"#,
        r#"UI.SysFct.SetFocusOnElement("Setpoint");"#,
        r#"UI.SysFct.SetLanguage(1033);"#,
        r#"HMIRuntime.UI.UserManagement.SysFct.ShowLoginDialog();"#,
    ] {
        let mut desk = project(&format!(r#"Tags("PopupWrites").Write(42); {effect}"#), "");
        start(&mut desk, true);
        root_timer(&mut desk);
        settle(&mut desk);
        assert!(
            desk.scripts
                .problems
                .back()
                .unwrap()
                .message
                .contains("Background scripts"),
            "{effect} {:?}",
            desk.scripts.problems
        );
        assert_eq!(desk.tags["PopupWrites"], 0);
        assert_eq!(desk.scripts.branch(), "/Right");
        assert_eq!(desk.scripts.root_surface().unwrap().target(), 0);
        assert!(desk.scripts.login.is_none() && desk.scripts.focused.is_none());
    }
}

#[test]
fn stale_and_cancelled_background_operations_cannot_replay_writes() {
    for cancel in ["inspect", "replace", "owner", "user"] {
        let mut desk = project(r#"Tags("PopupWrites").Write(42);"#, "");
        start(&mut desk, true);
        launch_root(&mut desk);
        desk.activate_surface("");
        assert_eq!(desk.scripts.branch(), "/Right");
        match cancel {
            "inspect" => desk.stop_scripts(),
            "replace" => desk.choose_screen(1),
            "owner" => {
                desk.scripts.parents[0]
                    .session
                    .pending
                    .as_mut()
                    .unwrap()
                    .context += 100
            }
            _ => desk.tag_changed("@UserName"),
        }
        settle(&mut desk);
        assert!(!desk.scripts.running(), "{cancel}");
        assert!(desk.scripts.parents.is_empty() && !desk.scripts.schedule.pending());
        assert_eq!(desk.tags["PopupWrites"], 0);
    }
}

#[test]
fn manual_close_waits_for_inactive_work_and_new_operator_inputs_win() {
    let mut desk = project(r#"Tags("Setpoint").Write(55);"#, "");
    start(&mut desk, true);
    launch_root(&mut desk);
    desk.set_tag("Setpoint".into(), json!(21));
    desk.close_popup();
    assert!(desk.scripts.active.as_ref().unwrap().dismiss);
    settle(&mut desk);
    assert_eq!(desk.tags["Setpoint"], 21);
    assert_eq!(desk.scripts.branch(), "/Left");
    assert!(
        desk.scripts
            .problems
            .iter()
            .any(|e| e.message.contains("stale writes"))
    );
}

#[test]
fn aggregate_budgets_are_enforced_across_screens() {
    let mut desk = project("", "");
    start(&mut desk, true);
    for parent in &mut desk.scripts.parents {
        let index = *parent.session.instances.keys().next().unwrap();
        for _ in 0..513 {
            parent.session.enqueue(index, 1, vec![], None).unwrap();
        }
    }
    desk.run_scripts(&egui::Context::default());
    assert!(!desk.scripts.running());
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("Combined")
    );

    let mut desk = project("", "");
    start(&mut desk, true);
    let timer = desk.scripts.parents[0]
        .session
        .timers
        .values()
        .next()
        .unwrap()
        .clone();
    for parent in &mut desk.scripts.parents {
        for i in 0..129u32 {
            parent.session.timers.insert((i as usize, 1), timer.clone());
        }
    }
    desk.run_scripts(&egui::Context::default());
    assert!(!desk.scripts.running());
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("Combined")
    );
}

#[test]
fn reactions_keep_the_trigger_depth_of_the_writing_surface() {
    let mut desk = project("", "");
    start(&mut desk, true);
    let s = &mut desk.scripts.parents[0].session;
    let index = *s.instances.keys().next().unwrap();
    s.watched.entry(index).or_default().insert("Pressed".into());
    desk.scripts
        .notify_background("Pressed", MAX_DEPTH)
        .unwrap();
    let request = desk.scripts.parents[0].session.queue.front().unwrap();
    assert_eq!(request.depth, MAX_DEPTH + 1);
    settle(&mut desk);
    assert!(!desk.scripts.running());
    assert!(
        desk.scripts
            .problems
            .back()
            .unwrap()
            .message
            .contains("256-call")
    );
}
