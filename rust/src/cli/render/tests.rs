use super::*;
use std::fs;

const SOURCE: &str = "Station/Panel/Screens/Test.screen.hmi.yml";
const SCREEN: &str = "#Version: 2.0\nScreens:\n  Test:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n    Layers: {}\n";

fn project(root: &Path) -> std::path::PathBuf {
    let source = root.join("export").join(SOURCE);
    fs::create_dir_all(source.parent().unwrap()).unwrap();
    fs::write(source, SCREEN).unwrap();
    let project = root.join("Panel.deifinu");
    deifinu::editor::create(&project, Some(&root.join("export"))).unwrap();
    project
}

#[test]
fn renders_a_saved_bundle_without_editor_state_or_a_held_project_lock() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let project = project(root);
    let image = root.join("image.png");
    let layout = root.join("image.layout.json");
    fs::create_dir(project.join("graphics")).unwrap();
    fs::write(project.join("graphics/icon"), b"icon").unwrap();
    fs::write(project.join("unrelated"), b"private").unwrap();

    let result = capture(root, &project, "Test", &image, &layout, |payload| {
        let request: Value = serde_json::from_slice(&fs::read(payload.join("request.json"))?)?;
        assert_eq!(request, json!({"screen": SOURCE}));
        let copy = payload.join("bundle");
        assert!(!copy.join(".editor").exists());
        assert!(!copy.join("unrelated").exists());
        assert_eq!(fs::read(copy.join("graphics/icon"))?, b"icon");
        let edit = ProjectEdit::open(&project).unwrap();
        for path in edit
            .project()
            .files()
            .keys()
            .filter(|p| !p.starts_with(".editor/"))
        {
            assert_eq!(
                fs::read(project.join(path))?,
                fs::read(copy.join(path))?,
                "{path}"
            );
        }
        let source = Path::new("source").join(SOURCE);
        fs::write(project.join(&source), "newer")?;
        assert_eq!(fs::read_to_string(copy.join(source))?, SCREEN);
        fs::write(payload.join("screen.png"), [0; 24])?;
        fs::write(payload.join("layout.json"), "{}")?;
        Ok(process::Outcome::Success)
    })
    .unwrap();
    assert_eq!(
        result,
        json!({"contract":"1.0", "command":"render", "ok":true,
        "changed":[image, layout], "diagnostics":[], "hash":null,
        "data":{"image":image,"layout":layout}})
    );
    assert_eq!(fs::read(image).unwrap(), [0; 24]);
    assert_eq!(fs::read(layout).unwrap(), b"{}");
    assert_eq!(fs::read_dir(root.join("workspaces")).unwrap().count(), 0);
}

#[test]
fn timeout_and_host_failures_do_not_publish_even_if_a_png_was_staged() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let project = project(root);
    let image = root.join("file.png");
    let layout = root.join("file.layout.json");
    for (outcome, code) in [
        (process::Outcome::Failed, "runtime_missing"),
        (process::Outcome::TimedOut, "render_timeout"),
    ] {
        let result = capture(root, &project, SOURCE, &image, &layout, |payload| {
            fs::write(payload.join("screen.png"), [1; 32])?;
            fs::write(
                payload.join("error.json"),
                r#"{"Code":"runtime_missing","Message":"No WebView2."}"#,
            )?;
            Ok(outcome)
        })
        .unwrap();
        assert_eq!(result["ok"], false);
        assert_eq!(result["diagnostics"][0]["code"], code);
        assert!(!image.exists() && !layout.exists());
        assert_eq!(fs::read_dir(root.join("workspaces")).unwrap().count(), 0);
    }
}

#[test]
fn limits_count_shared_directories_once_and_include_the_bundle_root() {
    let paths: Vec<_> = (0..8192).map(|i| format!("dir-{i}/file")).collect();
    let entries = paths.iter().map(|s| (s.as_str(), 0));
    assert!(check_limits(entries.clone().take(8191).chain([("dir-1/extra", 0)])).is_ok());
    assert_eq!(
        check_limits(entries).unwrap_err(),
        "The render bundle contains too many directories."
    );
    assert_eq!(
        check_limits(std::iter::repeat_n(("shared/name", 0), 8193)).unwrap_err(),
        "The render bundle contains too many files."
    );
    let full = std::iter::repeat_n(("file", 32 * 1024 * 1024), 4);
    assert!(check_limits(full.clone()).is_ok());
    assert!(check_limits(full.chain([("extra", 1)])).is_err());
}

#[test]
fn renderer_errors_are_bounded_and_must_supply_a_code_and_message() {
    let dir = tempfile::tempdir().unwrap();
    let fallback = renderer_error(dir.path());
    assert_eq!(fallback["diagnostics"][0]["code"], "render_failed");
    let file = dir.path().join("error.json");
    for invalid in [
        "{",
        "{}",
        r#"{"code":"x","message":""}"#,
        r#"{"message":"x","code":0}"#,
    ] {
        fs::write(&file, invalid).unwrap();
        assert_eq!(renderer_error(dir.path()), fallback);
    }
    let valid = format!("{:<16384}", r#"{"code":"x","message":"host error"}"#);
    fs::write(&file, &valid).unwrap();
    assert_eq!(renderer_error(dir.path())["diagnostics"][0]["code"], "x");
    fs::write(&file, valid + " ").unwrap();
    assert_eq!(renderer_error(dir.path()), fallback);
}
