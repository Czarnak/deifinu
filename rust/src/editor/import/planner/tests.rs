use super::*;

fn stamp(name: &str, hash: &str) -> ScreenStamp {
    ScreenStamp {
        name: name.into(),
        source_path: format!("Panel/Screens/{name}.screen.hmi.yml"),
        files: FileHashes {
            screen: hash.repeat(64),
            text_library: None,
            font_library: None,
            event_module: None,
            trigger_module: None,
        },
        has_known_unexported_content: false,
        has_nested_groups: false,
    }
}

fn draft(edited: ScreenStamp) -> Candidate {
    Candidate {
        edited,
        baseline: None,
    }
}

#[test]
fn identity_uses_pascal_case_desktop_bytes_and_complete_normalized_inventory() -> Result<()> {
    let candidate = draft(stamp("Välve", "A"));
    let mut other = stamp("Other", "B");
    other.files.event_module = Some("C".repeat(64));
    let first = plan(
        "P+é",
        "T\\💡",
        "Panel",
        vec![candidate.clone()],
        vec![other.clone()],
    )?;
    // Independent SHA-256 vector over the compact PascalCase document,
    // including escaped UTF-16, absent companions and empty ReplacePaths.
    assert_eq!(
        first.plan_id,
        "3d25889d496bc52f8ba920ec11febf58fa7cba394ffe26f2ee94adcdbb924c93"
    );
    assert_eq!(first.screens[0].action, Action::Create);
    assert_eq!(first.screens[0].edited.files.screen, "a".repeat(64));
    let mut changed = other.clone();
    changed.files.event_module = None;
    let second = plan("P+é", "T\\💡", "Panel", vec![candidate], vec![changed])?;
    assert_ne!(first.plan_id, second.plan_id);

    let a = draft(stamp("💡", "A"));
    let b = draft(stamp("\u{e000}", "B"));
    let extra = stamp("Home", "D");
    let ordered = plan(
        "P",
        "T",
        "Panel",
        vec![b.clone(), a],
        vec![other.clone(), extra.clone()],
    )?;
    let reversed = plan(
        "P",
        "T",
        "Panel",
        vec![draft(stamp("💡", "a")), b],
        vec![extra, other],
    )?;
    assert_eq!(ordered, reversed);
    assert_eq!(ordered.screens[0].edited.name, "💡");
    Ok(())
}

#[test]
fn companion_presence_and_content_drift_precede_replacement_review() -> Result<()> {
    let mut baseline = stamp("Main", "a");
    baseline.files.text_library = Some("B".repeat(64));
    let candidate = Candidate {
        edited: stamp("Main", "c"),
        baseline: Some(baseline.clone()),
    };
    let mut changed = stamp("Main", "d");
    changed.files.trigger_module = Some("1".repeat(64));
    let run = |current| plan("P", "T", "Panel", vec![candidate.clone()], vec![current]);
    let stale = run(changed)?;
    let row = &stale.screens[0];
    assert_eq!(row.diagnostics[0].code, "target_screen_changed");
    assert_eq!(
        row.changed_target_files,
        [
            "Panel/Screens/Main.screen.hmi.yml",
            "Panel/Screens/Main.screen.TextLibrary.hmi.yml",
            "Panel/Screens/Main.screen.VirtualTriggerModule.hmi.js",
        ]
    );
    baseline.files.text_library = Some("b".repeat(64));
    let review = run(baseline.clone())?;
    assert_eq!(
        review.screens[0].diagnostics[0].code,
        "screen_replace_required"
    );
    assert_eq!(review.screens[0].action, Action::Blocked);
    assert!(!review.screens[0].replace_requested);
    assert!(review.screens[0].changed_target_files.is_empty());
    baseline.has_known_unexported_content = true;
    assert_eq!(
        run(baseline)?.screens[0].diagnostics[0].code,
        "screen_content_not_exported"
    );
    Ok(())
}

#[test]
fn collisions_use_normalized_names_but_identity_requires_exact_spelling() -> Result<()> {
    let first = stamp("État", "a");
    let other = stamp("e\u{301}tat", "b");
    let duplicate = plan(
        "P",
        "T",
        "Panel",
        vec![draft(first.clone()), draft(other.clone())],
        vec![],
    )?;
    assert!(
        duplicate
            .screens
            .iter()
            .all(|row| row.diagnostics[0].code == "candidate_name_ambiguous")
    );
    let conflict = plan(
        "P",
        "T",
        "Panel",
        vec![draft(first.clone())],
        vec![other.clone()],
    )?;
    assert_eq!(
        conflict.screens[0].diagnostics[0].code,
        "target_screen_collision"
    );
    let ambiguous = plan(
        "P",
        "T",
        "Panel",
        vec![draft(first.clone())],
        vec![first, other],
    )?;
    assert_eq!(ambiguous.diagnostics.len(), 2);
    assert!(
        ambiguous
            .diagnostics
            .iter()
            .all(|d| d.code == "invalid_target_snapshot")
    );
    assert_eq!(
        ambiguous.screens[0].diagnostics[0].code,
        "target_name_ambiguous"
    );
    assert!(ambiguous.screens[0].target.is_none());
    Ok(())
}

#[test]
fn original_identity_and_target_presence_are_checked_before_replacement() -> Result<()> {
    let main = stamp("Main", "a");
    let mut invalid = main.clone();
    invalid.files.screen.clear();
    for (old, current, expected) in [
        (Some(stamp("Other", "a")), None, "screen_identity_changed"),
        (Some(main.clone()), None, "target_screen_missing"),
        (None, Some(main.clone()), "target_missing_baseline"),
        (Some(main.clone()), Some(invalid), "invalid_target_snapshot"),
        (Some(main.clone()), Some(main.clone()), "screen_unchanged"),
    ] {
        let candidate = Candidate {
            edited: main.clone(),
            baseline: old,
        };
        let review = plan(
            "P",
            "T",
            "Panel",
            vec![candidate],
            current.into_iter().collect(),
        )?;
        let row = &review.screens[0];
        assert_eq!(row.action, Action::Blocked);
        assert_eq!(row.diagnostics[0].code, expected);
        assert_eq!(
            row.diagnostics[0].source_path.as_ref(),
            Some(&main.source_path)
        );
    }
    Ok(())
}

#[test]
fn invalid_paths_and_omitted_content_block_even_new_screens() -> Result<()> {
    for bad in [
        "Bad ",
        "A//B",
        "A/../B",
        "NUL.txt",
        "a/COM¹",
        "a/Lpt9 .xyz",
        "A\\B",
        "A:",
    ] {
        assert!(!safe_path(bad), "{bad}");
    }
    assert!(plan("P", "T", "Panel/CON", vec![], vec![]).is_err());
    let empty = plan("P", "T", ".", vec![], vec![])?;
    assert_eq!(empty.diagnostics[0].code, "no_screens_to_import");
    let mut root = stamp("Home", "d");
    root.source_path = "Screens/Home.screen.hmi.yml".into();
    assert!(valid_stamp(&root, "."));
    root.has_known_unexported_content = true;
    root.has_nested_groups = true;
    let blocked = plan("P", "T", ".", vec![draft(root)], vec![])?;
    assert_eq!(
        blocked.screens[0].diagnostics[0].code,
        "screen_nested_groups"
    );
    for name in ["Space ", "A.B", "Busy?", "Invalid#"] {
        assert!(!valid_stamp(&stamp(name, "f"), "Panel"));
    }
    Ok(())
}
