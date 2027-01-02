//! Windows process boundary tests. Never use the installed CLI or its data root.
#![cfg(windows)]

use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::os::windows::{fs::OpenOptionsExt, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Output};
use tempfile::TempDir;
use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, GetCurrentProcess, GetProcessTimes};

struct Portable {
    _temp: TempDir,
    root: PathBuf,
}

impl Portable {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Zürich Łódź 東京");
        fs::create_dir_all(root.join("current")).unwrap();
        fs::write(root.join(".portable"), "").unwrap();
        fs::copy(
            env!("CARGO_BIN_EXE_deifinu-cli"),
            root.join("current/deifinu-cli.exe"),
        )
        .unwrap();
        Self { _temp: temp, root }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(self.root.join("current/deifinu-cli.exe"));
        command.current_dir(self.root.parent().unwrap());
        command
    }

    fn activity(&self) -> PathBuf {
        self.root.join("data/installation-activity")
    }

    fn expect_denied(&self, reason: &str) {
        // This would create a new project if dispatch ran before admission.
        let project = self.root.parent().unwrap().join("Demo.deifinu");
        let output = self
            .command()
            .args(["project", "create"])
            .arg(&project)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        assert!(output.stdout.is_empty());
        let error = String::from_utf8(output.stderr).unwrap();
        assert!(error.contains(reason), "{error}");
        assert!(!project.exists());
        assert!(!self.root.join("data/logs").exists());
    }
}

fn records(data: &Path) -> Vec<Value> {
    let mut records = vec![];
    for entry in fs::read_dir(data.join("logs")).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "jsonl") {
            for line in fs::read_to_string(path).unwrap().lines() {
                records.push(serde_json::from_str(line).unwrap());
            }
        }
    }
    records
}

fn assert_help(output: &Output) {
    assert!(output.status.success(), "{output:?}");
    assert!(output.stdout.starts_with(b"Usage:"));
    assert!(output.stderr.is_empty());
}

const RESERVED_OUTPUT: &str = "Choose an output path outside Deifinu's temporary workspace folder.";

#[test]
fn reserved_workspace_bundle_fails_before_reading_the_source() {
    let app = Portable::new();
    let destination = app.root.join("data/workspaces/out");
    // The source is intentionally absent. The managed CLI checks output first.
    let result = app
        .command()
        .args(["vci", "bundle", "source"])
        .arg(&destination)
        .arg("--json")
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(1), "{result:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap(),
        json!({"status":"failure","code":"bundle-failed","diagnostics":[]})
    );
    assert_eq!(
        String::from_utf8(result.stderr).unwrap().trim_end(),
        format!("Error creating VCI bundle: {RESERVED_OUTPUT}")
    );
    assert!(!destination.exists());
}

#[test]
fn reserved_workspace_project_returns_a_file_error_without_creating_a_draft() {
    let app = Portable::new();
    let destination = app.root.join("data/workspaces/Example.deifinu");
    let result = app
        .command()
        .args(["project", "create"])
        .arg(&destination)
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(1), "{result:?}");
    assert!(result.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap(),
        json!({
            "contract":"1.0", "command":"project create", "ok":false,
            "changed":[], "hash":null, "data":null,
            "diagnostics":[{
                "severity":"error", "code":"file_error", "message":RESERVED_OUTPUT,
                "screen":null, "item":null, "property":null, "value":null, "suggestion":null
            }]
        })
    );
    assert!(!destination.exists());
}

#[test]
fn reserved_workspace_probe_still_requires_explicit_project_change_permission_first() {
    let app = Portable::new();
    let destination = app.root.join("data/workspaces/abc");
    let result = app
        .command()
        .args([
            "live",
            "probe-defaults",
            "--pid",
            "1234",
            "--device",
            "DemoPanel",
        ])
        .arg(&destination)
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(2), "{result:?}");
    assert!(result.stdout.is_empty());
    let error = String::from_utf8(result.stderr).unwrap();
    assert_eq!(
        error.trim_end(),
        "Error: probe-defaults creates and deletes a screen, which leaves the project modified. \
         Run it only in a disposable project, and pass --allow-project-changes."
    );
    assert!(!destination.exists());
}

#[test]
fn portable_help_and_usage_failures_leave_redacted_logs_and_no_lease() {
    let app = Portable::new();
    assert_help(&app.command().arg("--help").output().unwrap());
    let failed = app.command().arg("private-argument").output().unwrap();
    assert_eq!(failed.status.code(), Some(2));
    let activity = app.activity();
    assert!(activity.join("admission.lock").is_file());
    assert!(fs::read_dir(activity).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".lease")
    }));
    let logs = records(&app.root.join("data"));
    assert_eq!(
        logs.iter().filter(|r| r["event"] == "cliStarted").count(),
        2
    );
    assert!(
        logs.iter()
            .any(|r| r["event"] == "cliFailed" && r["exitCode"] == 2)
    );
    for record in logs {
        assert_eq!(record["host"], "cli");
        assert!(!record.to_string().contains("private-argument"));
        assert!(!record.to_string().contains("Zürich"));
    }
}

#[test]
fn redirected_stdout_is_utf8_without_a_bom_under_code_page_437() {
    let app = Portable::new();
    // Change the code page only in the child's private hidden console. Use
    // literal arguments, with the Unicode path supplied via current_dir.
    let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
    let output = Command::new(system.join("cmd.exe"))
        .current_dir(app.root.join("current"))
        .creation_flags(CREATE_NO_WINDOW)
        .raw_arg(r#"/d /s /c "chcp 437 >nul && .\deifinu-cli.exe project create Example.deifinu""#)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout.first(), Some(&b'{'));
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(
        response["data"]["path"]
            .as_str()
            .unwrap()
            .contains("Zürich Łódź 東京")
    );
    assert!(output.stderr.is_empty());
}

#[test]
fn broken_help_pipe_fails_without_panicking_or_leaking_the_lease() {
    let app = Portable::new();
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let output = app.command().arg("--help").stdout(writer).output().unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(
        !String::from_utf8(output.stderr)
            .unwrap()
            .contains("panicked")
    );
    assert!(fs::read_dir(app.activity()).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".lease")
    }));
}

#[test]
fn unusable_portable_storage_never_falls_back_to_development() {
    let app = Portable::new();
    let data = app.root.join("data");
    fs::write(&data, b"preserve").unwrap();
    app.expect_denied("writable folder");
    assert_eq!(fs::read(data).unwrap(), b"preserve");
}

#[test]
fn reserved_integration_paths_fail_before_opening_a_project_or_worker() {
    let app = Portable::new();
    for (args, file, expected) in [
        (
            &["render", "P", "--screen", "S", "--out"][..],
            "screen.png",
            "render_failed",
        ),
        (
            &[
                "tia",
                "plan",
                "P",
                "--target-export",
                "E",
                "--device",
                "D",
                "--out",
            ][..],
            "review.json",
            "tia_plan_failed",
        ),
        (
            &[
                "vci", "bundle", "--live", "--pid", "1234", "--device", "D", "--json",
            ][..],
            "out.deifinu",
            "live-export-failed",
        ),
    ] {
        let output = app.root.join("data/workspaces").join(file);
        let result = app.command().args(args).arg(&output).output().unwrap();
        assert_eq!(result.status.code(), Some(1));
        assert!(!output.exists());
        let body: Value = serde_json::from_slice(&result.stdout).unwrap();
        if args[0] == "vci" {
            assert_eq!(body["code"], expected);
            assert!(
                String::from_utf8(result.stderr)
                    .unwrap()
                    .contains(RESERVED_OUTPUT)
            );
        } else {
            assert_eq!(body["diagnostics"][0]["code"], expected);
            assert_eq!(body["diagnostics"][0]["message"], RESERVED_OUTPUT);
            assert!(result.stderr.is_empty());
        }
    }
}

#[test]
fn read_only_portable_root_is_refused_even_when_data_is_writable() {
    use std::io::{BufRead, BufReader, ErrorKind};
    use std::process::Stdio;

    // Keep the ACL snapshot in the helper. Closing stdin on drop releases its
    // wait even if a test assertion panics. Wait for restoration before cleanup.
    struct DenyCreateFiles(process::Child);
    impl Drop for DenyCreateFiles {
        fn drop(&mut self) {
            drop(self.0.stdin.take());
            let result = self.0.wait();
            if !std::thread::panicking() {
                assert!(result.unwrap().success(), "portable ACL restoration failed");
            }
        }
    }

    let app = Portable::new();
    let data = app.root.join("data");
    fs::create_dir(&data).unwrap();
    let probe = app.root.join("write-probe");
    let script = r#"
        $ErrorActionPreference = 'Stop'
        $root = [IO.DirectoryInfo]::new($env:DEIFINU_FIXTURE_ROOT)
        if (!$root.Exists -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Expected an ordinary fixture directory'
        }
        $access = [Security.AccessControl.AccessControlSections]::Access
        $acl = [IO.FileSystemAclExtensions]::GetAccessControl($root, $access)
        $saved = $acl.GetSecurityDescriptorBinaryForm()
        # Some test accounts inherit a noncanonical ACL. Prepend the explicit
        # denial without rewriting the existing ACEs or their inheritance.
        $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($saved, 0)
        $deny = [Security.AccessControl.CommonAce]::new(
            [Security.AccessControl.AceFlags]::None,
            [Security.AccessControl.AceQualifier]::AccessDenied,
            [int][Security.AccessControl.FileSystemRights]::CreateFiles,
            [Security.Principal.WindowsIdentity]::GetCurrent().User,
            $false, $null)
        $descriptor.DiscretionaryAcl.InsertAce(0, $deny)
        $restricted = [byte[]]::new($descriptor.BinaryLength)
        $descriptor.GetBinaryForm($restricted, 0)
        $acl.SetSecurityDescriptorBinaryForm($restricted, $access)
        try {
            [IO.FileSystemAclExtensions]::SetAccessControl($root, $acl)
            [Console]::WriteLine('ready')
            [void][Console]::In.ReadLine()
        } finally {
            $acl.SetSecurityDescriptorBinaryForm($saved, $access)
            [IO.FileSystemAclExtensions]::SetAccessControl($root, $acl)
        }
    "#;
    let mut guard = DenyCreateFiles(
        Command::new("pwsh")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("DEIFINU_FIXTURE_ROOT", &app.root)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut ready = String::new();
    BufReader::new(guard.0.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    assert_eq!(ready.trim_end(), "ready");
    assert_eq!(
        fs::File::create_new(&probe).unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    fs::write(data.join("writable"), b"preserve").unwrap();
    app.expect_denied("writable folder");
    assert_eq!(fs::read(data.join("writable")).unwrap(), b"preserve");
    assert!(!app.activity().exists());
    drop(guard);
    // Test restored access directly. Windows can recalculate inherited ACL entries.
    fs::File::create_new(probe).unwrap();
}

fn current_ticks() -> u64 {
    let mut created = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: the pseudo-handle is valid for this process and each FILETIME
    // is a separate, live output buffer of the size required by Win32.
    let ok = unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    };
    assert_ne!(ok, 0, "{}", std::io::Error::last_os_error());
    // System.DateTime ticks start in year 1, FILETIME ticks in 1601.
    ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
        + 504_911_232_000_000_000
}

fn handoff() -> Value {
    json!({
        "Version": 1, "Nonce": "2e961125-96d2-4799-a1d4-43c978bab235",
        "Owner": { "ProcessId": process::id(), "StartTimeUtcTicks": current_ticks() },
        "Phase": 1, "Helper": null, "Updater": null
    })
}

#[test]
fn live_handoff_blocks_all_work_until_the_desktop_cancels() {
    let app = Portable::new();
    let marker = app.activity().join("handoff.json");
    fs::create_dir_all(app.activity()).unwrap();
    let state = handoff().to_string();
    fs::write(&marker, &state).unwrap();
    let name = "session-11111111111111111111111111111111";
    let session = app.root.join("data/workspaces").join(name);
    fs::create_dir_all(session.join("payload")).unwrap();
    fs::write(session.join("active.lock"), []).unwrap();
    let owner = format!("deifinu-workspace-v1\r\n{name}\r\n2001-01-01T00:00:00.0000000+00:00\r\n");
    fs::write(session.join("owner.txt"), owner).unwrap();
    app.expect_denied("update is in progress");
    assert_eq!(fs::read_to_string(&marker).unwrap(), state);
    assert!(session.join("owner.txt").is_file());

    fs::remove_file(marker).unwrap();
    assert_help(&app.command().arg("-h").output().unwrap());
    assert!(!session.exists());
}

#[test]
fn stale_process_identity_is_recoverable_only_before_updater_launch() {
    let app = Portable::new();
    fs::create_dir_all(app.activity()).unwrap();
    let marker = app.activity().join("handoff.json");
    // The test process is alive but this earlier incarnation of its PID is not.
    let stale = json!({"ProcessId":process::id(), "StartTimeUtcTicks":current_ticks() - 1});
    let mut launching = handoff();
    launching["Phase"] = json!(4);
    launching["Helper"] = stale.clone();
    fs::write(&marker, launching.to_string()).unwrap();
    app.expect_denied("launch status is unknown");
    assert_eq!(fs::read_to_string(&marker).unwrap(), launching.to_string());

    let mut prepared = handoff();
    prepared["Owner"] = stale;
    fs::write(&marker, prepared.to_string()).unwrap();
    assert_help(&app.command().arg("help").output().unwrap());
    assert!(!marker.exists());
}

#[test]
fn held_admission_lock_and_corrupt_state_fail_closed() {
    let app = Portable::new();
    fs::create_dir_all(app.activity()).unwrap();
    let lock = OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(app.activity().join("admission.lock"))
        .unwrap();
    app.expect_denied("could not coordinate");
    drop(lock);
    let marker = app.activity().join("handoff.json");
    fs::write(&marker, b"{").unwrap();
    app.expect_denied("could not coordinate");
    assert_eq!(fs::read(marker).unwrap(), b"{");
}
