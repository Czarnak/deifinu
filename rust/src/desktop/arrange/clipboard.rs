//! Internal project clipboard. Freeze the exact retained source at copy time,
//! including its language companions. Never parse system clipboard contents.
use super::*;
use anyhow::ensure;
use deifinu::batch::screen_stem;

pub(super) struct Clipboard {
    project: PathBuf,
    device: String,
    data: Value,
}

fn device(screen: &Value) -> Option<String> {
    let path = text(&screen["sourcePath"])
        .replace('\\', "/")
        .to_lowercase();
    let mut parts = vec![];
    for part in path.split('/') {
        match part {
            "" | "." | ".." => return None,
            "screens" => return Some(parts.join("/")),
            _ => parts.push(part),
        }
    }
    None
}

fn member(files: &Files, path: &str) -> Result<Option<String>> {
    let mut candidates = files.iter().filter(|(p, _)| p.eq_ignore_ascii_case(path));
    let Some((_, bytes)) = candidates.next() else {
        return Ok(None);
    };
    ensure!(
        candidates.next().is_none(),
        "Multiple retained sources match {path}"
    );
    let body = std::str::from_utf8(bytes)?;
    Ok(Some(body.trim_start_matches('\u{feff}').to_owned()))
}

impl Clipboard {
    pub(super) fn operation(&self, layer: &str) -> Value {
        json!({"op":"pasteItems","layer":layer,"clipboard":self.data})
    }

    pub(super) fn usable(&self, project: &Project, screen: &Value) -> bool {
        self.project == project.root() && device(screen).is_some_and(|s| s == self.device)
    }
}

impl Desk {
    pub(crate) fn arrange_copy(&mut self) -> Result<()> {
        let project = self.project.as_ref().context("Open an editable project")?;
        let screen = self
            .doc
            .screens
            .get(self.screen)
            .context("Choose a screen")?;
        let items = selected(screen, &self.arranged_indices());
        let mut targets = vec![];
        for item in items.iter().filter(|item| !item.covered) {
            ensure!(
                item.top_level(),
                "Copy the group or ungroup the item before copying it."
            );
            targets.push(json!({"item":item.node["name"],"layer":item.layer["name"]}));
        }
        ensure!(!targets.is_empty(), "Choose an object to copy.");
        let path = format!("source/{}", text(&screen["sourcePath"]));
        let stem = screen_stem(&path)?;
        let source = member(&self.doc.files, &path)?.context("Missing retained screen source")?;
        let mut data = json!({"screen":screen["name"],"items":targets,"source":source});
        for (key, suffix) in [
            ("textLibrary", "TextLibrary"),
            ("fontLibrary", "FontLibrary"),
        ] {
            if let Some(value) =
                member(&self.doc.files, &format!("{stem}.screen.{suffix}.hmi.yml"))?
            {
                data[key] = Value::String(value);
            }
        }
        self.arrange.clipboard = Some(Clipboard {
            project: project.root().to_path_buf(),
            device: device(screen).context("Cannot identify the screen's device.")?,
            data,
        });
        self.status = format!(
            "Copied {} to project clipboard",
            if targets.len() == 1 {
                "one object".into()
            } else {
                format!("{} objects", targets.len())
            }
        );
        Ok(())
    }

    pub(crate) fn arrange_paste(&mut self, target: Option<&str>) {
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        let Some(clip) = &self.arrange.clipboard else {
            return;
        };
        if !self
            .project
            .as_ref()
            .is_some_and(|p| clip.usable(p, screen))
        {
            self.error = Some("Paste into a screen on the same project device.".into());
            return;
        }
        let items = selected(screen, &self.arranged_indices());
        let layer = target
            .or_else(|| items.first()?.layer["name"].as_str())
            .or_else(|| screen["root"]["children"][0]["name"].as_str());
        let Some(layer) = layer else {
            self.error = Some("Create a layer before pasting.".into());
            return;
        };
        self.draft_operations(vec![clip.operation(layer)]);
    }
}
