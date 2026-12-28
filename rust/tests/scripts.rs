//! Exercise the actual desktop executable without starting a GUI. In
//! particular, the Windows subsystem build must still honor redirected pipes.
#![cfg(feature = "desktop")]

use serde_json::{Value, json};
use std::io::Write;
use std::process::{Command, Stdio};

fn invoke(source: &str) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_deifinu"))
        .arg("--internal-simulator-pipe")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let data = serde_json::to_vec(&json!({
        "context":0,"function":"Click","source":source,"globals":{},
        "screen":"Main","item":"Start","property":false,"faceplate":false,
        "tags":{"Run":false},"types":{"Run":"Bool"},"args":[],"roles":[],
        "faceplate_properties":{},"samples":{},"items":{"Start":{"Width":100}}
    }))
    .unwrap();
    let mut input = child.stdin.take().unwrap();
    input.write_all(&(data.len() as u32).to_le_bytes()).unwrap();
    input.write_all(&data).unwrap();
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let frame = output
        .stdout
        .strip_prefix(b"DEIFINU/1\n")
        .expect("No worker handshake");
    assert_eq!(
        u32::from_le_bytes(frame[..4].try_into().unwrap()) as usize,
        frame.len() - 4
    );
    serde_json::from_slice(&frame[4..]).unwrap()
}

#[test]
fn desktop_child_is_reachable_only_through_the_simulator_protocol() {
    let result = invoke(
        r#"export async function Click(item){
        await Promise.resolve();
        HMIRuntime.Trace([Screen.Name,item.Name,typeof fetch,typeof process,typeof require,typeof eval].join("/"));
        Tags("Run").Write(true);
    }"#,
    );
    assert_eq!(
        result["Ok"]["writes"],
        json!([{"name":"Run","previous":false,"value":true}]),
        "{result}"
    );
    assert_eq!(
        result["Ok"]["trace"][0],
        "Main/Start/undefined/undefined/undefined/undefined"
    );
    let refused = invoke(r#"import "file:///unavailable.mjs"; export function Click() {}"#);
    assert!(refused["Err"].is_string() && refused.get("Ok").is_none());
}
