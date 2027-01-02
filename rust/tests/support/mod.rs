use std::fs;
use tempfile::TempDir;

// Run with isolated settings, logs, workspace cleanup and updater state.
// A hard link avoids copying the debug executable for every subprocess.
pub fn portable_cli() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    let source = env!("CARGO_BIN_EXE_deifinu-cli");
    let file = dir.path().join("deifinu-cli.exe");
    if fs::hard_link(source, &file).is_err() {
        fs::copy(source, file).unwrap();
    }
    fs::write(dir.path().join(".portable"), []).unwrap();
    dir
}
