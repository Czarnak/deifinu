use super::*;

#[test]
fn command_ledger_distinguishes_usage_errors_from_execution_refusals() {
    let ledger: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../tests/contracts/cli/commands.json"
    ))
    .unwrap();
    for case in ledger {
        if case["kind"] == "Help" {
            continue; // entry point aliases have process coverage
        }
        let args: Vec<OsString> = case["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().into())
            .collect();
        let valid = case["exitCode"] != 2 || case["id"].as_str().unwrap().ends_with("-refused");
        assert_eq!(parse(&args).is_some(), valid, "{}", case["id"]);
    }
}

fn accepts(input: &str) -> bool {
    parse(
        &input
            .split_whitespace()
            .map(OsString::from)
            .collect::<Vec<_>>(),
    )
    .is_some()
}

#[test]
fn accepts_repeatable_selectors_and_permitted_switches() {
    let hash = "aB".repeat(32);
    for command in [
        "live compile --device X --pid 42 --project P --save --allow-project-changes",
        "live probe-defaults --allow-project-changes --pid 42 --device X out",
        "vci bundle --live --device X --pid 3 out --keep-export capture --screen A --screen B --exclude C",
        "vci bundle in out --screen -overview --compiled Saved --confirm-unverified-compiled",
        "render P --out summary.PNG --screen Łódź",
        "tia plan P --out review.json --target-export E --screen A --device D --screen B",
        "tia verify H --target-export E",
        &format!("faceplates register R S --review {hash} --select A {hash} --select B {hash}"),
    ] {
        assert!(accepts(command), "{command}");
    }
}

#[test]
fn rejects_duplicate_ambiguous_and_incompatible_arguments() {
    let hash = "0".repeat(64);
    for command in [
        "live compile --pid 1 --pid 2 --device D",
        "live devices --pid 0",
        "live devices --pid 2147483648",
        "live devices --pid +17",
        "live probe-defaults --pid 42 --device D out --save",
        "vci bundle in out --screen --json",
        "vci bundle in out --exclude Hidden",
        "vci bundle in out --compiled Saved --vci-only",
        "vci bundle in out --confirm-unverified-compiled",
        "vci bundle --live --pid 1 --device D out --compiled Saved --confirm-unverified-compiled",
        "edit apply P --ops a --ops b",
        "edit apply P --live --ops a",
        "edit apply P --ops a --dry-run --live",
        "edit screen-file F --ops a --dry-run --out dir",
        "project create P --from=V",
        "project inspect P --kind tags --kind scripts",
        "faceplates register R S --review bad",
        &format!("faceplates register R S --review {hash} --select A {hash} --select A {hash}"),
        &format!("faceplates register R S --review {hash} --select A z{hash}"),
    ] {
        assert!(!accepts(command), "{command}");
    }
}
