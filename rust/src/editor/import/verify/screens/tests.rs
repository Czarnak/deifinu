use super::*;
use crate::editor::import::model::{Action, FileHashes, ScreenStamp};
use std::fs;

const PATH: &str = "Panel/Screens/Home.screen.hmi.yml";
const MAIN: &str = "#Version: 2.0\nScreens:\n  Home:\n    ObjectType: HmiScreen\n    Width: 320\n    Height: 240\n";

fn put(root: &Path, path: &str, data: &str) -> Result<()> {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, data)?;
    Ok(())
}

fn row(source: &str) -> ScreenPlan {
    ScreenPlan {
        edited: ScreenStamp {
            name: "Home".into(),
            source_path: PATH.into(),
            files: FileHashes {
                screen: sha256_hex(source.as_bytes()).to_uppercase(),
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
        action: Action::Create,
        replace_requested: false,
        diagnostics: vec![],
        changed_target_files: vec![],
    }
}

#[test]
fn direct_normalizes_bom_and_order_and_reports_missing_or_changed_sources() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let expected = dir.path().join("Home.screen.hmi.yml");
    let actual = dir.path().join("Copy.screen.hmi.yml");
    fs::write(&expected, MAIN)?;
    let (summary, missing) = direct(&expected, &actual)?;
    assert_eq!(
        summary,
        json!({"name":"Home","sourcePath":"Home.screen.hmi.yml","equal":false})
    );
    assert_eq!(missing[0]["code"], "screen_missing");
    assert_eq!(missing[0]["severity"], "error");
    assert_eq!(missing[0].get("language"), Some(&Value::Null));
    let reordered = MAIN.replace("Width: 320\n    Height: 240", "Height: 240\n    Width: 320");
    fs::write(&actual, format!("\u{feff}{reordered}"))?;
    assert_eq!(direct(&expected, &actual)?.0["equal"], true);
    fs::write(&actual, MAIN.replace("320", "420"))?;
    let (summary, drift) = direct(&expected, &actual)?;
    assert_eq!(summary["equal"], false);
    assert_eq!(drift[0]["code"], "property_changed");
    assert_eq!(drift[0]["expected"], 320);
    assert_eq!(drift[0]["actual"], 420);
    assert_eq!(drift[0]["sourcePath"], "Home.screen.hmi.yml");
    assert_eq!(fs::read(&expected)?, MAIN.as_bytes());
    Ok(())
}

#[test]
fn fresh_names_are_device_scoped_and_exact_paths_do_not_hide_duplicates() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let approved = dir.path().join("approved");
    let fresh = dir.path().join("fresh");
    put(&approved, PATH, MAIN)?;
    put(&fresh, "Other/Screens/Home.screen.hmi.yml", MAIN)?;
    let check = || -> Result<Vec<Value>> {
        let ws = Workspace::read(&fresh)?;
        compare(&approved, &row(MAIN), &Index::new(&ws, "Panel"))
    };
    assert_eq!(check()?[0]["code"], "screen_missing");
    put(
        &fresh,
        "Panel/Screens/Sub/home.screen.hmi.yml",
        &MAIN.replace("Home:", "home:"),
    )?;
    assert_eq!(check()?[0]["code"], "fresh_screen_path_changed");
    put(&fresh, PATH, MAIN)?;
    let issues = check()?;
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0]["code"], "fresh_screen_ambiguous");
    Ok(())
}

#[test]
fn approved_hashes_cover_absence_and_the_declared_screen_name() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let approved = dir.path().join("approved");
    let fresh = dir.path().join("fresh");
    put(&fresh, PATH, MAIN)?;
    let ws = Workspace::read(&fresh)?;
    let index = Index::new(&ws, "Panel");
    put(&approved, PATH, MAIN)?;
    assert!(compare(&approved, &row(MAIN), &index)?.is_empty());
    let renamed = MAIN.replace("Home:", "Other:");
    put(&approved, PATH, &renamed)?;
    assert!(compare(&approved, &row(MAIN), &index).is_err());
    let issues = compare(&approved, &row(&renamed), &index)?;
    assert_eq!(issues[0]["code"], "screen_compare_failed");
    let event = &package_paths(PATH)[3];
    put(&approved, event, "// not declared in the plan\n")?;
    let failed = compare(&approved, &row(&renamed), &index).unwrap_err();
    assert!(failed.to_string().contains(event));
    Ok(())
}

#[test]
fn fresh_vci_diagnostics_precede_comparison_and_extra_companions_are_parsed() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let approved = dir.path().join("approved");
    let fresh = dir.path().join("fresh");
    put(&approved, PATH, MAIN)?;
    put(&fresh, PATH, "#Version: 2.0\nScreens: []\n")?;
    let ws = Workspace::read(&fresh)?;
    let issues = compare(&approved, &row(MAIN), &Index::new(&ws, "Panel"))?;
    assert_eq!(issues[0]["code"], "fresh_invalid_document");
    assert_eq!(issues[1]["code"], "actual_verification_unavailable");
    put(&fresh, PATH, MAIN)?;
    let event = &package_paths(PATH)[3];
    let actual = event.replace("VirtualEventModule", "virtualeventmodule");
    put(&fresh, &actual, "export function Broken(")?;
    let ws = Workspace::read(&fresh)?;
    let issues = compare(&approved, &row(MAIN), &Index::new(&ws, "Panel"))?;
    assert_eq!(issues[0]["code"], "fresh_companion_path_changed");
    assert_eq!(issues[0]["sourcePath"], event.as_str());
    assert_eq!(issues[1]["code"], "actual_verification_unavailable");
    assert_eq!(issues[1]["path"], "VirtualEventModule");
    assert!(!serde_json::to_string(&issues)?.contains("Broken"));
    Ok(())
}

#[test]
fn pair_limit_counts_utf8_bytes_except_bom_across_both_packages() -> Result<()> {
    let mut remaining = 4;
    assert_eq!(decode("\u{feff}é".as_bytes(), &mut remaining)?, "é");
    assert_eq!(decode(b"AB", &mut remaining)?, "AB");
    assert!(
        decode(b"C", &mut remaining)
            .unwrap_err()
            .to_string()
            .contains("64 MiB")
    );
    assert!(decode(&[0xff], &mut 1).is_err());
    Ok(())
}
