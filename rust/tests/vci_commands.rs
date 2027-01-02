mod support;

use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

const EOL: &str = if cfg!(windows) { "\r\n" } else { "\n" };
const WORKSPACE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../tests/fixtures/producer-rdf/workspace"
);
const SAVED: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved"
);

fn run(dir: &Path, args: &[&str], status: i32) -> Output {
    let cli = support::portable_cli();
    let output = Command::new(cli.path().join("deifinu-cli.exe"))
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(status), "{args:?} {output:?}");
    output
}

fn json_line(output: &[u8]) -> Value {
    let line = std::str::from_utf8(output)
        .unwrap()
        .strip_suffix(EOL)
        .unwrap();
    assert!(!line.contains(['\n', '\r']));
    serde_json::from_str(line).unwrap()
}

#[test]
fn losing_the_result_pipe_after_publication_reports_the_existing_bundle() {
    let dir = tempfile::tempdir().unwrap();
    let cli = support::portable_cli();
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let output = Command::new(cli.path().join("deifinu-cli.exe"))
        .current_dir(dir.path())
        .args(["vci", "bundle", WORKSPACE, "published", "--json"])
        .stdout(writer)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let path = dir.path().join("published");
    let error = String::from_utf8(output.stderr).unwrap();
    assert!(error.contains(&path.display().to_string()), "{error}");
    assert!(error.contains("was published to"), "{error}");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    assert!(
        !deifinu::bundle::Document::open(&path)
            .unwrap()
            .screens
            .is_empty()
    );
}

#[test]
fn inventory_diagnostics_are_structured_or_printed_but_never_both() {
    let dir = tempfile::tempdir().unwrap();
    let result = run(dir.path(), &["vci", "inventory", "."], 1);
    assert_eq!(
        result.stdout,
        format!(
            "Workspace language: (unspecified){EOL}Devices: 0{EOL}Screens: 0{EOL}\
             Screen text libraries: 0{EOL}Screen font libraries: 0{EOL}\
             Screen event modules: 0{EOL}Screen trigger modules: 0{EOL}\
             Tag tables: 0{EOL}Global script packages: 0{EOL}"
        )
        .as_bytes()
    );
    assert_eq!(
        result.stderr,
        format!(
            "Error (no-simatic-sd-files) in .: No SIMATIC SD files were found in the folder.{EOL}"
        )
        .as_bytes()
    );
    let result = run(dir.path(), &["vci", "inventory", ".", "--json"], 1);
    assert!(result.stderr.is_empty());
    assert_eq!(
        json_line(&result.stdout),
        json!({
            "language":null,
            "inventory":{"devices":0,"screens":0,"textLibraries":0,"fontLibraries":0,
                "eventModules":0,"triggerModules":0,"tagTables":0,"globalScripts":0},
            "diagnostics":[{"code":"no-simatic-sd-files","path":".",
                "message":"No SIMATIC SD files were found in the folder."}]
        })
    );
}

#[test]
fn unreadable_inventory_has_no_json_payload() {
    let dir = tempfile::tempdir().unwrap();
    let result = run(dir.path(), &["vci", "inventory", "absent", "--json"], 1);
    assert!(result.stdout.is_empty());
    assert_eq!(
        result.stderr,
        format!(
            "Error reading VCI workspace: Could not find a part of the path '{}'.{EOL}",
            dir.path().join("absent").display()
        )
        .as_bytes()
    );
}

#[test]
fn probe_reports_resource_lists_and_faceplate_guidance() {
    let dir = tempfile::tempdir().unwrap();
    let result = run(dir.path(), &["graphics", "probe", SAVED], 0);
    assert!(result.stderr.is_empty(), "{result:?}");
    assert_eq!(
        result.stdout,
        format!(
            "Device: I/1{EOL}Compiled at: (unknown){EOL}Reader: Native RDF{EOL}\
             Images: 1{EOL}Images skipped: 0{EOL}Resource lists: 1 text, 1 graphic.{EOL}\
             Use faceplates inspect to review compiled faceplate definitions.{EOL}"
        )
        .as_bytes()
    );
    let result = run(dir.path(), &["graphics", "probe", "missing/Saved"], 1);
    assert!(result.stdout.is_empty());
    assert_eq!(
        result.stderr,
        format!("Error probing compiled graphics: Choose a compiled HMI device's I/<device>/Saved folder.{EOL}").as_bytes()
    );
}

#[test]
fn probe_warns_about_unsaved_context_but_keeps_saved_timestamp() {
    let dir = tempfile::tempdir().unwrap();
    let saved = dir.path().join("I/1/Saved");
    let context = dir.path().join("I/1/Context");
    fs::create_dir_all(context.join("config")).unwrap();
    for folder in ["general", "graphics", "config"] {
        fs::create_dir_all(saved.join(folder)).unwrap();
    }
    for file in [
        "general/ChromIdentification.rdf",
        "general/textLibrary_2_1033.rdf",
        "general/textListLibrary.rdf",
        "graphics/graphicListLibrary.rdf",
        "graphics/imageLibrary_127.rdf",
        "DownloadTask.xml",
    ] {
        fs::copy(Path::new(SAVED).join(file), saved.join(file)).unwrap();
    }
    let stamp = "config/CompileTimestamp.txt";
    fs::write(saved.join(stamp), "2026-02-01T10:11:12.123+02:30").unwrap();
    fs::write(context.join(stamp), "2026-02-02T10:11:12.123+02:30").unwrap();
    let result = run(dir.path(), &["graphics", "probe", "I/1/Saved"], 0);
    let output = String::from_utf8(result.stdout).unwrap();
    assert!(output.contains(&format!(
        "Compiled at: 2026-02-01T10:11:12.1230000+02:30{EOL}"
    )));
    assert_eq!(
        result.stderr,
        format!("Warning (unsaved-compile): The selected device may have an unsaved Context compile. Only Saved was used.{EOL}").as_bytes()
    );
}

#[test]
fn bundle_validates_the_selected_compile_before_reading_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let result = run(
        dir.path(),
        &[
            "vci",
            "bundle",
            "missing",
            "out",
            "--compiled",
            ".",
            "--json",
        ],
        1,
    );
    assert_eq!(
        result.stderr,
        format!("Error creating VCI bundle: Choose a TIA project or its IM/HMI/I/<device>/Saved folder.{EOL}").as_bytes()
    );
    assert_eq!(
        json_line(&result.stdout),
        json!({"status":"failure","code":"bundle-failed","diagnostics":[]})
    );
    assert!(!dir.path().join("out").exists());
}

#[test]
fn bundle_text_distinguishes_screen_only_from_confirmed_compiled_resources() {
    let dir = tempfile::tempdir().unwrap();
    let result = run(dir.path(), &["vci", "bundle", WORKSPACE, "out"], 0);
    assert!(result.stderr.is_empty());
    assert_eq!(
        result.stdout,
        format!(
            "Bundle written to {}{EOL}Screen-only bundle. No Saved compile was selected.{EOL}",
            dir.path().join("out").display()
        )
        .as_bytes()
    );
    let result = run(
        dir.path(),
        &[
            "vci",
            "bundle",
            WORKSPACE,
            "test.deifinu",
            "--zip",
            "--compiled",
            SAVED,
            "--confirm-unverified-compiled",
        ],
        0,
    );
    assert!(result.stderr.is_empty());
    assert_eq!(
        result.stdout,
        format!(
            "Bundle written to {}{EOL}\
             Graphics: 1 written, 1 named, 0 unnamed, 0 skipped, 1 diagnostics.{EOL}\
             Compiled identity: user-confirmed{EOL}Compiled freshness: unverified{EOL}\
             Resource lists: 1 text, 1 graphic, 0 diagnostics.{EOL}",
            dir.path().join("test.deifinu").display()
        )
        .as_bytes()
    );
}

#[test]
fn missing_dependencies_expose_only_codes_in_bundle_json() {
    let dir = tempfile::tempdir().unwrap();
    let screens = dir.path().join("source/Demo/Panel/Screens");
    fs::create_dir_all(&screens).unwrap();
    fs::write(
        screens.join("Overview.screen.hmi.yml"),
        "#Version: 2.0
Screens:
  Overview:
    ObjectType: HmiScreen
    Width: 480
    Height: 120
    Layers:
      Main:
        ObjectType: HmiLayerPart
        Items:
          A: { ObjectType: HmiGraphicView, Graphic: GraphicCollection.MissingFixtureAsset }
",
    )
    .unwrap();
    let result = run(
        dir.path(),
        &[
            "vci",
            "bundle",
            "source",
            "out",
            "--compiled",
            SAVED,
            "--confirm-unverified-compiled",
            "--json",
        ],
        1,
    );
    assert_eq!(
        json_line(&result.stdout),
        json!({"status":"failure","code":"compiled-dependencies-incomplete",
            "diagnostics":[{"code":"required-graphic"}]})
    );
    let message = String::from_utf8(result.stderr).unwrap();
    assert!(message.starts_with("Error creating VCI bundle: The selected screens have unavailable compiled dependencies. "), "{message}");
    assert!(message.contains("MissingFixtureAsset"), "{message}");
    assert!(message.ends_with(EOL));
    assert!(!dir.path().join("out").exists());
}
