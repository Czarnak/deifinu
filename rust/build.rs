use std::{env, path::PathBuf, process::Command};

fn main() {
    // The audited editor is shared with the web client. Ship the pure functions
    // inside the executable, without a Node installation or a sidecar process.
    for path in ["src", "scripts", "package.json", "package-lock.json"] {
        println!("cargo:rerun-if-changed=../web/{path}");
    }
    let script = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("editor-cli.js");
    let status = Command::new("node")
        .current_dir("../web")
        .arg("scripts/build-cli-editor.mjs")
        .arg(script)
        .status()
        .expect("Install Node.js 24 to build the shared editor");
    assert!(status.success(), "Run npm --prefix web ci before building");
}
