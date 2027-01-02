use super::super::{Action, stamp};
use super::*;

const DEVICE: &str = "Panel";
const PATH: &str = "Panel/HMI tags/Probe.hmi.yml";
const APPROVED: &str = "#Version: 2.0
TagTables:
  Probe:
    ObjectType: TagTable
    SimpleTags:
      Edited:
        ObjectType: HmiSimpleTag
        DataType: Bool
        InitialValue: True
        Address: ''
";
const PREVIOUS: &str = "#Version: 2.0
TagTables:
  Probe:
    ObjectType: TagTable
    SimpleTags:
      Edited: {ObjectType: HmiSimpleTag, DataType: Bool, InitialValue: False}
      Omitted: {ObjectType: HmiSimpleTag, DataType: DInt, InitialValue: 17}
";
const FRESH: &str = "#Version: 2.0
TagTables:
  Probe:
    ObjectType: TagTable
    SimpleTags:
      Edited: {ObjectType: HmiSimpleTag, DataType: Bool, StartValue: ' true ', Connection: ''}
      Omitted: {ObjectType: HmiSimpleTag, DataType: DInt, InitialValue: 17, PlcTag: ''}
";

fn workspace(files: &[(&str, &str)]) -> Result<Workspace> {
    Workspace::project_inventory(files.iter().map(|(path, _)| *path), |file| {
        let (_, text) = files.iter().find(|(path, _)| *path == file).unwrap();
        Ok(text.as_bytes().to_vec())
    })
}

fn check(edited: &str, previous: Option<&str>, files: &[(&str, &str)]) -> Result<Vec<Value>> {
    let target = previous.map(|text| stamp("Probe", PATH, text.as_bytes()));
    let row = AssetPlan {
        edited: stamp("Probe", PATH, edited.as_bytes()),
        baseline: target.clone(),
        target,
        replace_requested: previous.is_some(),
        action: if previous.is_some() {
            Action::Replace
        } else {
            Action::Create
        },
        diagnostics: vec![],
        changes: vec![],
    };
    let backup = previous
        .map(|text| workspace(&[(PATH, text)]))
        .transpose()?;
    compare(
        &row,
        &workspace(&[(PATH, edited)])?,
        backup.as_ref(),
        &workspace(files)?,
        DEVICE,
    )
}

#[test]
fn merge_accepts_value_aliases_empty_bindings_and_unchanged_omissions() -> Result<()> {
    assert!(check(APPROVED, Some(PREVIOUS), &[(PATH, FRESH)])?.is_empty());
    let created = check(APPROVED, None, &[(PATH, FRESH)])?;
    assert_eq!(created.len(), 1);
    assert_eq!(created[0]["code"], "fresh_unexpected_tag");
    assert_eq!(created[0]["item"], "Omitted");
    Ok(())
}

#[test]
fn explicit_scalar_types_affect_properties_and_omissions_without_changing_internal_identity()
-> Result<()> {
    let edited = APPROVED
        .replace("DataType: Bool", "DataType: DInt")
        .replace("True", "23");
    for (field, value) in [
        ("ObjectType", "HmiSimpleTag"),
        ("DataType", "DInt"),
        ("InitialValue", "23"),
    ] {
        let annotated = edited.replace(
            &format!("{field}: {value}"),
            &format!("{field}: !!str {value}"),
        );
        let issues = check(&edited, None, &[(PATH, &annotated)])?;
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["code"], "fresh_tag_property_changed");
        assert_eq!(issues[0]["property"], field);
        assert!(check(&annotated, None, &[(PATH, &annotated)])?.is_empty());
    }

    let annotated = FRESH.replace("InitialValue: 17", "InitialValue: !!str 17");
    let issues = check(APPROVED, Some(PREVIOUS), &[(PATH, &annotated)])?;
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0]["code"], "fresh_omitted_tag_changed");
    assert_eq!(issues[0]["item"], "Omitted");
    let header = FRESH.replace("ObjectType: TagTable", "ObjectType: !!str TagTable");
    assert!(check(APPROVED, Some(PREVIOUS), &[(PATH, &header)])?.is_empty());
    Ok(())
}

#[test]
fn explicit_types_follow_property_aliases_and_the_existing_bool_exception() -> Result<()> {
    let expected = APPROVED
        .replace("DataType: Bool", "DataType: DInt")
        .replace("True", "!!str 23");
    let alias = expected.replace("InitialValue", "StartValue");
    assert!(check(&expected, None, &[(PATH, &alias)])?.is_empty());
    let plain = alias.replace("!!str ", "");
    let changed = check(&expected, None, &[(PATH, &plain)])?;
    assert_eq!(changed[0]["property"], "InitialValue");
    let boolean = APPROVED.replace("InitialValue: True", "StartValue: !!str TRUE");
    assert!(check(APPROVED, None, &[(PATH, &boolean)])?.is_empty());
    Ok(())
}

#[test]
fn edited_then_omitted_then_unexpected_diagnostics_keep_their_source_order() -> Result<()> {
    let fresh = FRESH
        .replace("Edited:", "edited:")
        .replace("Bool", "DInt")
        .replace("' true '", "False")
        .replace("Connection: ''", "Connection: PLC, Unit: bar")
        .replace("InitialValue: 17", "InitialValue: 18")
        + "      Fresh: {ObjectType: HmiSimpleTag}\n";
    let issues = check(APPROVED, Some(PREVIOUS), &[(PATH, &fresh)])?;
    let details: Vec<_> = issues
        .iter()
        .map(|d| {
            (
                d["code"].as_str().unwrap(),
                d["item"].as_str().unwrap(),
                d["property"].as_str(),
            )
        })
        .collect();
    assert_eq!(
        details,
        [
            ("fresh_tag_identity_changed", "Edited", None),
            ("fresh_tag_property_changed", "Edited", Some("DataType")),
            ("fresh_tag_property_changed", "Edited", Some("InitialValue")),
            ("fresh_tag_property_changed", "Edited", Some("Unit")),
            ("fresh_omitted_tag_changed", "Omitted", None),
            ("fresh_unexpected_tag", "Fresh", None),
        ]
    );
    assert_eq!(
        issues[3]["message"],
        "The fresh tag 'Edited' has an unexpected Unit value."
    );
    for issue in issues {
        assert_eq!(issue["sourcePath"], PATH);
        assert!(
            issue["screen"].is_null() && issue["expected"].is_null() && issue["actual"].is_null()
        );
    }
    Ok(())
}

#[test]
fn boolean_equivalence_is_specific_to_bool_initial_values() -> Result<()> {
    let approved = APPROVED.replace("Bool", "String");
    let fresh = approved.replace("True", "true");
    let issues = check(&approved, None, &[(PATH, &fresh)])?;
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0]["property"], "InitialValue");
    let invalid = APPROVED.replace("True", "yes");
    let fresh = invalid.replace("yes", "no");
    assert_eq!(
        check(&invalid, None, &[(PATH, &fresh)])?[0]["code"],
        "fresh_tag_property_changed"
    );
    Ok(())
}

#[test]
fn table_identity_precedes_source_diagnostics_and_field_comparisons() -> Result<()> {
    let moved = "Panel/HMI tags/Nested/Probe.hmi.yml";
    let invalid = APPROVED.replace("ObjectType: TagTable", "ObjectType: Wrong");
    let empty = "#Version: 2.0\nSimpleTags: {}\n";
    for (files, code) in [
        (
            vec![("Peer/HMI tags/Probe.hmi.yml", FRESH)],
            "fresh_tag_table_missing",
        ),
        (
            vec![(PATH, APPROVED), (moved, FRESH)],
            "fresh_tag_table_ambiguous",
        ),
        (
            vec![(moved, "TagTables: {}")],
            "fresh_tag_table_path_changed",
        ),
        (
            vec![(PATH, "TagTables: {}")],
            "fresh_unsupported_format_version",
        ),
        (vec![(PATH, &invalid)], "fresh_tag_table_invalid"),
        (vec![(PATH, empty)], "fresh_tag_missing"),
    ] {
        let issues = check(APPROVED, None, &files)?;
        assert_eq!(issues.len(), 1, "{code}");
        assert_eq!(issues[0]["code"], code);
        assert_eq!(issues[0]["sourcePath"], PATH);
    }
    Ok(())
}

#[test]
fn reject_non_internal_or_expanded_approved_documents_before_readback() {
    for invalid in [
        APPROVED.replace("Address: ''", "Address: DB1"),
        APPROVED.replace("    SimpleTags:", "    Extra: true\n    SimpleTags:"),
        APPROVED.replace("DataType: Bool", "DataType: {Type: Bool}"),
        "#Version: 2.0\nSimpleTags: {Edited: {ObjectType: HmiSimpleTag}}\n".into(),
        "#Version: 2.0\nTagTables: {Probe: {ObjectType: TagTable, SimpleTags: {}}}\n".into(),
    ] {
        let error = check(&invalid, None, &[]).unwrap_err();
        assert_eq!(
            error.to_string(),
            "The approved file does not describe the selected internal tag changes."
        );
    }
}
