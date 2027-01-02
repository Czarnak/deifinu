//! Exercise the packaged CLI and its actual stdio protocol with a synthetic worker.
#![cfg(windows)]

#[path = "worker/changes.rs"]
mod changes;
#[path = "worker/harness.rs"]
mod harness;
#[path = "worker/live.rs"]
mod live;
mod support;

use harness::{Lab, success};
use serde_json::{Value, json};
use std::fs;

const PROJECT: &str = r"C:\Example\Łódź.ap21_1";
const PING: &[&str] = &["worker", "ping"];
const PORTALS: &[&str] = &["worker", "list-portals"];

fn portals() -> Value {
    json!({"portals": [
        {"processId": 43, "mode": "WithUserInterface", "projectPath": null},
        {"processId": 42, "mode": "WithoutUserInterface", "projectPath": PROJECT}
    ]})
}

fn attached() -> Value {
    json!({
        "workerAttachmentId": "00000000-0000-0000-0000-000000000001",
        "processId": 42, "projectPath": PROJECT, "isModified": true,
        "devices": [
            {"deviceName":"PC", "softwareName":"HMI1", "typeIdentifier":"System:Device.PC",
             "isPcStation":true, "screenCount":120},
            {"deviceName":"Panel", "softwareName":"HMI2", "typeIdentifier":null,
             "isPcStation":false, "screenCount":34}
        ],
        "warnings": ["The project has unsaved changes."]
    })
}

#[test]
fn ping_uses_verified_cache_and_refuses_a_changed_package_even_on_a_cache_hit() {
    let lab = Lab::new();
    let ping = |request: &Value| {
        success(
            request,
            json!({
                "protocolVersion":"0.2", "workerVersion":"0.1.7",
                "framework":".NET Framework 4.8", "is64Bit":true
            }),
        )
    };
    let result = lab.run(PING, ping);
    result.expect(0);
    assert_eq!(
        result.requests,
        [json!({"id":"1","method":"ping","params":null})]
    );
    assert_eq!(
        result.stdout,
        "Worker 0.1.7 (protocol 0.2), .NET Framework 4.8, 64-bit.\r\n"
    );
    assert_eq!(result.stderr, "");
    let exe = result.executable.unwrap();
    let cache = exe.parent().unwrap();
    assert_eq!(exe.file_name().unwrap(), "Deifinu.Worker.exe");
    assert_eq!(cache.parent().unwrap(), lab.root().join("data/worker"));
    assert_eq!(cache, result.cwd.unwrap());
    assert_eq!(
        fs::read(cache.join("support/extra.dll")).unwrap(),
        b"fixture"
    );

    fs::write(lab.root().join("worker/support/extra.dll"), "changed").unwrap();
    let rejected = lab.run(PING, ping);
    rejected.expect(1);
    assert!(
        rejected
            .stderr
            .starts_with("Error (worker_crashed): Could not prepare the worker:")
    );
    assert!(rejected.executable.is_none());
    assert!(rejected.requests.is_empty());
}

#[test]
fn portable_worker_cannot_launch_without_the_packaged_lock() {
    let lab = Lab::new();
    fs::remove_file(lab.root().join("worker.lock")).unwrap();
    let result = lab.run(PORTALS, |request| success(request, portals()));
    result.expect(1);
    assert_eq!(result.stdout, "");
    assert!(
        result
            .stderr
            .starts_with("Error (worker_crashed): Could not prepare the worker:")
    );
    assert!(result.executable.is_none());
}

#[test]
fn list_portals_preserves_worker_order_and_accepts_progress_before_a_result() {
    let lab = Lab::new();
    let result = lab.run(PORTALS, |request| {
        let progress =
            json!({"id":request["id"], "progress":{"done":1,"total":2,"message":"Łódź"}});
        format!("{progress}\r\n{}", success(request, portals()))
    });
    result.expect(0);
    assert_eq!(
        result.requests,
        [json!({"id":"1","method":"listPortals","params":null})]
    );
    assert_eq!(
        result.stdout,
        format!(
            "43  WithUserInterface  (no project open)\r\n42  WithoutUserInterface  {PROJECT}\r\n"
        )
    );
    assert_eq!(result.stderr, "");

    let empty = lab.run(PORTALS, |request| success(request, json!({"portals":[]})));
    empty.expect(0);
    assert_eq!(empty.stdout, "No running TIA Portal was found.\r\n");
}

#[test]
fn devices_discovers_the_requested_project_then_attaches_on_the_same_connection() {
    let lab = Lab::new();
    let result = lab.run(&["live", "devices", "--pid", "42"], |request| {
        success(
            request,
            if request["method"] == "listPortals" {
                portals()
            } else {
                attached()
            },
        )
    });
    result.expect(0);
    assert_eq!(
        result.requests,
        [
            json!({"id":"1","method":"listPortals","params":null}),
            json!({"id":"2","method":"session.attach","params":{"processId":42,"projectPath":PROJECT}})
        ]
    );
    assert_eq!(
        result.stdout,
        format!(
            "Attaching to TIA Portal 42. If TIA Portal asks whether to allow access, answer there.\r\n\
         Project: {PROJECT}\r\nWinCC Unified devices: 2\r\n\
         PC  HMI1  System:Device.PC  120 screens\r\nPanel  HMI2  (type unknown)  34 screens\r\n"
        )
    );
    assert_eq!(
        result.stderr,
        "Warning: The project has unsaved changes.\r\n"
    );
}

#[test]
fn explicit_project_skips_discovery_and_json_never_exposes_attachment_id() {
    let lab = Lab::new();
    let result = lab.run(
        &[
            "live",
            "devices",
            "--pid",
            "42",
            "--project",
            PROJECT,
            "--json",
        ],
        |request| success(request, attached()),
    );
    result.expect(0);
    assert_eq!(
        result.requests,
        [
            json!({"id":"1","method":"session.attach","params":{"processId":42,"projectPath":PROJECT}})
        ]
    );
    let mut public = attached();
    public
        .as_object_mut()
        .unwrap()
        .shift_remove("workerAttachmentId");
    assert_eq!(result.stdout, format!("{public}\r\n"));
    assert_eq!(result.stderr, "");
}

#[test]
fn missing_targets_stop_after_discovery_without_an_attachment_prompt() {
    let lab = Lab::new();
    for (pid, message) in [
        (
            "99",
            "No running TIA Portal has process ID 99. Run 'deifinu-cli worker list-portals'.",
        ),
        (
            "43",
            "TIA Portal 43 has no project open. Open the project in TIA Portal first.",
        ),
    ] {
        let result = lab.run(&["live", "devices", "--pid", pid], |request| {
            success(request, portals())
        });
        result.expect(1);
        assert_eq!(
            result.requests,
            [json!({"id":"1","method":"listPortals","params":null})]
        );
        assert_eq!(result.stdout, "");
        assert_eq!(
            result.stderr,
            format!("Error (target_not_found): {message}\r\n")
        );
    }
}

#[test]
fn worker_errors_keep_remote_codes_and_distinguish_bad_framing_from_eof() {
    let lab = Lab::new();
    for (line, expected) in [
        (
            r#"{"id":"1","ok":false,"error":{"code":"openness_access_denied","message":"Access denied."}}"#,
            "Error (openness_access_denied): Access denied.\r\n",
        ),
        (
            r#"{"id":"2","ok":true,"result":{"portals":[]}}"#,
            "Error (worker_protocol):",
        ),
        ("not JSON", "Error (worker_protocol):"),
        ("", "Error (worker_crashed):"),
    ] {
        let result = lab.run(PORTALS, |_| line.to_owned());
        result.expect(1);
        assert_eq!(result.requests.len(), 1);
        assert_eq!(result.stdout, "");
        assert!(result.stderr.starts_with(expected), "{}", result.stderr);
        if line.is_empty() {
            assert!(
                result.stderr.contains("fixture stopped"),
                "{}",
                result.stderr
            );
        }
    }
}
