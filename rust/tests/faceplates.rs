mod support;

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const OUTER: &str = "Outer_V_1_0";
const INNER: &str = "Inner_V_1_1";
const SAVED: &str = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";
const EOL: &str = if cfg!(windows) { "\r\n" } else { "\n" };

fn saved() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(SAVED)
        .canonicalize()
        .unwrap()
}

fn run(root: &Path, args: &[&str], expected: i32) -> (String, String) {
    let cli = support::portable_cli();
    let output = Command::new(cli.path().join("deifinu-cli.exe"))
        .current_dir(root)
        .arg("faceplates")
        .args(args)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(expected), "{args:?} {output:?}");
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    for stream in [&stdout, &stderr] {
        assert!(stream.is_empty() || stream.ends_with(EOL));
        assert!(!stream.replace(EOL, "").contains(['\r', '\n']));
    }
    (stdout, stderr)
}

fn inspect(root: &Path, source: &str, name: &str, status: i32) -> Value {
    let (stdout, stderr) = run(
        root,
        &["inspect", "store", source, "--json", "--type", name],
        status,
    );
    assert!(stderr.is_empty(), "{stderr}");
    assert_eq!(stdout.lines().count(), 1);
    let response: Value = serde_json::from_str(&stdout).unwrap();
    assert!(response.get("status").is_none());
    assert_eq!(response["selectedType"], name);
    response
}

#[test]
fn inspection_prints_dependencies_and_routes_blocking_diagnostics_by_format() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    let saved = saved();
    let source = saved.to_str().unwrap();
    let report = inspect(cwd, source, OUTER, 0);
    let token = report["review"]["token"].as_str().unwrap();
    let definitions = report["review"]["definitions"].as_array().unwrap();
    assert_eq!(definitions.len(), 2);
    assert!(report["differences"][0]["baselineHash"].is_null());
    let dependency = &report["dependencies"][0]["dependencies"][0];
    assert_eq!(dependency["reference"]["kind"], "faceplate");
    let (text, errors) = run(cwd, &["inspect", "store", source, "--type", OUTER], 0);
    assert!(errors.is_empty());
    assert!(text.starts_with(&format!(
        "Review token: {token}{EOL}Selected compiled faceplate: {OUTER}{EOL}"
    )));
    assert_eq!(text.matches("  New definition").count(), 2);
    assert!(text.contains(&format!(
        "  Faceplate {INNER}  {}{EOL}",
        dependency["sha256"].as_str().unwrap()
    )));

    let invalid = inspect(cwd, source, "Outer", 1);
    let issue = &invalid["review"]["diagnostics"][0];
    assert_eq!(issue["code"], "rdf-type-absent");
    assert_eq!(issue["severity"], "error");
    let (text, errors) = run(cwd, &["inspect", "store", source, "--type", "Outer"], 1);
    assert!(text.starts_with("Review token: "));
    assert_eq!(
        errors,
        format!(
            "Error [rdf-type-absent] . (Outer): {}{EOL}",
            issue["message"].as_str().unwrap()
        )
    );
    let (stdout, stderr) = run(
        cwd,
        &[
            "register",
            "store",
            source,
            "--review",
            invalid["review"]["token"].as_str().unwrap(),
            "--type",
            "Outer",
        ],
        1,
    );
    assert!(stdout.is_empty());
    assert_eq!(
        stderr,
        format!(
            "Error registering compiled faceplates: Resolve capture diagnostics before registering definitions.{EOL}"
        )
    );
    assert!(!cwd.join("store").exists());
}

#[test]
fn parent_paths_and_registry_notes_survive_review_and_registration() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let cwd = root.path().join("work");
    let store = root.path().join("store");
    fs::create_dir(&cwd)?;
    fs::create_dir(&store)?;
    let notes = store.join("README.md");
    fs::write(&notes, "Shared definitions")?;

    let saved = Path::new(env!("CARGO_MANIFEST_DIR")).join(SAVED);
    let source = saved.to_str().unwrap();
    let (stdout, stderr) = run(
        &cwd,
        &["inspect", "../store", source, "--type", OUTER, "--json"],
        0,
    );
    assert!(stderr.is_empty());
    let review: Value = serde_json::from_str(&stdout)?;
    assert_eq!(fs::read_dir(&store)?.count(), 1);
    let token = review["review"]["token"].as_str().unwrap();
    let (stdout, stderr) = run(
        &cwd,
        &[
            "register", "../store", source, "--review", token, "--type", OUTER,
        ],
        0,
    );
    assert!(stderr.is_empty());
    assert_eq!(
        stdout,
        format!("Registry store: 2 added, 0 already present, 0 conflicts.{EOL}")
    );
    assert!(store.join("catalog.json").is_file());
    assert_eq!(fs::read_to_string(notes)?, "Shared definitions");
    Ok(())
}

#[test]
fn conflict_choices_are_reviewed_and_committed_together() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let cwd = root.path();
    let saved = saved();
    let source = saved.to_str().unwrap();
    let seed = cwd.join("capture/Outer/v1.0");
    fs::create_dir_all(&seed)?;
    fs::write(
        seed.join("Outer.json"),
        r#"{"type":"Outer","version":"1.0","compiledName":"Outer_V_1_0","screenItems":[]}"#,
    )?;
    let (stdout, stderr) = run(cwd, &["add", "store", "capture"], 0);
    assert_eq!(
        stdout,
        format!("Registry store: 1 added, 0 already present, 0 conflicts.{EOL}")
    );
    assert!(stderr.is_empty());
    let catalog = cwd.join("store/catalog.json");
    let before = fs::read(&catalog)?;
    let review = inspect(cwd, source, OUTER, 0);
    let token = review["review"]["token"]
        .as_str()
        .unwrap()
        .to_ascii_uppercase();
    let definitions = &review["review"]["definitions"];
    assert_eq!(definitions[0]["requiresSelection"], true);
    let outer = definitions[0]["contentHash"].as_str().unwrap();
    let inner = definitions[1]["contentHash"].as_str().unwrap();
    let (text, _) = run(cwd, &["inspect", "store", source, "--type", OUTER], 0);
    assert!(text.contains("  Compared with "));
    assert!(text.contains("  Changed sections: "));
    assert!(text.contains(&format!("  Choose a definition for {OUTER}:{EOL}")));

    let register = |choices: &[&str], status| {
        let mut args = vec![
            "register", "store", source, "--review", &token, "--type", OUTER,
        ];
        args.extend_from_slice(choices);
        run(cwd, &args, status)
    };
    for (choices, error) in [
        (
            vec![],
            "Choose a definition for each reviewed faceplate conflict.",
        ),
        (
            vec!["--select", OUTER, outer, "--select", INNER, outer],
            "Faceplate selection does not name a reviewed entry.",
        ),
    ] {
        let (stdout, stderr) = register(&choices, 1);
        assert!(stdout.is_empty());
        assert_eq!(
            stderr,
            format!("Error registering compiled faceplates: {error}{EOL}")
        );
        assert_eq!(fs::read(&catalog)?, before);
    }
    let (stdout, stderr) = register(
        &[
            "--select",
            OUTER,
            &outer.to_ascii_uppercase(),
            "--select",
            INNER,
            &inner.to_ascii_uppercase(),
        ],
        0,
    );
    assert_eq!(
        stdout,
        format!("Registry store: 2 added, 0 already present, 1 conflicts.{EOL}")
    );
    assert!(stderr.is_empty());
    let index: Value = serde_json::from_slice(&fs::read(catalog)?)?;
    assert_eq!(index["choices"][OUTER], outer);
    assert_eq!(index["choices"][INNER], inner);
    let (_, stale) = register(&[], 1);
    assert_eq!(
        stale,
        format!(
            "Error registering compiled faceplates: The capture or faceplate registry changed. Review it again.{EOL}"
        )
    );

    let (existing, _) = run(cwd, &["inspect", "store", source, "--type", OUTER], 0);
    assert_eq!(
        existing
            .matches("  Matching definition already in registry")
            .count(),
        2
    );
    let (list, _) = run(cwd, &["list", "store"], 0);
    assert!(list.starts_with(&format!("Registry store: 3 entries.{EOL}")));
    assert!(list.contains(&format!("{OUTER}  {outer}{EOL}")));
    let (selected, _) = run(cwd, &["select", "store", OUTER, outer], 0);
    assert_eq!(selected, format!("Selected {OUTER} at {outer}.{EOL}"));
    Ok(())
}

#[test]
fn missing_inputs_use_command_specific_errors_without_writing_the_registry() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path();
    let token = "0".repeat(64);
    let invalid = "Choose a compiled HMI device's I/<device>/Saved folder.";
    for (args, expected) in [
        (vec!["inspect", "store", "missing", "--json"], format!("Error inspecting compiled faceplates: {invalid}")),
        (vec!["register", "store", "missing", "--review", &token], format!("Error registering compiled faceplates: {invalid}")),
        (vec!["select", "store", OUTER, &token], "Error managing faceplate registry: Faceplate selection does not name an entry in the registry.".into()),
    ] {
        let (stdout, stderr) = run(cwd, &args, 1);
        assert!(stdout.is_empty());
        assert_eq!(stderr, format!("{expected}{EOL}"));
        assert!(!cwd.join("store").exists());
    }
}
