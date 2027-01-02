//! Render preflight and cleanup through isolated portable CLI processes.
mod support;

use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;

fn reject(cli: &Path, cwd: &Path, image: &str, screen: &str, code: &str, message: &str) {
    let output = Command::new(cli.join("deifinu-cli.exe"))
        .current_dir(cwd)
        .args(["render", "Demo.deifinu", "--out", image, "--screen", screen])
        .output()
        .unwrap();
    let exit = if code == "invalid_arguments" { 2 } else { 1 };
    assert_eq!(output.status.code(), Some(exit), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        report,
        json!({
            "command":"render", "contract":"1.0", "ok":false, "changed":[], "hash":null, "data":null,
            "diagnostics":[{"severity":"error","code":code,"message":message,
                "screen":null,"item":null,"property":null,"value":null,"suggestion":null}]
        })
    );
}

#[test]
fn both_output_paths_are_checked_before_the_adjacent_renderer_and_project() -> anyhow::Result<()> {
    let app = support::portable_cli();
    let cli = app.path();
    let cwd = cli.join("output");
    fs::create_dir(&cwd)?;
    // A renderer found only in the working directory is never a candidate.
    fs::write(cwd.join("Deifinu.exe"), b"not executable")?;
    fs::write(cwd.join("existing.PNG"), b"old image")?;
    fs::write(cwd.join("other.layout.json"), b"old layout")?;
    fs::write(cwd.join(".layout.json"), b"hidden layout")?;
    fs::create_dir(cwd.join("folder.png"))?;
    for image in ["existing.PNG", "other.png", "folder.png", ".png", ".PNG"] {
        reject(
            cli,
            &cwd,
            image,
            "Main",
            "render_output_exists",
            "Choose a new PNG path with an unused .layout.json companion path.",
        );
    }
    reject(
        cli,
        &cwd,
        "absent/out.png",
        "Main",
        "render_output_directory_missing",
        "The output directory must already exist.",
    );
    reject(
        cli,
        &cwd,
        "absent/out.jpg",
        "Main",
        "invalid_arguments",
        "Use render <project.deifinu> --screen <name-or-source-path> --out <new-image.png>.",
    );
    reject(
        cli,
        &cwd,
        "new.PNG",
        "Main",
        "renderer_unavailable",
        "Run the CLI from a Deifinu installation with the desktop renderer.",
    );
    assert_eq!(fs::read(cwd.join("existing.PNG"))?, b"old image");
    assert_eq!(fs::read(cwd.join("other.layout.json"))?, b"old layout");
    assert!(cwd.join("folder.png").is_dir());
    assert_eq!(fs::read(cwd.join(".layout.json"))?, b"hidden layout");
    assert_eq!(fs::read_dir(&cwd)?.count(), 5);
    Ok(())
}

#[cfg(windows)]
#[test]
fn render_selector_and_lock_errors_release_only_their_own_workspace() -> anyhow::Result<()> {
    use deifinu::editor::{Project, create};
    use std::os::windows::fs::OpenOptionsExt;

    let app = support::portable_cli();
    let cli = app.path();
    let workspaces = cli.join("data/workspaces");
    fs::create_dir_all(&workspaces)?;
    let unrelated = workspaces.join("existing.png");
    fs::write(&unrelated, b"preserve")?;
    // These failures must all happen before any attempt to launch the app.
    fs::write(cli.join("Deifinu.exe"), b"not executable")?;
    reject(
        cli,
        cli,
        "data/workspaces/existing.png",
        "Main",
        "render_failed",
        "Choose an output path outside Deifinu's temporary workspace folder.",
    );

    let export = cli.join("export");
    for folder in ["Panel/Screens", "Panel/Screens/Area"] {
        let dir = export.join(folder);
        fs::create_dir_all(&dir)?;
        fs::write(
            dir.join("Main.screen.hmi.yml"),
            "#Version: 2.0\nScreens: { Main: { ObjectType: HmiScreen, Width: 320, Height: 240 } }",
        )?;
    }
    let project = cli.join("Demo.deifinu");
    create(&project, Some(&export))?;
    let before = Project::open(&project)?.revision();
    let lock = fs::File::options()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(project.join(".editor/write.lock"))?;
    reject(
        cli,
        cli,
        "new.png",
        "Missing",
        "render_failed",
        "The project is in use by another Deifinu command. Try again when it finishes.",
    );
    drop(lock);
    reject(
        cli,
        cli,
        "new.png",
        "Missing",
        "screen_not_found",
        "The project has no screen named 'Missing'.",
    );
    reject(
        cli,
        cli,
        "new.png",
        "Main",
        "ambiguous_screen",
        "More than one screen is named 'Main'. Select its source path.",
    );

    assert_eq!(Project::open(&project)?.revision(), before);
    fs::create_dir(project.join("graphics"))?;
    fs::File::create(project.join("graphics/extra"))?.set_len(32 * 1024 * 1024 + 1)?;
    reject(
        cli,
        cli,
        "new.png",
        "Panel/Screens/Main.screen.hmi.yml",
        "render_invalid_bundle",
        "The render bundle exceeds the bundle file or total size limit.",
    );
    assert!(!project.join(".editor/transaction").exists());
    assert_eq!(fs::read(unrelated)?, b"preserve");
    assert_eq!(fs::read_dir(workspaces)?.count(), 1);
    assert!(!cli.join("new.png").exists());
    assert!(!cli.join("new.layout.json").exists());
    Ok(())
}
