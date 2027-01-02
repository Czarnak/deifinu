use super::*;

const DEVICE: &str = "Station/Panel";
const PROBE: &str = "Station/Panel/HMI tags/Probe.hmi.yml";
const TABLE: &str = "#Version: 2.0
#DirectExport

TagTables:
  Probe:
    ObjectType: TagTable
    SimpleTags:
      Keep:
        ObjectType: HmiSimpleTag
        DataType: DInt
        InitialValue: 17
      Omit:
        ObjectType: HmiSimpleTag
        DataType: Bool
        InitialValue: True
";

type Files<'a> = &'a [(&'a str, &'a str)];

fn workspace(files: Files<'_>) -> Result<Workspace> {
    Workspace::project_inventory(files.iter().map(|(path, _)| *path), |file| {
        let (_, text) = files.iter().find(|(path, _)| *path == file).unwrap();
        Ok(text.as_bytes().to_vec())
    })
}

fn review(local: Files<'_>, before: Files<'_>, fresh: Files<'_>) -> Result<Vec<AssetPlan>> {
    let originals = before
        .iter()
        .map(|(path, text)| {
            (
                format!("source/{path}"),
                sha256_hex(text.as_bytes()).to_ascii_uppercase(),
            )
        })
        .collect();
    let retained = local
        .iter()
        .map(|(path, _)| format!("source/{path}"))
        .collect();
    plan_tables(
        &workspace(local)?,
        Some(&workspace(before)?),
        &workspace(fresh)?,
        DEVICE,
        &originals,
        &retained,
    )
}

#[test]
fn fresh_plain_colon_immediately_before_the_flow_end_is_part_of_the_key() -> Result<()> {
    let flow = |row: &str| {
        format!(
            "#Version: 2.0\nTagTables:\n  Probe:\n    ObjectType: TagTable\n    SimpleTags:\n      Keep: {{{row}}}\n"
        )
    };
    let row = "ObjectType: HmiSimpleTag, DataType: DInt, InitialValue: 17";
    let before = flow(row);
    let local = flow(&row.replace("17", "23"));
    for (field, code) in [
        ("Connection:", "target_tag_changed"),
        ("Connection: ", "asset_replace_required"),
        ("Connection: ''", "asset_replace_required"),
        ("'Connection':", "asset_replace_required"),
        ("'Connection:': ''", "target_tag_changed"),
    ] {
        let fresh = flow(&format!("{row}, {field}"));
        let rows = review(&[(PROBE, &local)], &[(PROBE, &before)], &[(PROBE, &fresh)])?;
        assert_eq!(rows[0].diagnostics[0].code, code, "{field}");
    }
    Ok(())
}

#[test]
fn empty_flow_value_before_comma_has_the_same_stamp_as_an_explicit_empty_string() -> Result<()> {
    let emit = |key: &str| {
        let text = format!("SimpleTags: {{Keep: {{{key}, DataType: DInt}}}}\n");
        super::payload::payload(text.as_bytes(), "Probe", &["Keep"])
    };
    assert_eq!(emit("Connection:")?, emit("Connection: \"\"")?);
    Ok(())
}

#[test]
fn quoted_brace_does_not_change_handling_of_unrelated_anchored_rows() -> Result<()> {
    let text = "SimpleTags:\n  Keep: {ObjectType: HmiSimpleTag, Comment: ':}'}\n  Other: &unused {ObjectType: HmiSimpleTag, DataType: Bool}\n";
    let bytes = super::payload::payload(text.as_bytes(), "Probe", &["Keep"])?;
    let emitted = String::from_utf8(bytes)?;
    assert!(emitted.contains("Comment: ':}'"));
    assert!(!emitted.contains("Other"));
    Ok(())
}

#[test]
fn stamps_only_edited_rows_and_preserves_a_fresh_change_to_an_omitted_tag() -> Result<()> {
    let local = TABLE.replace("17", "23");
    let fresh = TABLE.replace("True", "False");
    let rows = review(&[(PROBE, &local)], &[(PROBE, TABLE)], &[(PROBE, &fresh)])?;
    let [plan] = rows.as_slice() else {
        panic!("expected one tag table")
    };
    assert_eq!(plan.action, Action::Blocked);
    assert!(!plan.replace_requested);
    assert_eq!(
        plan.diagnostics,
        [Diagnostic::new(
            "asset_replace_required",
            "Confirm merging these rows into the existing tag table.",
            Some(PROBE)
        )]
    );
    assert_eq!(plan.changes, ["Update Keep"]);
    // The managed review hashes the partial merge document, while the
    // baseline and fresh stamps cover their entire original byte streams.
    assert_eq!(
        plan.edited.files[0].sha256.as_deref(),
        Some("c2b10f4ea8145ce00d53118d643006de985410b9199b752cf87cbd920369710e")
    );
    assert_eq!(
        plan.baseline.as_ref().unwrap().files[0].sha256,
        Some(sha256_hex(TABLE.as_bytes()))
    );
    assert_eq!(
        plan.target.as_ref().unwrap().files[0].sha256,
        Some(sha256_hex(fresh.as_bytes()))
    );
    Ok(())
}

#[test]
fn compare_only_the_selected_device_and_retarget_new_legacy_tables_in_declaration_order()
-> Result<()> {
    let local = TABLE.replace("Keep:", "Zulu:").replace("Omit:", "Alpha:");
    let rows = review(
        &[
            ("HMI tags/Probe.tagtable.hmi.yml", &local),
            ("Other/HMI tags/Probe.hmi.yml", TABLE),
        ],
        &[],
        &[("Other/HMI tags/Probe.hmi.yml", TABLE)],
    )?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].action, Action::Create);
    assert_eq!(rows[0].changes, ["Create Zulu", "Create Alpha"]);
    assert_eq!(rows[0].edited.source_path, PROBE);
    assert_eq!(rows[0].edited.files[0].path, PROBE);
    assert!(rows[0].baseline.is_none() && rows[0].target.is_none());
    Ok(())
}

#[test]
fn clearing_binding_or_renaming_blocks_the_row_before_target_drift() -> Result<()> {
    let fresh = TABLE.replace("17", "19");
    let baseline = [(PROBE, TABLE)];
    let drifted = [(PROBE, fresh.as_str())];
    let local = TABLE.replace("17", "23");
    let stale = review(&[(PROBE, &local)], &baseline, &drifted)?;
    assert_eq!(stale[0].diagnostics[0].code, "target_tag_changed");
    for invalid in [
        TABLE.replace("        InitialValue: 17\n", ""),
        TABLE.replace("17", "''"),
        TABLE.replace("17", "17\n        Address: DB1"),
        TABLE.replace("17", "17\n        StartValue: 23"),
        TABLE.replace("Keep:", "Moved:"),
        TABLE.split("      Omit:").next().unwrap().to_owned(),
    ] {
        let rows = review(&[(PROBE, &invalid)], &baseline, &drifted)?;
        assert_eq!(rows[0].diagnostics[0].code, "unsupported_tag_change");
    }
    let alias = TABLE.replace("InitialValue: 17", "StartValue: 23");
    assert_eq!(
        review(&[(PROBE, &alias)], &baseline, &baseline)?[0].diagnostics[0].code,
        "asset_replace_required"
    );
    Ok(())
}

#[test]
fn fresh_table_ambiguity_identity_and_baseline_are_checked_before_merge() -> Result<()> {
    let changed = TABLE.replace("17", "23");
    let moved = "Station/Panel/HMI tags/Other/Probe.hmi.yml";
    let known = [(PROBE, TABLE)];
    for (captured, fresh, expected) in [
        (true, vec![], "target_tag_table_missing"),
        (
            false,
            vec![(PROBE, TABLE)],
            "target_tag_table_missing_baseline",
        ),
        (true, vec![(moved, TABLE)], "target_tag_table_collision"),
        (
            true,
            vec![(moved, TABLE), (PROBE, TABLE)],
            "target_tag_table_ambiguous",
        ),
        (
            true,
            vec![(PROBE, "#Version: 2.0\nTagTables: [")],
            "target_tag_table_ambiguous",
        ),
    ] {
        let rows = review(
            &[(PROBE, &changed)],
            if captured { &known } else { &[] },
            &fresh,
        )?;
        assert_eq!(rows[0].action, Action::Blocked);
        assert_eq!(rows[0].diagnostics[0].code, expected);
        assert_eq!(rows[0].diagnostics[0].source_path.as_deref(), Some(PROBE));
    }
    Ok(())
}

#[test]
fn empty_binding_fields_and_formatting_do_not_make_a_semantic_change() -> Result<()> {
    for binding in ["Connection", "Address", "PlcTag", "SymbolicAddress"] {
        let local = TABLE.replace("17", &format!("'17'\n        {binding}: ''"));
        assert!(review(&[(PROBE, &local)], &[(PROBE, TABLE)], &[])?.is_empty());
    }
    Ok(())
}

#[test]
fn tag_names_collide_across_unwrapped_tables_and_table_names_ignore_normalization() -> Result<()> {
    let path = "Station/Panel/HMI tags/House.hmi.yml";
    let other = "#Version: 2.0\nStructureTags:\n  keep:\n    ObjectType: HmiStructureTag\n";
    let rows = review(&[(PROBE, TABLE)], &[], &[(path, other)])?;
    assert_eq!(rows[0].diagnostics[0].code, "target_tag_name_collision");
    let rows = review(&[(PROBE, TABLE), (path, other)], &[(path, other)], &[])?;
    assert_eq!(rows[0].diagnostics[0].code, "candidate_tag_name_collision");
    let table = TABLE.replace("Probe:", "Café:");
    let normalized = TABLE.replace("Probe:", "Cafe\u{301}:");
    let rows = review(
        &[
            ("Station/Panel/HMI tags/Café.hmi.yml", &table),
            (
                "Station/Panel/HMI tags/Group/Cafe\u{301}.hmi.yml",
                &normalized,
            ),
        ],
        &[],
        &[],
    )?;
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .all(|row| row.diagnostics[0].code == "candidate_tag_table_name_collision")
    );
    Ok(())
}

#[test]
fn captured_utf16_tag_rows_are_compared_as_exact_scalar_text() -> Result<()> {
    let bytes: Vec<_> = std::iter::once(0xfeff)
        .chain(TABLE.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    let document = crate::edits::yaml_failsafe(TABLE)?;
    let file = Source {
        path: PROBE,
        bytes: &bytes,
        document: &document,
    };
    let captured = Table::read(file)?;
    let utf8 = Table::read(Source {
        bytes: TABLE.as_bytes(),
        ..file
    })?;
    assert!(Tag::same(captured.rows.first(), utf8.rows.first()));
    assert_ne!(file.stamp(), stamp("Probe", PROBE, TABLE.as_bytes()));
    Ok(())
}

#[test]
fn invalid_table_or_untrustworthy_capture_does_not_produce_a_partial_review() -> Result<()> {
    let removed = review(&[], &[(PROBE, TABLE)], &[]).unwrap_err();
    assert_eq!(
        removed.to_string(),
        format!("Delete or rename the captured tag table '{PROBE}' in TIA.")
    );
    let local = workspace(&[(PROBE, TABLE)])?;
    let retained = BTreeSet::from([format!("source/{PROBE}")]);
    let recorded = BTreeMap::from([(format!("source/{PROBE}"), "0".repeat(64))]);
    let bad = plan_tables(&local, Some(&local), &local, DEVICE, &recorded, &retained).unwrap_err();
    assert_eq!(
        bad.to_string(),
        format!("The captured baseline for '{PROBE}' is missing or changed.")
    );
    for invalid in [
        TABLE.replace("Probe:", "Other:"),
        TABLE.replace("Keep:", "omit:"),
        TABLE.replace("SimpleTags:", "SimpleTags: []\n    Unrelated:"),
    ] {
        assert!(review(&[(PROBE, &invalid)], &[], &[]).is_err());
    }
    Ok(())
}
