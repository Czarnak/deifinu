//! Check the public report and both CLI presentations without starting the worker.
mod support;

use serde_json::Value;
use std::process::Command;

#[test]
fn doctor_checks_the_machine_and_reports_every_result_in_order() -> anyhow::Result<()> {
    let cli = support::portable_cli();
    let temp = tempfile::tempdir()?;
    let portal = temp.path().join("Portal test Łódź");
    std::fs::create_dir(&portal)?;
    let run = |options: &[&str]| {
        Command::new(cli.path().join("deifinu-cli.exe"))
            .current_dir(temp.path())
            .arg("doctor")
            .args(options)
            .env_remove("TiaPortalV21_1Dir")
            .env_remove("TiaPortalV21Dir")
            .env("TiaPortalLocation", format!("  \"{}\"  ", portal.display()))
            .output()
    };

    let json = run(&["--json"])?;
    assert!(json.stderr.is_empty(), "{json:?}");
    let body = std::str::from_utf8(&json.stdout)?;
    assert_eq!(body.lines().count(), 1);
    let report: Value = serde_json::from_str(body)?;
    let checks = report["checks"].as_array().unwrap();
    let expected = [
        ("os", "Windows version"),
        ("netfx48", ".NET Framework 4.8"),
        ("tia-v21", "TIA Portal V21.1"),
        ("openness-assemblies", "TIA Openness files"),
        ("openness-group", "TIA Openness user group"),
        ("webview2", "WebView2 Runtime"),
    ];
    assert_eq!(checks.len(), expected.len());
    let mut lines = Vec::new();
    let mut failed = false;
    for (check, (id, title)) in checks.iter().zip(expected) {
        assert_eq!(check["id"], id);
        assert_eq!(check["title"], title);
        let detail = check["detail"].as_str().unwrap();
        assert!(!detail.is_empty());
        let status = check["status"].as_str().unwrap();
        assert!(matches!(status, "pass" | "warn" | "fail"));
        failed |= status == "fail";
        lines.push(format!("[{}] {title}: {detail}", status.to_uppercase()));
        if status == "pass" {
            assert!(check.get("fix").is_some_and(Value::is_null));
        } else {
            let fix = check["fix"].as_str().unwrap();
            assert!(!fix.is_empty());
            lines.push(format!("       Fix: {fix}"));
        }
    }
    assert_eq!(checks[2]["status"], "pass");
    assert_eq!(
        checks[2]["detail"],
        format!("Found at {}.", portal.display())
    );
    assert_eq!(json.status.code(), Some(i32::from(failed)));

    let text = run(&[])?;
    assert_eq!(text.status, json.status);
    assert!(text.stderr.is_empty(), "{text:?}");
    assert_eq!(
        std::str::from_utf8(&text.stdout)?
            .lines()
            .collect::<Vec<_>>(),
        lines
    );
    Ok(())
}
