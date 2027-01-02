use super::*;

fn review() -> Plan {
    Plan {
        version: 1,
        plan_id: "A".repeat(64),
        project_identity: "project".into(),
        target_identity: "opaque target".into(),
        device_path: "Panel".into(),
        screens: vec![ScreenPlan {
            edited: ScreenStamp {
                name: "Main".into(),
                source_path: "Panel/Screens/Main.screen.hmi.yml".into(),
                files: FileHashes {
                    screen: "a".repeat(64),
                    text_library: None,
                    font_library: None,
                    event_module: None,
                    trigger_module: None,
                },
                has_known_unexported_content: false,
                has_nested_groups: false,
            },
            baseline: None,
            target: None,
            replace_requested: false,
            action: Action::Create,
            diagnostics: vec![],
            changed_target_files: vec![],
        }],
        diagnostics: vec![],
        assets: None,
    }
}

fn asset(kind: &str, path: &str) -> AssetPlan {
    let file = |path: &str| FileVersion {
        path: path.into(),
        sha256: Some("a".repeat(64)),
    };
    let mut files = vec![file(path)];
    if kind == "script" {
        files.push(file(&path.replace(".hmi.yml", ".hmi.js")));
    }
    AssetPlan {
        edited: AssetStamp {
            kind: kind.into(),
            name: "Pump".into(),
            source_path: path.into(),
            files,
        },
        baseline: None,
        target: None,
        replace_requested: false,
        action: Action::Create,
        diagnostics: vec![],
        changes: vec![],
    }
}

fn rejects(plan: &Plan, message: &str) {
    assert_eq!(validate(plan).unwrap_err().to_string(), message);
}

#[test]
fn validates_header_before_packages_and_requires_at_least_one_item() -> Result<()> {
    let mut plan = review();
    validate(&plan)?;
    plan.screens.clear();
    rejects(
        &plan,
        "The handoff must contain at least one approved screen or asset.",
    );
    plan.device_path = ".".into();
    plan.assets = Some(vec![asset("tags", "HMI tags/Pump.hmi.yml")]);
    validate(&plan)?;
    plan.device_path = "../Panel".into();
    rejects(&plan, INVALID_PLAN);
    plan.device_path = "Panel".into();
    plan.target_identity = " ".into();
    rejects(&plan, INVALID_PLAN);
    Ok(())
}

#[test]
fn screen_names_collide_across_groups_and_unexportable_stamps_fail_closed() {
    let mut plan = review();
    plan.screens[0].edited.name = "État".into();
    plan.screens[0].edited.source_path = "Panel/Screens/État.screen.hmi.yml".into();
    let mut other = plan.screens[0].clone();
    other.edited.name = "e\u{301}tat".into();
    other.edited.source_path = "Panel/Screens/Area/e\u{301}tat.screen.hmi.yml".into();
    plan.screens.push(other);
    rejects(&plan, INVALID_SCREEN);
    plan.screens.remove(0);
    plan.screens[0].edited.source_path =
        "Panel/Screens/Area/sCrEeNs/e\u{301}tat.screen.hmi.yml".into();
    rejects(&plan, INVALID_SCREEN);
    let mut plan = review();
    plan.screens[0].edited.has_nested_groups = true;
    rejects(&plan, INVALID_SCREEN);
    plan.screens[0].edited.has_nested_groups = false;
    plan.screens[0].edited.has_known_unexported_content = true;
    rejects(&plan, INVALID_SCREEN);
}

#[test]
fn screen_replacement_requires_exact_old_files_and_an_edited_package() -> Result<()> {
    let mut plan = review();
    let row = &mut plan.screens[0];
    row.action = Action::Replace;
    row.replace_requested = true;
    row.baseline = Some(row.edited.clone());
    row.target = row.baseline.clone();
    rejects(&plan, SCREEN_DECISION);
    plan.screens[0].edited.files.event_module = Some("b".repeat(64));
    validate(&plan)?;
    plan.screens[0].target.as_mut().unwrap().files.screen = "A".repeat(64);
    rejects(&plan, SCREEN_DECISION);
    plan.screens[0].changed_target_files.push("other".into());
    rejects(&plan, INVALID_SCREEN);
    Ok(())
}

#[test]
fn asset_names_are_unique_per_kind_and_script_paths_must_match() {
    let mut plan = review();
    let first = asset("script", "Panel/Scripts/Pump.hmi.yml");
    let other = asset("script", "Panel/Scripts/Area/Pump.hmi.yml");
    plan.assets = Some(vec![first.clone(), other]);
    rejects(&plan, INVALID_ASSET);
    let mut invalid = first.clone();
    invalid.edited.files[1].path = "Panel/Scripts/Other.hmi.js".into();
    plan.assets = Some(vec![invalid]);
    rejects(&plan, INVALID_ASSET);
    let mut invalid = first;
    invalid.changes.push(" ".into());
    plan.assets = Some(vec![invalid]);
    rejects(&plan, INVALID_ASSET);
}

#[test]
fn tag_merges_allow_legacy_capture_names_but_scripts_require_exact_files() -> Result<()> {
    let mut plan = review();
    let mut tags = asset("tags", "Panel/HMI tags/Pump.hmi.yml");
    tags.action = Action::Replace;
    tags.replace_requested = true;
    tags.target = Some(tags.edited.clone());
    tags.baseline = Some(asset("tags", "Panel/HMI tags/Pump.tagtable.hmi.yml").edited);
    let mut script = asset("script", "Panel/Scripts/Pump.hmi.yml");
    script.action = Action::Replace;
    script.replace_requested = true;
    script.baseline = Some(script.edited.clone());
    script.target = script.baseline.clone();
    script.edited.files[1].sha256 = Some("b".repeat(64));
    plan.assets = Some(vec![tags, script]);
    validate(&plan)?;
    let mut moved = plan.clone();
    moved.assets.as_mut().unwrap()[0].baseline =
        Some(asset("tags", "Panel/HMI tags/Other/Pump.hmi.yml").edited);
    rejects(&moved, ASSET_DECISION);
    plan.assets.as_mut().unwrap()[1]
        .target
        .as_mut()
        .unwrap()
        .files[1]
        .sha256 = Some("c".repeat(64));
    rejects(&plan, ASSET_DECISION);
    plan.assets.as_mut().unwrap()[1].edited.files.swap(0, 1);
    rejects(&plan, INVALID_ASSET);
    Ok(())
}
