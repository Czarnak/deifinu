//! Render a saved project through the installed WPF/WebView2 host.
#[cfg(windows)]
mod process;
#[cfg(windows)]
mod publish;
#[cfg(all(test, windows))]
mod tests;

use super::render_error;
use anyhow::Result;
use serde_json::Value;
use std::path::Path;

#[cfg(windows)]
use {
    crate::startup::workspaces::{Workspace, paths},
    anyhow::Context,
    deifinu::editor::ProjectEdit,
    serde_json::json,
    std::{
        fs::File,
        io::{Read, Write},
        time::Duration,
    },
};

pub(super) fn run(project: &Path, screen: &str, output: &Path, data_root: Option<&Path>) -> Value {
    render(project, screen, output, data_root).unwrap_or_else(|error| {
        let code = match deifinu::editor::error_code(&error) {
            "file_error" | "invalid_json" | "invalid_encoding" => "render_failed",
            code => code,
        };
        render_error(code, &format!("{error:#}"))
    })
}

pub(super) fn layout_path(image: &Path) -> std::path::PathBuf {
    // Path.ChangeExtension also replaces a leading dot when the entire
    // filename is ".png", which Path::with_extension treats as a stem.
    if image
        .file_name()
        .is_some_and(|s| s.eq_ignore_ascii_case(".png"))
    {
        image.with_file_name(".layout.json")
    } else {
        image.with_extension("layout.json")
    }
}

fn render(project: &Path, screen: &str, output: &Path, data_root: Option<&Path>) -> Result<Value> {
    let image = std::path::absolute(output)?;
    let layout = layout_path(&image);
    if image.try_exists()? || layout.try_exists()? {
        return Ok(render_error(
            "render_output_exists",
            "Choose a new PNG path with an unused .layout.json companion path.",
        ));
    }
    if !image.parent().is_some_and(Path::is_dir) {
        return Ok(render_error(
            "render_output_directory_missing",
            "The output directory must already exist.",
        ));
    }

    #[cfg(windows)]
    {
        let app = std::env::current_exe()?.with_file_name("Deifinu.exe");
        if let Some(data) = data_root
            && app.is_file()
        {
            let _output_pins = paths::pin_directory(image.parent().unwrap(), false)?;
            return capture(data, project, screen, &image, &layout, |payload| {
                process::run(&app, payload, Duration::from_secs(110))
            });
        }
    }
    #[cfg(not(windows))]
    let _ = (project, screen, data_root);
    Ok(render_error(
        "renderer_unavailable",
        "Run the CLI from a Deifinu installation with the desktop renderer.",
    ))
}

#[cfg(windows)]
fn capture(
    data: &Path,
    project: &Path,
    screen: &str,
    image: &Path,
    layout: &Path,
    launch: impl FnOnce(&Path) -> std::io::Result<process::Outcome>,
) -> Result<Value> {
    let workspace = Workspace::create(data)?;
    let payload = workspace.payload();
    if let Some(reason) = stage(payload, project, screen)? {
        return Ok(render_error("render_invalid_bundle", reason));
    }
    // The writer lock belongs solely to stage(). WebView2 can take up to
    // 90 seconds to produce its report and never needs the live project.
    match launch(payload)? {
        process::Outcome::TimedOut => {
            return Ok(render_error(
                "render_timeout",
                "The desktop renderer did not finish in time.",
            ));
        }
        process::Outcome::Failed => return Ok(renderer_error(payload)),
        process::Outcome::Success => {}
    }
    publish::publish(payload, image, layout)?;
    Ok(json!({
        "contract":"1.0", "command":"render", "ok":true,
        "changed":[image, layout], "hash":null, "diagnostics":[],
        "data":{"image":image, "layout":layout}
    }))
}

#[cfg(windows)]
fn stage(payload: &Path, project: &Path, screen: &str) -> Result<Option<&'static str>> {
    let edit = ProjectEdit::open(project)?;
    let project = edit.project();
    let selected = project.screen(screen)?;
    let bundle = payload.join("bundle");
    // Project::files is the versioned bundle inventory plus private editor
    // metadata and baselines. Only the original bundle entries go to WPF.
    let entries = project
        .files()
        .iter()
        .filter(|(p, _)| !p.starts_with(".editor/"));
    if let Err(message) = check_limits(
        entries
            .clone()
            .map(|(p, version)| (p.as_str(), version.size)),
    ) {
        return Ok(Some(message));
    }
    for (path, _) in entries {
        let target = bundle.join(path);
        let _pins =
            paths::pin_directory(target.parent().context("Missing bundle directory.")?, true)?;
        let mut file = paths::open_file(&target, File::options().create_new(true).write(true))?;
        file.write_all(&project.read(path)?)?;
    }
    let request = paths::open_file(
        &payload.join("request.json"),
        File::options().create_new(true).write(true),
    )?;
    serde_json::to_writer(request, &json!({"screen":selected.source_path}))?;
    Ok(None)
}

// ScreenRenderStage.ListBundleFiles counts the bundle root and the files
// separately. Check before writing a copy the renderer cannot consume.
#[cfg(windows)]
fn check_limits<'a>(entries: impl Iterator<Item = (&'a str, u64)>) -> Result<(), &'static str> {
    const LIMIT: usize = 8192;
    let mut directories = std::collections::HashSet::new();
    let mut total = 0;
    for (index, (path, size)) in entries.enumerate() {
        if index >= LIMIT {
            return Err("The render bundle contains too many files.");
        }
        if size > 32 * 1024 * 1024 || total + size > 128 * 1024 * 1024 {
            return Err("The render bundle exceeds the bundle file or total size limit.");
        }
        total += size;
        for (slash, _) in path.match_indices('/') {
            directories.insert(&path[..slash]);
            if directories.len() >= LIMIT {
                return Err("The render bundle contains too many directories.");
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn renderer_error(payload: &Path) -> Value {
    const LIMIT: u64 = 16 * 1024;
    fn read(path: &Path) -> Option<Value> {
        let file = paths::open_file(path, File::options().read(true)).ok()?;
        let mut bytes = Vec::new();
        file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > LIMIT {
            return None;
        }
        let doc: Value =
            serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).ok()?;
        let field = |key: &str| {
            doc.as_object()?
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))?
                .1
                .as_str()
                .filter(|s| !s.is_empty())
        };
        Some(render_error(field("code")?, field("message")?))
    }
    read(&payload.join("error.json")).unwrap_or_else(|| {
        render_error(
            "render_failed",
            "The desktop renderer did not produce the image and layout report.",
        )
    })
}
