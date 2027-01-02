use crate::support;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

pub const PROJECT: &str = "Lab + Ł.deifinu";
pub const EXPORT: &str = "fresh export";
pub const DEVICE: &str = "Station/Panel";
pub const SCREEN: &str = "Station/Panel/Screens/Test.screen.hmi.yml";
pub const ALPHA: &str = "Station/Panel/Screens/Alpha.screen.hmi.yml";
pub const TABLE: &str = "Station/Panel/HMI tags/Probe.hmi.yml";
pub const SCRIPT: &str = "Station/Panel/Scripts/Probe.hmi.js";
pub const META: &str = "Station/Panel/Scripts/Probe.hmi.yml";
pub const REPLACE: &str = "screen_replace_required";
pub const MERGE: &str = "asset_replace_required";

pub const SCREEN_BYTES: &str = "#Version: 2.0
Screens:
  Test:
    ObjectType: HmiScreen
    Width: 320
    Height: 240
";

pub const TAG_BYTES: &str = "#Version: 2.0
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

pub const SCRIPT_BYTES: &str = "export function read() {\n  return 17;\n}\n";
const META_BYTES: &str = "#Version: 2.0
#DirectExport
ScriptModules:
  Probe:
    ObjectType: HmiScriptModule
    ScriptFile: Probe.hmi.js
";

pub struct Lab(TempDir);

impl Lab {
    pub fn new(captured: bool) -> Self {
        let lab = Self(support::portable_cli());
        lab.export(SCREEN, SCREEN_BYTES);
        lab.export(ALPHA, &SCREEN_BYTES.replace("Test:", "Alpha:"));
        lab.export(TABLE, TAG_BYTES);
        lab.export(SCRIPT, SCRIPT_BYTES);
        lab.export(META, META_BYTES);
        let mut args = vec!["project", "create", PROJECT];
        if captured {
            args.extend(["--from", EXPORT]);
        }
        lab.run(&args, true);
        // Establish the persistent writer lock before checking for unexpected writes.
        lab.run(&["project", "inspect", PROJECT, "--kind", "screens"], true);
        lab
    }

    pub fn path(&self, path: &str) -> PathBuf {
        self.0.path().join("work").join(path)
    }

    pub fn write(&self, path: &str, data: &str) {
        let file = self.path(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, data).unwrap();
    }

    pub fn export(&self, path: &str, data: &str) {
        self.write(&format!("{EXPORT}/{path}"), data);
    }

    pub fn edit(&self, path: &str, data: &str) {
        self.write(&format!("{PROJECT}/source/{path}"), data);
    }

    pub fn apply(&self, operations: Value) {
        self.write("ops.json", &json!({"operations": operations}).to_string());
        self.run(&["edit", "apply", PROJECT, "--ops", "ops.json"], true);
    }

    fn run(&self, args: &[&str], ok: bool) -> Value {
        let output = Command::new(self.0.path().join("deifinu-cli.exe"))
            .current_dir(self.path(""))
            .args(args)
            .output()
            .unwrap();
        let reply: Value = serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|e| panic!("{args:?}: {e}; {output:?}"));
        assert!(output.stderr.is_empty(), "{output:?}");
        assert_eq!(
            output.status.code(),
            Some(i32::from(!ok)),
            "{args:?} {reply}"
        );
        assert_eq!(reply["contract"], "1.0");
        assert_eq!(reply["ok"], ok, "{reply}");
        reply
    }

    // Include empty folders so interrupted publication cannot leave private stages.
    fn snapshot(&self) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
        fn collect(dir: &Path, files: &mut BTreeMap<PathBuf, Option<Vec<u8>>>) {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                let kind = entry.file_type().unwrap();
                if kind.is_dir() {
                    collect(&path, files);
                    files.insert(path, None);
                } else {
                    assert!(kind.is_file());
                    files.insert(path.clone(), Some(fs::read(path).unwrap()));
                }
            }
        }
        let mut files = BTreeMap::new();
        collect(&self.path(""), &mut files);
        files
    }

    fn request(
        &self,
        export: &str,
        device: &str,
        out: &str,
        selectors: &[&str],
        ok: bool,
    ) -> Value {
        let mut args = vec![
            "tia",
            "plan",
            PROJECT,
            "--target-export",
            export,
            "--device",
            device,
            "--out",
            out,
        ];
        for &selector in selectors {
            args.extend(["--screen", selector]);
        }
        let reply = self.run(&args, ok);
        assert_eq!(reply["command"], "tia plan");
        reply
    }

    pub fn refusal(
        &self,
        export: &str,
        device: &str,
        out: &str,
        selectors: &[&str],
        code: &str,
    ) -> String {
        let before = self.snapshot();
        let reply = self.request(export, device, out, selectors, false);
        assert_eq!(self.snapshot(), before);
        assert_eq!(reply["changed"], json!([]));
        assert_eq!(reply.get("hash"), Some(&Value::Null));
        assert_eq!(reply.get("data"), Some(&Value::Null));
        let [issue] = reply["diagnostics"].as_array().unwrap().as_slice() else {
            panic!("expected one refusal: {reply}");
        };
        assert_eq!(issue["severity"], "error");
        assert_eq!(issue["code"], code, "{reply}");
        assert_eq!(issue.get("sourcePath"), Some(&Value::Null));
        issue["message"].as_str().unwrap().to_string()
    }

    pub fn plan(&self, out: &str, selectors: &[&str], codes: &[&str]) -> Value {
        self.plan_for_device(r"Station\Panel", out, selectors, codes)
    }

    pub fn plan_for_device(
        &self,
        device: &str,
        out: &str,
        selectors: &[&str],
        codes: &[&str],
    ) -> Value {
        let warning = |code: &str| matches!(code, REPLACE | MERGE);
        let before = self.snapshot();
        let reply = self.request(
            EXPORT,
            device,
            out,
            selectors,
            codes.iter().all(|c| warning(c)),
        );
        let device = device.replace('\\', "/");
        let path = self.path(out);
        assert_eq!(reply["changed"], json!([path]));
        assert_eq!(reply["data"]["planFile"], json!(path));
        let mut after = self.snapshot();
        let bytes = after.remove(&path).unwrap().unwrap();
        assert_eq!(after, before);
        let file = std::str::from_utf8(&bytes).unwrap();
        assert!(file.contains(r"Lab \u002B \u0141.deifinu"));
        let document: Value = serde_json::from_str(file).unwrap();
        assert_eq!(document["version"], 1);
        assert_eq!(
            document["source"],
            json!({
                "project": self.path(PROJECT), "export": self.path(EXPORT),
                "device": device, "screens": selectors,
            })
        );
        let mut review = document["review"].clone();
        assert_eq!(review["version"], 1);
        assert_eq!(review["projectIdentity"], document["source"]["project"]);
        assert_eq!(review["targetIdentity"], document["source"]["export"]);
        assert_eq!(review["devicePath"], device);
        assert_eq!(review["planId"], reply["hash"]);
        let hash = review["planId"].as_str().unwrap();
        assert_eq!(hash.len(), 64);
        assert!(
            hash.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );

        // The desktop file uses numeric enum values. Only stdout uses names.
        let mut diagnostics = review["diagnostics"].as_array().unwrap().clone();
        for key in ["screens", "assets"] {
            let Some(rows) = review.get_mut(key) else {
                assert_eq!(key, "assets");
                continue;
            };
            for row in rows.as_array_mut().unwrap() {
                assert_eq!(row["replaceRequested"], false);
                row["action"] = match row["action"].as_u64() {
                    Some(0) => json!("blocked"),
                    Some(1) => json!("create"),
                    _ => panic!("unexpected action in unapproved plan: {row}"),
                };
                diagnostics.extend(row["diagnostics"].as_array().unwrap().iter().cloned());
            }
        }
        assert_eq!(review, reply["data"]["plan"]);
        assert_eq!(diagnostics.len(), codes.len(), "{reply}");
        for (issue, &code) in diagnostics.iter_mut().zip(codes) {
            assert_eq!(issue["code"], code, "{reply}");
            issue["severity"] = json!(if warning(code) { "warning" } else { "error" });
        }
        assert_eq!(reply["diagnostics"], json!(diagnostics));
        review
    }
}
