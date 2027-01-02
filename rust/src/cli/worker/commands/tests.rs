use super::*;
use std::io;

const PROJECT: &str = r"C:\Projects\Plant\Plant.ap21_1";

fn portals() -> Value {
    json!({"portals": [
        {"processId":42, "mode":"WithUserInterface", "projectPath":PROJECT},
        {"processId":43, "mode":"WithoutUserInterface", "projectPath":null}
    ]})
}

fn reply() -> Value {
    json!({
        "workerAttachmentId":"2e97db51-953c-4330-a89f-64af3977c8b9",
        "projectPath":PROJECT, "processId":42, "isModified":true,
        "devices":[
            {"deviceName":"PC-System_1", "softwareName":"HMI_RT_4", "typeIdentifier":"System:Device.PC",
             "screenCount":120, "isPcStation":true, "ignored":"private"},
            {"deviceName":"Panel_1", "softwareName":"HMI_RT_5", "screenCount":34}
        ],
        "warnings":["Unsaved project.", "Łódź 🚦"], "ignored":"private"
    })
}

#[test]
fn ping_and_portals_match_the_managed_console() -> anyhow::Result<()> {
    for (is64, bits) in [(true, "64-bit"), (false, "32-bit")] {
        let mut out = Vec::new();
        ping(
            &mut out,
            json!({"protocolVersion":"0.2","workerVersion":"1.0","framework":".NET 4.8","is64Bit":is64}),
        )?;
        assert_eq!(
            String::from_utf8(out)?,
            format!("Worker 1.0 (protocol 0.2), .NET 4.8, {bits}.{EOL}")
        );
    }
    let mut out = Vec::new();
    list(&mut out, portals())?;
    assert_eq!(
        String::from_utf8(out)?,
        format!(
            "42  WithUserInterface  {PROJECT}{EOL}43  WithoutUserInterface  (no project open){EOL}"
        )
    );
    let mut out = Vec::new();
    list(&mut out, json!({"portals":[]}))?;
    assert_eq!(
        String::from_utf8(out)?,
        format!("No running TIA Portal was found.{EOL}")
    );
    Ok(())
}

#[test]
fn explicit_project_is_forwarded_unchanged_and_discovery_never_guesses() -> anyhow::Result<()> {
    let literal = PathBuf::from(r"C:\Other\..\Plant.ap21_1");
    let target = Target {
        pid: 42,
        project: Some(literal.clone()),
    };
    assert_eq!(
        resolve(&target, || panic!("unexpected discovery"))?,
        literal
    );
    let lookup = |pid| resolve(&Target { pid, project: None }, || Ok(portals()));
    assert_eq!(lookup(42)?, Path::new(PROJECT));
    for (pid, message) in [
        (
            43,
            "TIA Portal 43 has no project open. Open the project in TIA Portal first.",
        ),
        (
            99,
            "No running TIA Portal has process ID 99. Run 'deifinu-cli worker list-portals'.",
        ),
    ] {
        let error = lookup(pid).unwrap_err();
        assert_eq!(error.code, "target_not_found");
        assert_eq!(error.message, message);
    }
    let error = resolve(
        &Target {
            pid: 42,
            project: None,
        },
        || Err(Failure::remote("openness_unavailable", "Unavailable.")),
    )
    .unwrap_err();
    assert_eq!(error.code, "openness_unavailable");
    assert_eq!(error.message, "Unavailable.");
    Ok(())
}

#[test]
fn malformed_portal_rows_cannot_supply_a_project_or_partial_output() {
    let target = Target {
        pid: 42,
        project: None,
    };
    for row in [
        json!([42, PROJECT, "WithUI"]),
        json!({"processId":42, "projectPath":""}),
        json!({"processId":42, "projectPath":" \t"}),
        json!({"processId":"42", "projectPath":PROJECT}),
        json!({"processId":42, "projectPath":[PROJECT]}),
        Value::Null,
    ] {
        let response = json!({"portals":[{"processId":1, "projectPath":null}, row]});
        let mut out = Vec::new();
        let error = list(&mut out, response.clone()).unwrap_err();
        assert_eq!(
            error.downcast_ref::<Failure>().unwrap().code,
            "worker_protocol"
        );
        assert!(out.is_empty());
        let error = resolve(&target, || Ok(response)).unwrap_err();
        assert_eq!(error.code, "worker_protocol");
    }
}

#[test]
fn attachment_requires_object_devices_and_a_nonempty_project() {
    for devices in [
        json!([["PC", "HMI", null, true, 12]]),
        json!([[]]),
        json!([null]),
        json!({"deviceName":"PC"}),
        json!([{"screenCount":"12"}]),
    ] {
        let mut result = reply();
        result["devices"] = devices;
        let error = session(42, Path::new(PROJECT), result).unwrap_err();
        assert_eq!(error.code, "worker_protocol");
    }
    let mut result = reply();
    result["projectPath"] = json!(" ");
    let error = session(42, Path::new(PROJECT), result).unwrap_err();
    assert_eq!(error.code, "worker_protocol");
}

#[test]
fn devices_keep_console_warnings_and_structured_output_separate() -> anyhow::Result<()> {
    let session = || session(42, Path::new(PROJECT), reply());
    let (mut out, mut err) = (Vec::new(), Vec::new());
    devices(&mut out, &mut err, 42, false, session)?;
    assert_eq!(
        String::from_utf8(out)?,
        format!(
            "Attaching to TIA Portal 42. If TIA Portal asks whether to allow access, answer there.{EOL}Project: {PROJECT}{EOL}WinCC Unified devices: 2{EOL}PC-System_1  HMI_RT_4  System:Device.PC  120 screens{EOL}Panel_1  HMI_RT_5  (type unknown)  34 screens{EOL}"
        )
    );
    assert_eq!(
        String::from_utf8(err)?,
        format!("Warning: Unsaved project.{EOL}Warning: Łódź 🚦{EOL}")
    );
    let (mut out, mut err) = (Vec::new(), Vec::new());
    devices(&mut out, &mut err, 42, true, session)?;
    assert!(err.is_empty());
    let line = String::from_utf8(out)?;
    assert_eq!(line.lines().count(), 1);
    assert!(line.starts_with(r#"{"processId":42,"projectPath":"C:\\Projects\\Plant\\Plant.ap21_1","isModified":true,"devices":["#));
    assert!(line.ends_with(EOL));
    assert!(line.contains(r#""typeIdentifier":null,"isPcStation":false,"screenCount":34"#));
    assert!(line.contains(r"Łódź \uD83D\uDEA6"));
    assert!(!line.contains("workerAttachmentId") && !line.contains("private"));
    Ok(())
}

#[derive(Default)]
struct Prompt {
    buffer: Vec<u8>,
    flushed: bool,
}

impl Write for Prompt {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.buffer.write(data)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flushed = true;
        Ok(())
    }
}

#[test]
fn a_refused_attach_keeps_the_worker_error_and_only_flushes_a_text_prompt() {
    for json in [true, false] {
        let mut out = Prompt::default();
        let mut err = Vec::new();
        let failure = devices(&mut out, &mut err, 42, json, || {
            Err(Failure::remote("openness_access_denied", "Refused."))
        })
        .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<Failure>().unwrap().code,
            "openness_access_denied"
        );
        assert_eq!(out.flushed, !json);
        assert_eq!(out.buffer.is_empty(), json);
        assert!(err.is_empty());
    }
}

#[test]
fn worker_session_must_identify_the_requested_portal_and_project() -> anyhow::Result<()> {
    session(
        42,
        Path::new(r"c:\projects\folder\..\Plant\plant.ap21_1"),
        reply(),
    )?;
    for (pid, project) in [(7, PROJECT), (42, r"C:\Other.ap21_1")] {
        let error = session(pid, Path::new(project), reply()).unwrap_err();
        assert_eq!(error.code, "worker_protocol");
    }
    let mut result = reply();
    result["devices"][0]["screenCount"] = json!("invalid");
    let error = session(42, Path::new(PROJECT), result).unwrap_err();
    assert_eq!(error.code, "worker_protocol");
    assert!(error.message.starts_with("Unexpected result: "));
    let error = list(&mut Vec::new(), json!([])).unwrap_err();
    assert_eq!(
        error.downcast_ref::<Failure>().unwrap().message,
        "The result is not a JSON object."
    );
    Ok(())
}
