//! Process-level save and undo contracts. Each test owns a portable CLI and a synthetic project.
mod support;

use base64::{Engine, engine::general_purpose::STANDARD};
use deifinu::hash::sha256_hex_upper;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

const PROJECT: &str = "Lab.deifinu";
const LOCK: &str = ".editor/write.lock";
const HISTORY: &str = ".editor/history.json";
const SOURCE: &str = "source/Station/Panel/Screens/Test.screen.hmi.yml";
const TRIGGER: &str = "source/Station/Panel/Screens/Test.screen.VirtualTriggerModule.hmi.js";
const APPLY: &[&str] = &["edit", "apply", PROJECT, "--ops", "ops.json"];
const UNDO: &[&str] = &["edit", "undo", PROJECT];
const SCREEN: &str = "\u{feff}#Version: 2.0
Screens:
  Test:
    ObjectType: HmiScreen
    Width: 640
    Height: 360
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Layer: 0
        Items:
          Start:
            ObjectType: HmiButton
            Left: 12 # Original position, Łódź
            Top: 20
            Width: 100
            Height: 40
            Text: Start
";

type Files = BTreeMap<String, Vec<u8>>;

struct Lab(TempDir);

impl Lab {
    fn new(captured: bool) -> Self {
        let lab = Self(support::portable_cli());
        let mut args = vec!["project", "create", PROJECT];
        if captured {
            let file = lab
                .0
                .path()
                .join("export")
                .join(SOURCE.strip_prefix("source/").unwrap());
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, SCREEN.replace('\n', "\r\n")).unwrap();
            args.extend(["--from", "export"]);
        }
        lab.run(&args, None);
        // Establish the persistent writer-lock file before comparing snapshots.
        lab.run(&["project", "inspect", PROJECT, "--kind", "screens"], None);
        assert!(lab.path(LOCK).is_file());
        assert!(!lab.path(HISTORY).exists());
        lab
    }

    fn path(&self, file: &str) -> PathBuf {
        self.0.path().join(PROJECT).join(file)
    }

    fn run(&self, args: &[&str], error: Option<&str>) -> Value {
        let root = self.0.path();
        let output = Command::new(root.join("deifinu-cli.exe"))
            .current_dir(root)
            .args(args)
            .output()
            .unwrap();
        let report: Value = serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|e| panic!("{args:?}: {e}; {output:?}"));
        assert_eq!(
            output.status.code(),
            Some(i32::from(error.is_some())),
            "{args:?} {report}"
        );
        assert!(output.stderr.is_empty(), "{output:?}");
        assert_eq!(report["contract"], "1.0");
        assert_eq!(report["ok"], error.is_none(), "{report}");
        if let Some(code) = error {
            assert_eq!(report["diagnostics"][0]["code"], code, "{report}");
            assert_eq!(report["changed"], json!([]));
        }
        assert!(!self.path(".editor/transaction").exists());
        report
    }

    fn batch(&self, batch: &Value) {
        fs::write(self.0.path().join("ops.json"), batch.to_string()).unwrap();
    }

    fn save(&self, batch: Value) -> Value {
        self.batch(&batch);
        self.run(APPLY, None)
    }

    fn files(&self) -> Files {
        fn collect(root: &Path, dir: &Path, files: &mut Files) {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                let kind = entry.file_type().unwrap();
                if kind.is_dir() {
                    collect(root, &path, files);
                } else {
                    assert!(kind.is_file());
                    let name = path
                        .strip_prefix(root)
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .replace('\\', "/");
                    files.insert(name, fs::read(path).unwrap());
                }
            }
        }
        let root = self.path("");
        let mut files = Files::new();
        collect(&root, &root, &mut files);
        files
    }

    fn matches(&self, expected: &Files) {
        let actual = self.files();
        let different: BTreeSet<_> = expected
            .keys()
            .chain(actual.keys())
            .filter(|path| expected.get(*path) != actual.get(*path))
            .collect();
        assert!(
            different.is_empty(),
            "Unexpected project changes: {different:?}"
        );
    }

    fn undo_to(&self, previous: &Files) {
        self.run(UNDO, None);
        self.matches(previous);
    }

    fn conflict(&self, saved: &Files, path: &str, external: &[u8]) {
        let file = self.path(path);
        fs::write(&file, external).unwrap();
        let conflicted = self.files();
        for _ in 0..2 {
            let report = self.run(UNDO, Some("undo_conflict"));
            assert_eq!(
                report["diagnostics"][0]["message"],
                format!("Cannot undo because this project file changed after the edit: {path}.")
            );
            self.matches(&conflicted);
        }
        if let Some(original) = saved.get(path) {
            fs::write(file, original).unwrap();
        } else {
            fs::remove_file(file).unwrap();
        }
        self.matches(saved);
    }
}

fn move_start(left: i32) -> Value {
    json!({"screen":"Test","operations":[{"op":"moveItem","item":"Start","left":left}]})
}

fn history(files: &Files) -> Value {
    serde_json::from_slice(&files[HISTORY]).unwrap()
}

// Independently check the on-disk undo step against the bytes read before and after the CLI ran.
fn assert_step(before: &Files, after: &Files, changes: &[&str], guards: &[&str]) {
    let stamp = |path: &str| {
        after
            .get(path)
            .map(|bytes| json!({"length":bytes.len(),"hash":sha256_hex_upper(bytes)}))
    };
    let changes: Vec<_> = changes.iter().map(|&path| json!({
        "path":path,"before":before.get(path).map(|bytes| STANDARD.encode(bytes)),"after":stamp(path)
    })).collect();
    let guards: Vec<_> = guards
        .iter()
        .map(|&path| {
            assert_eq!(before.get(path), after.get(path), "{path}");
            json!({"path":path,"expected":stamp(path)})
        })
        .collect();
    let mut expected = if before.contains_key(HISTORY) {
        history(before)
    } else {
        json!({"version":1,"steps":[]})
    };
    expected["steps"]
        .as_array_mut()
        .unwrap()
        .push(json!({"changes":changes,"guards":guards}));
    assert_eq!(history(after), expected);
}

#[test]
fn held_writer_lock_refuses_save_and_undo_without_touching_project_files() {
    let lab = Lab::new(true);
    lab.save(move_start(40));
    lab.batch(&move_start(88));
    let saved = lab.files();
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let lock = options.open(lab.path(LOCK)).unwrap();
    lock.try_lock().unwrap();
    for args in [APPLY, UNDO] {
        let report = lab.run(args, Some("file_error"));
        assert_eq!(
            report["diagnostics"][0]["message"],
            "The project is in use by another Deifinu command. Try again when it finishes."
        );
    }
    drop(lock);
    lab.matches(&saved);
    lab.run(APPLY, None);
    lab.undo_to(&saved);
}

#[test]
fn mixed_preview_stale_edit_and_reverse_undo_preserve_every_project_file() {
    let lab = Lab::new(true);
    let original = lab.files();
    assert_eq!(original[SOURCE], SCREEN.replace('\n', "\r\n").as_bytes());
    let first = lab.save(move_start(40));
    let moved = lab.files();
    let second = lab.save(move_start(88));
    let twice = lab.files();
    let mut stale = move_start(100);
    stale["expectHash"] = first["hash"].clone();
    lab.batch(&stale);
    let refused = lab.run(APPLY, Some("stale_hash"));
    assert_eq!(refused["hash"], second["hash"]);
    lab.matches(&twice);

    lab.batch(&json!({"screen":"Test","expectHash":second["hash"],"operations":[
        {"op":"createGlobalScript","directory":"source/Station/Panel/Scripts","name":"Probe",
         "source":"export function readProbe() { return 19; }"},
        {"op":"setEvent","item":"Start","event":"Tapped","action":{"kind":"script",
         "script":"return probe.readProbe();","imports":[{"module":"Probe","alias":"probe"}]}},
        {"op":"renameGlobalScript","path":"source/Station/Panel/Scripts/Probe.hmi.yml","name":"RenamedProbe"}
    ]}));
    let preview = lab.run(&[APPLY, &["--dry-run"]].concat(), None);
    assert_eq!(preview["data"]["dryRun"], true);
    lab.matches(&twice);
    let saved = lab.run(APPLY, None);
    assert_eq!(saved["changed"], preview["changed"]);
    assert_eq!(saved["hash"], preview["hash"]);
    assert_step(
        &twice,
        &lab.files(),
        &[
            SOURCE,
            "source/Station/Panel/Screens/Test.screen.VirtualEventModule.hmi.js",
            "bundle.json",
            "screens/0001.json",
            "source/Station/Panel/Scripts/RenamedProbe.hmi.yml",
            "source/Station/Panel/Scripts/RenamedProbe.hmi.js",
        ],
        &[
            ".editor/project.json",
            "source/Station/Panel/Screens/Test.screen.TextLibrary.hmi.yml",
            "source/Station/Panel/Screens/Test.screen.FontLibrary.hmi.yml",
            TRIGGER,
        ],
    );
    lab.undo_to(&twice);
    lab.undo_to(&moved);
    lab.undo_to(&original);
    lab.run(UNDO, Some("nothing_to_undo"));
    lab.matches(&original);
}

#[test]
fn overlapping_edits_and_a_new_companion_block_undo_until_repaired() {
    let lab = Lab::new(true);
    let original = lab.files();
    lab.save(move_start(40));
    let saved = lab.files();
    assert_step(
        &original,
        &saved,
        &[SOURCE, "screens/0001.json"],
        &[
            ".editor/project.json",
            "source/Station/Panel/Screens/Test.screen.TextLibrary.hmi.yml",
            "source/Station/Panel/Screens/Test.screen.VirtualEventModule.hmi.js",
            "source/Station/Panel/Screens/Test.screen.FontLibrary.hmi.yml",
            TRIGGER,
            "bundle.json",
        ],
    );
    let external = std::str::from_utf8(&saved[SOURCE])
        .unwrap()
        .replace("Left: 40", "Left: 41");
    assert_ne!(external.as_bytes(), saved[SOURCE]);
    assert_eq!(external.len(), saved[SOURCE].len());
    lab.conflict(&saved, SOURCE, external.as_bytes());
    assert!(!saved.contains_key(TRIGGER));
    lab.conflict(&saved, TRIGGER, b"// independently created\r\n");
    lab.undo_to(&original);
}

#[test]
fn undo_copy_guards_both_screen_packages_and_the_source_view() {
    let lab = Lab::new(false);
    let empty = lab.files();
    lab.save(
        json!({"operations":[{"op":"createScreen","name":"Overview","width":640,"height":360}]}),
    );
    let created = lab.files();
    lab.save(json!({"operations":[{"op":"copyScreen","screen":"Overview","name":"Copied"}]}));
    let copied = lab.files();
    let original = "source/Screens/Overview.screen.hmi.yml";
    let duplicate = "source/Screens/Copied.screen.hmi.yml";
    let missing = "source/Screens/Copied.screen.FontLibrary.hmi.yml";
    assert_step(
        &created,
        &copied,
        &[
            duplicate,
            "screens/0002.json",
            "bundle.json",
            ".editor/project.json",
        ],
        &[
            "source/Screens/Overview.screen.TextLibrary.hmi.yml",
            "source/Screens/Overview.screen.FontLibrary.hmi.yml",
            "source/Screens/Overview.screen.VirtualEventModule.hmi.js",
            "source/Screens/Overview.screen.VirtualTriggerModule.hmi.js",
            original,
            "screens/0001.json",
            "source/Screens/Copied.screen.TextLibrary.hmi.yml",
            missing,
            "source/Screens/Copied.screen.VirtualEventModule.hmi.js",
            "source/Screens/Copied.screen.VirtualTriggerModule.hmi.js",
        ],
    );
    for file in [original, duplicate, "screens/0001.json"] {
        let mut external = copied[file].clone();
        external.push(b'\n');
        lab.conflict(&copied, file, &external);
    }
    lab.conflict(&copied, missing, b"# independently created\n");
    lab.undo_to(&created);
    lab.undo_to(&empty);
}

#[test]
fn invalid_older_step_prevents_consuming_a_valid_newer_step() {
    let lab = Lab::new(true);
    lab.save(move_start(40));
    let previous = lab.files();
    lab.save(move_start(88));
    let saved = lab.files();
    let mut invalid = history(&saved);
    assert_eq!(invalid["steps"].as_array().unwrap().len(), 2);
    invalid["steps"][0]["changes"][0]["before"] = json!("invalid:base64!");
    fs::write(lab.path(HISTORY), invalid.to_string()).unwrap();
    let malformed = lab.files();
    let report = lab.run(UNDO, Some("undo_history_invalid"));
    assert_eq!(
        report["diagnostics"][0]["message"],
        "The saved project undo history is invalid."
    );
    lab.matches(&malformed);
    fs::write(lab.path(HISTORY), &saved[HISTORY]).unwrap();
    lab.undo_to(&previous);
}
