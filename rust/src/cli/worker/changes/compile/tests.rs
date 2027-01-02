use super::*;
use std::path::Path;

fn approved() -> Approved<'static> {
    Approved {
        pid: 42,
        project: Path::new("Lab.ap21_1"),
        device: "Panel",
        station: "PC",
        software: "Panel",
    }
}

fn reply() -> Value {
    json!({
        "deviceName": "PC", "softwareName": "Panel", "compiledWith": "deviceItem",
        "state": "Warning", "errorCount": 0, "warningCount": 1, "durationMs": 12_345,
        "isModified": false, "becameModified": true, "saved": false,
        "notSavedReason": null, "warnings": ["Synthetic warning."],
        "messages": [
            {"depth":0, "state":"Warning", "path":"Panel", "description":null},
            {"depth":1, "state":"Warning", "path":"Screens", "description":"Łódź has no start screen."}
        ],
        "messagesTruncated": false
    })
}

fn rendered(reply: Value, save: bool) -> (u8, String, String) {
    let report = decode(&approved(), save, reply).unwrap();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let status = finish(&report, None, &mut out, &mut err).unwrap();
    (
        status,
        String::from_utf8(out).unwrap(),
        String::from_utf8(err).unwrap(),
    )
}

#[test]
fn nested_messages_and_dirty_warning_match_the_managed_summary() {
    let (code, out, err) = rendered(reply(), false);
    assert_eq!(code, 0);
    assert_eq!(
        out,
        format!(
            "Compiled PC (Panel) through its device item in 12.3 s: Warning, 0 errors, 1 warning.{EOL}  Warning  Panel{EOL}    Warning  Screens: Łódź has no start screen.{EOL}Save the project in TIA Portal so Deifinu reads this compile.{EOL}"
        )
    );
    assert_eq!(
        err,
        format!(
            "Warning: Synthetic warning.{EOL}Warning: Compiling made the project modified.{EOL}"
        )
    );
}

#[test]
fn rounds_elapsed_milliseconds_half_up_and_confirms_only_an_actual_save() {
    let mut result = reply();
    result["saved"] = json!(true);
    result["compiledWith"] = json!("software");
    for (duration, printed) in [
        (0, "0.0"),
        (49, "0.0"),
        (50, "0.1"),
        (1_950, "2.0"),
        (12_350, "12.4"),
    ] {
        result["durationMs"] = json!(duration);
        let (code, out, err) = rendered(result.clone(), true);
        assert_eq!(code, 0);
        assert!(out.contains(&format!("through its software in {printed} s")));
        assert!(out.ends_with(&format!("Compiled and saved.{EOL}")));
        assert!(!out.contains("Save the project"));
        assert!(!err.contains("made the project modified"));
    }
    result["saved"] = json!(false);
    result["notSavedReason"] = json!("Save refused.");
    let (code, out, err) = rendered(result, true);
    assert_eq!(code, 1);
    assert!(err.ends_with(&format!("Error: Save refused.{EOL}")));
    assert!(!out.contains("Compiled and saved."));
}

#[test]
fn a_failed_compile_reports_its_first_hundred_messages_and_no_save_advice() {
    let mut result = reply();
    result["state"] = json!("Error");
    result["compiledWith"] = json!("device");
    result["errorCount"] = json!(1);
    result["warningCount"] = json!(100);
    let messages: Vec<_> = (0..101)
        .map(|i| json!({"state":"Warning","path":format!("row-{i}"),"depth":8}))
        .collect();
    result["messages"] = Value::Array(messages);
    let (code, out, err) = rendered(result, false);
    assert_eq!(code, 1);
    assert!(out.contains("through its device in 12.3 s: Error, 1 error, 100 warnings."));
    assert!(out.contains("                  Warning  row-99"));
    assert!(!out.contains("row-100"));
    assert!(!out.contains("Save the project"));
    assert!(err.contains("There are more messages"));
    let mut truncated = reply();
    truncated["messagesTruncated"] = json!(true);
    assert!(
        rendered(truncated, false)
            .2
            .contains("There are more messages")
    );
}

#[test]
fn malformed_rows_counts_and_contradictory_outcomes_never_confirm_a_save() {
    let mut saved = reply();
    saved["saved"] = json!(true);
    for (field, value) in [
        ("deviceName", json!("Other")),
        ("softwareName", json!("Other")),
        ("compiledWith", json!("unknown")),
        ("state", json!("Error")),
        ("state", json!("Unknown")),
        ("durationMs", json!(-1)),
        ("warningCount", json!(-1)),
        ("errorCount", json!(1)),
        ("isModified", json!(true)),
        ("notSavedReason", json!("Refused.")),
        ("messages", json!([null])),
        ("messages", json!([{"depth": -1}])),
        ("messages", json!([{"depth": 9}])),
        ("messages", json!([{"depth": 0,"state":"Error"}])),
        ("messages", Value::Array(vec![json!({"depth":0}); 501])),
    ] {
        let mut malformed = saved.clone();
        malformed[field] = value;
        let error = decode(&approved(), true, malformed).err().unwrap();
        assert_eq!(error.code, "worker_protocol", "{field}");
    }
    assert!(decode(&approved(), false, saved).is_err());
    assert!(decode(&approved(), true, reply()).is_err());
}

#[test]
fn broken_output_reports_the_worker_outcome_without_requesting_a_second_compile() {
    let mut result = reply();
    result["saved"] = json!(true);
    let report = decode(&approved(), true, result).unwrap();
    let error = finish(
        &report,
        None,
        &mut io::Cursor::new(&mut [0u8; 1][..]),
        &mut Vec::new(),
    )
    .unwrap_err();
    assert!(error.to_string().contains("saved the project"));
    let interrupted = Some(io::Error::from(io::ErrorKind::BrokenPipe));
    let error = finish(&report, interrupted, &mut Vec::new(), &mut Vec::new()).unwrap_err();
    assert!(error.to_string().contains("saved the project"));
}
