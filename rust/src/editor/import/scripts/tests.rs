use super::*;
use serde_json::json;
use std::path::PathBuf;

const DEVICE: &str = "Station/Panel";
const PROBE: &str = "Station/Panel/Scripts/Probe";
const OLD: &str = "export function read() {\n  return 17;\n}\n";
const NEW: &str = "export function read() {\n  return 23;\n}\n";

fn metadata(name: &str) -> String {
    format!(
        "#Version: 2.0\n#DirectExport\nScriptModules:\n  {name}:\n    ObjectType: HmiScriptModule\n    ScriptFile: {name}.hmi.js"
    )
}

fn workspace(scripts: &[(&str, &str)]) -> Workspace {
    let mut files = BTreeMap::new();
    for (stem, source) in scripts {
        let name = stem.rsplit('/').next().unwrap();
        files.insert(format!("{stem}.hmi.yml"), metadata(name).into_bytes());
        files.insert(format!("{stem}.hmi.js"), source.as_bytes().to_vec());
    }
    Workspace::from_capture(PathBuf::new(), files).unwrap()
}

fn originals(ws: &Workspace) -> BTreeMap<String, String> {
    ws.readiness_streams()
        .map(|(path, bytes, _)| {
            (
                format!("source/{path}"),
                crate::hash::sha256_hex_upper(bytes),
            )
        })
        .collect()
}

fn review(current: &Workspace, before: &Workspace, target: &Workspace) -> Result<Vec<AssetPlan>> {
    let candidates = select(
        current,
        current.import_scripts().collect(),
        Some(before),
        DEVICE,
        &originals(before),
    )?;
    compare(candidates, target, DEVICE)
}

#[test]
fn stamps_use_both_original_byte_streams_and_require_a_separate_replace_choice() -> Result<()> {
    let before = workspace(&[(PROBE, OLD)]);
    let edited = workspace(&[(PROBE, NEW)]);
    assert!(review(&before, &before, &before)?.is_empty());
    let row = review(&edited, &before, &before)?.remove(0);
    assert_eq!(row.edited.name, "Probe");
    assert_eq!(row.edited.kind, "script");
    assert_eq!(row.edited.source_path, format!("{PROBE}.hmi.yml"));
    assert_eq!(row.edited.files[0].path, row.edited.source_path);
    assert_eq!(row.edited.files[1].path, format!("{PROBE}.hmi.js"));
    assert_eq!(
        row.edited.files[1].sha256.as_deref(),
        Some("9012e2424c05e2d9d88c117aa6bce709773686ca24e55c1b23e2bab92888830a")
    );
    assert_eq!(row.baseline, row.target);
    assert_eq!(row.action, Action::Blocked);
    assert!(!row.replace_requested);
    assert_eq!(
        row.diagnostics,
        [Diagnostic::new(
            "asset_replace_required",
            "Choose Replace for this existing script to proceed.",
            Some(&row.edited.source_path),
        )]
    );
    assert_eq!(row.changes, ["-   return 17;", "+   return 23;"]);
    Ok(())
}

#[test]
fn new_root_scripts_are_mapped_after_ordinal_selection() -> Result<()> {
    let empty = workspace(&[]);
    let current = workspace(&[
        ("Station/Panel/Scripts/A", "a"),
        ("Scripts/Z", "\u{feff}z\r\n"),
        ("Other/Scripts/Unused", "ignore"),
    ]);
    let rows = review(&current, &empty, &empty)?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].edited.name, "Z");
    assert_eq!(rows[1].edited.name, "A");
    assert_eq!(rows[0].action, Action::Create);
    assert!(rows[0].diagnostics.is_empty());
    assert!(rows[0].baseline.is_none() && rows[0].target.is_none());
    assert_eq!(rows[0].changes, ["+ z"]);
    assert_eq!(
        rows[0].edited.source_path,
        "Station/Panel/Scripts/Z.hmi.yml"
    );
    assert_eq!(
        rows[0].edited.files[1].path,
        "Station/Panel/Scripts/Z.hmi.js"
    );
    let root = compare(
        select(
            &current,
            current.import_scripts().collect(),
            None,
            ".",
            &BTreeMap::new(),
        )?,
        &empty,
        ".",
    )?;
    assert_eq!(root.len(), 1);
    assert_eq!(root[0].edited.files[0].path, "Scripts/Z.hmi.yml");
    let duplicate = workspace(&[("Scripts/Probe", "new"), (PROBE, OLD)]);
    assert_eq!(
        review(&duplicate, &empty, &empty).unwrap_err().to_string(),
        "The plan contains two packages for 'Station/Panel/Scripts/Probe.hmi.yml'."
    );
    Ok(())
}

#[test]
fn missing_colliding_changed_and_ambiguous_names_stay_blocked() -> Result<()> {
    let empty = workspace(&[]);
    let edited = workspace(&[(PROBE, NEW)]);
    let before = workspace(&[(PROBE, OLD)]);
    let changed = workspace(&[(PROBE, "other")]);
    let collision = workspace(&[("Station/Panel/Scripts/sub/probe", OLD)]);
    let ambiguous = workspace(&[(PROBE, OLD), ("Station/Panel/Scripts/sub/probe", OLD)]);
    for (baseline, target, code) in [
        (&before, &empty, "target_script_missing"),
        (&empty, &before, "target_script_missing_baseline"),
        (&before, &changed, "target_script_changed"),
        (&before, &collision, "target_script_collision"),
        (&before, &ambiguous, "script_name_ambiguous"),
    ] {
        let row = review(&edited, baseline, target)?.remove(0);
        assert_eq!(row.action, Action::Blocked);
        assert_eq!(row.diagnostics[0].code, code);
        assert_eq!(
            row.target.is_none(),
            matches!(code, "target_script_missing" | "script_name_ambiguous")
        );
    }
    let names = workspace(&[("Scripts/É", "first"), ("Scripts/sub/e\u{301}", "second")]);
    let rows = review(&names, &empty, &empty)?;
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .all(|row| row.diagnostics[0].code == "script_name_ambiguous")
    );
    Ok(())
}

#[test]
fn current_packages_require_resource_membership_and_report_uncovered_files_in_manifest_order()
-> Result<()> {
    let current = workspace(&[(PROBE, OLD)]);
    let target = workspace(&[]);
    let metadata = format!("source/{PROBE}.hmi.yml");
    let module = format!("source/{PROBE}.hmi.js");
    let sources_only = json!({"contents":{"sources":[metadata, module], "resources":[]}});
    let error = verify_retained(&sources_only, &current, &target, DEVICE).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("Fix the SIMATIC SD global script package for '{PROBE}.hmi.yml'.")
    );
    let split = json!({"contents":{"sources":[module], "resources":[metadata]}});
    let scripts = verify_retained(&split, &current, &target, DEVICE)?;
    assert_eq!(scripts[0].1, None);
    let error = select(&current, scripts, None, DEVICE, &BTreeMap::new()).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("'{PROBE}.hmi.yml' is not an exact SIMATIC SD global script package.")
    );
    Ok(())
}

#[test]
fn retained_coverage_and_original_hashes_are_exact() -> Result<()> {
    let before = workspace(&[(PROBE, OLD)]);
    let empty = workspace(&[]);
    let path = format!("{PROBE}.hmi.yml");
    let js = format!("{PROBE}.hmi.js");
    let mut hashes = originals(&before);
    let retained = json!({"contents":{"resources":hashes.keys().collect::<Vec<_>>()}});
    let scripts = verify_retained(&retained, &before, &empty, DEVICE)?;
    assert_eq!(
        verify_retained(&retained, &empty, &empty, DEVICE)
            .unwrap_err()
            .to_string(),
        format!("Fix the SIMATIC SD global script package for '{js}'.")
    );
    assert_eq!(
        review(&empty, &before, &empty).unwrap_err().to_string(),
        format!("Delete or rename the captured script '{path}' in TIA.")
    );
    hashes.remove(&format!("source/{js}"));
    let error = select(&before, scripts, Some(&before), DEVICE, &hashes).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("The captured baseline for '{path}' is missing or changed.")
    );
    let broken = Workspace::from_capture(
        PathBuf::new(),
        BTreeMap::from([(path.clone(), metadata("Probe").into_bytes())]),
    )?;
    for (current, target) in [(&broken, &empty), (&before, &broken)] {
        let error = verify_retained(&retained, current, target, DEVICE).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "Fix the SIMATIC SD script diagnostic for '{path}': Missing the global script JavaScript file."
            )
        );
    }
    let malformed = Workspace::from_capture(
        PathBuf::new(),
        BTreeMap::from([(path.clone(), metadata("Wrong").into_bytes()), (js, vec![])]),
    )?;
    assert_eq!(
        review(&empty, &empty, &malformed).unwrap_err().to_string(),
        format!("'{path}' is not an exact SIMATIC SD global script package.")
    );
    Ok(())
}

#[test]
fn previews_normalize_only_text_and_limit_each_side_independently() -> Result<()> {
    let old = format!("\u{feff}start\r\n{}end\r\n", "a\r".repeat(10));
    let new = format!("start\n{}🟣\n{}end\n\n", "a".repeat(199), "b\n".repeat(8));
    let changes = preview(Some(old.as_bytes()), new.as_bytes(), true)?;
    assert_eq!(changes.len(), 19);
    assert_eq!(changes[0], "Script metadata changed.");
    assert_eq!(changes[1], "- a");
    assert_eq!(changes[9], "- …");
    assert_eq!(changes[10], format!("+ {}�…", "a".repeat(199)));
    assert_eq!(changes[18], "+ …");
    assert!(preview(Some(b"a\r\nb\r"), b"a\nb\n\n", false)?.is_empty());
    assert_eq!(preview(None, b"", false)?, ["+ "]);
    assert!(preview(None, &[0xff], false).is_err());
    Ok(())
}
