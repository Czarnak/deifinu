use super::*;
use crate::editor::import::model::Action;
use std::collections::BTreeMap;

const DEVICE: &str = "Station/Panel";
const META: &str = "Station/Panel/Scripts/Probe.hmi.yml";
const JS: &str = "Station/Panel/Scripts/Probe.hmi.js";
const SOURCE: &[u8] = b"export function show() { return 1; }\n";

fn metadata(name: &str) -> String {
    format!(
        "#Version: 2.0\n#DirectExport\nScriptModules:\n  {name}:\n    ObjectType: HmiScriptModule\n    ScriptFile: {name}.hmi.js\n"
    )
}

fn workspace(files: &[(&str, &[u8])]) -> Workspace {
    let files: BTreeMap<_, _> = files
        .iter()
        .map(|(path, data)| (path.to_string(), data.to_vec()))
        .collect();
    Workspace::from_capture(Default::default(), files).unwrap()
}

fn approved(meta: &str, source: &[u8]) -> (AssetPlan, Workspace) {
    let input = workspace(&[(META, meta.as_bytes()), (JS, source)]);
    let row = AssetPlan {
        edited: read_script(&input, META, Some(JS)).unwrap().stamp,
        baseline: None,
        target: None,
        replace_requested: false,
        action: Action::Create,
        diagnostics: vec![],
        changes: vec![],
    };
    (row, input)
}

#[test]
fn readback_collapses_only_complete_repeated_leading_markers() -> Result<()> {
    let source = format!("{MARKER}\nexport function show() {{ return 1; }}");
    let (row, input) = approved(&metadata("Probe"), source.as_bytes());
    let repeated = format!("\u{feff}{MARKER}\n{MARKER}\n{source}\n\n").replace('\n', "\r\n");
    let reordered = "#Version: 2.0\n# exported\nOther: retained\nScriptModules:\n  Probe:\n    ScriptFile: Probe.hmi.js\n    ObjectType: HmiScriptModule\n";
    let fresh = workspace(&[(META, reordered.as_bytes()), (JS, repeated.as_bytes())]);
    assert!(compare(&row, &input, None, &fresh, DEVICE)?.is_empty());
    assert_eq!(collapse(&format!("{MARKER}\n{MARKER}")), MARKER);
    for changed in [
        String::from_utf8(SOURCE.to_vec()).unwrap(),
        format!("{source}\n{MARKER}"),
        format!("{MARKER}\n{MARKER}extra\n{source}"),
        format!("{}\n{source}", MARKER.replace("Global", "global")),
    ] {
        let fresh = workspace(&[(META, reordered.as_bytes()), (JS, changed.as_bytes())]);
        assert_eq!(
            compare(&row, &input, None, &fresh, DEVICE)?,
            [diagnostic(
                "fresh_script_source_changed",
                "The JavaScript for 'Probe' differs.",
                None,
                Some(JS)
            )]
        );
    }
    Ok(())
}

#[test]
fn metadata_compares_scalar_spellings_before_source_changes() -> Result<()> {
    let meta = metadata("Probe") + "    Enabled: TRUE\n";
    let (row, input) = approved(&meta, SOURCE);
    let fresh = workspace(&[
        (META, meta.replace("TRUE", "true").as_bytes()),
        (JS, b"changed"),
    ]);
    assert_eq!(
        compare(&row, &input, None, &fresh, DEVICE)?,
        [
            diagnostic(
                "fresh_script_metadata_changed",
                "The metadata for script 'Probe' differs.",
                None,
                Some(META)
            ),
            diagnostic(
                "fresh_script_source_changed",
                "The JavaScript for 'Probe' differs.",
                None,
                Some(JS)
            ),
        ]
    );
    let same = workspace(&[
        (META, meta.replace("TRUE", "'TRUE'").as_bytes()),
        (JS, SOURCE),
    ]);
    assert!(compare(&row, &input, None, &same, DEVICE)?.is_empty());
    Ok(())
}

#[test]
fn metadata_compares_collection_annotations_including_the_script_modules_root() -> Result<()> {
    let meta = metadata("Probe") + "    Extra: [first, second]\n";
    let (row, input) = approved(&meta, SOURCE);
    for (field, annotation) in [("ScriptModules:", "!!map"), ("Extra:", "!!seq")] {
        let annotated = meta.replace(field, &format!("{field} {annotation}"));
        let fresh = workspace(&[(META, annotated.as_bytes()), (JS, SOURCE)]);
        let issues = compare(&row, &input, None, &fresh, DEVICE)?;
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["code"], "fresh_script_metadata_changed");
        let (same, same_input) = approved(&annotated, SOURCE);
        assert!(compare(&same, &same_input, None, &fresh, DEVICE)?.is_empty());
    }
    Ok(())
}

#[test]
fn metadata_compares_explicit_scalar_tags_by_field_and_distinguishes_empty_flow_keys() -> Result<()>
{
    let meta = metadata("Probe");
    let (row, input) = approved(&meta, SOURCE);
    for value in ["HmiScriptModule", "Probe.hmi.js"] {
        let tagged = meta.replace(value, &format!("!!str {value}"));
        let fresh = workspace(&[(META, tagged.as_bytes()), (JS, SOURCE)]);
        let issues = compare(&row, &input, None, &fresh, DEVICE)?;
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["code"], "fresh_script_metadata_changed");
        let (tagged_row, tagged_input) = approved(&tagged, SOURCE);
        assert!(compare(&tagged_row, &tagged_input, None, &fresh, DEVICE)?.is_empty());
    }
    let approved_meta = meta.clone() + "    Extra: {Empty: }\n";
    let (row, input) = approved(&approved_meta, SOURCE);
    let different = meta + "    Extra: {Empty:}\n";
    let fresh = workspace(&[(META, different.as_bytes()), (JS, SOURCE)]);
    let issues = compare(&row, &input, None, &fresh, DEVICE)?;
    assert_eq!(issues[0]["code"], "fresh_script_metadata_changed");
    Ok(())
}

#[test]
fn diagnostic_order_distinguishes_missing_ambiguous_moved_and_invalid_packages() -> Result<()> {
    let meta = metadata("Probe");
    let (row, input) = approved(&meta, SOURCE);
    let elsewhere = workspace(&[("Other/Scripts/Probe.hmi.yml", meta.as_bytes())]);
    let missing = compare(&row, &input, None, &elsewhere, DEVICE)?;
    assert_eq!(missing[0]["code"], "fresh_script_missing");
    let moved = "Station/Panel/Scripts/sub/probe.hmi.yml";
    let moved_meta = metadata("probe");
    let collision = workspace(&[
        (META, meta.as_bytes()),
        (JS, SOURCE),
        (moved, moved_meta.as_bytes()),
    ]);
    let ambiguous = compare(&row, &input, None, &collision, DEVICE)?;
    assert_eq!(ambiguous.len(), 1);
    assert_eq!(ambiguous[0]["code"], "fresh_script_ambiguous");
    let moved_only = workspace(&[(moved, moved_meta.as_bytes())]);
    assert_eq!(
        compare(&row, &input, None, &moved_only, DEVICE)?,
        [diagnostic(
            "fresh_script_path_changed",
            format!("The fresh export has this script at '{moved}'."),
            None,
            Some(META)
        )]
    );
    let case = META.replace("Probe", "probe");
    let case_only = workspace(&[(&case, moved_meta.as_bytes())]);
    let issues = compare(&row, &input, None, &case_only, DEVICE)?;
    assert_eq!(issues[0]["code"], "fresh_missing_companion");
    assert_eq!(issues[0]["sourcePath"], case);
    assert_eq!(issues[1]["code"], "fresh_script_path_changed");
    let no_module = workspace(&[(META, meta.as_bytes())]);
    let issues = compare(&row, &input, None, &no_module, DEVICE)?;
    assert_eq!(issues[0]["code"], "fresh_missing_companion");
    assert_eq!(issues[1]["code"], "fresh_script_invalid");
    assert_eq!(
        issues[1]["message"],
        format!("'{META}' is not an exact SIMATIC SD global script package.")
    );
    Ok(())
}

#[test]
fn malformed_approval_is_fatal_but_invalid_fresh_bytes_are_reported_on_the_script() -> Result<()> {
    let meta = metadata("Probe");
    let (mut row, input) = approved(&meta, SOURCE);
    let fresh = workspace(&[(META, meta.as_bytes()), (JS, b"\xef\xbb\xbfabc\xff")]);
    let issues = compare(&row, &input, None, &fresh, DEVICE)?;
    assert_eq!(issues[0]["code"], "fresh_script_invalid");
    assert_eq!(issues[0]["sourcePath"], META);
    assert_eq!(
        issues[0]["message"],
        "Unable to translate bytes [FF] at index 3 from specified code page to Unicode."
    );
    row.edited.name = "Other".into();
    assert_eq!(
        compare(&row, &input, None, &fresh, DEVICE)
            .unwrap_err()
            .to_string(),
        "The approved package does not match script 'Other'."
    );
    Ok(())
}
