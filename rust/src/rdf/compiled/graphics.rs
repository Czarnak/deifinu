use super::{Bundle, HashSet, Instant, Result, Saved, Value, graphic_join, graphic_screen, json};
use anyhow::ensure;
use regex::Regex;
use std::sync::LazyLock;

const INDEX: &str = "graphics/index.json";

fn graphic_path(used: &mut HashSet<String>, name: Option<&str>, id: u32, format: &str) -> String {
    static UNSAFE: LazyLock<Regex> = LazyLock::new(|| Regex::new("[^a-zA-Z0-9._-]+").unwrap());
    static RESERVED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)").unwrap()
    });
    let replaced = UNSAFE.replace_all(name.unwrap_or_default(), "-");
    let mut stem = replaced.trim_matches(['.', '-', '_']).to_owned();
    if stem.is_empty() || RESERVED.is_match(&stem) {
        stem = format!("graphic-{id}");
    }
    // Every remaining character is ASCII.
    if stem.len() > 90 {
        stem.truncate(90);
        stem.truncate(stem.trim_end_matches(['.', '-', '_']).len());
    }
    let mut path = format!("graphics/{stem}.{format}");
    let mut suffix = 1;
    while !used.insert(path.to_ascii_lowercase()) {
        path = format!("graphics/{stem}-{id}-{suffix}.{format}");
        suffix += 1;
    }
    path
}

pub(super) struct GraphicsExport {
    pub index: Value,
    pub omit: bool,
    pub inventory_diagnostics: Vec<Value>,
}

impl Saved {
    pub(super) fn graphics(
        &self,
        bundle: &mut Bundle,
        freshness: &str,
        screens: &[(&str, &Value)],
        reader: &mut super::selection::ScreenReader<'_>,
        start: Instant,
    ) -> Result<GraphicsExport> {
        let omit = self
            .report
            .warning_codes
            .contains(&"graphic-library-unavailable");
        let mut joined = if let Some(collection) = self.identity.collection
            && !omit
        {
            graphic_join::join(
                screens,
                &self.identity.screen,
                &self.identity.names,
                &self.report.neutral_ids,
                |id| {
                    let bytes = reader.screen_bytes(id)?;
                    let screen =
                        bytes.and_then(|data| graphic_screen::read(&data, collection, start).ok());
                    super::check(start)?;
                    Ok(screen)
                },
            )?
        } else {
            graphic_join::Joined::default()
        };
        let mut entries = Vec::new();
        let mut used = HashSet::new();
        let mut keys = HashSet::new();
        let mut conflicts = HashSet::new();
        let mut ordered = Vec::new();
        for (&id, image) in &self.images {
            let name = joined.names.get(&id);
            let key = name.cloned().unwrap_or_else(|| format!("graphic-{id}"));
            if !keys.insert(key.clone()) && conflicts.insert(key.clone()) {
                joined.diagnostics.push(json!({
                    "code":"graphic-name-conflict","message":"Compiled graphics share a renderer key.","name":key
                }));
            }
            ordered.push((id, image, name, key));
        }
        // Reserve fallback paths before named graphics, then emit the index in ID order.
        ordered.sort_by_key(|(id, _, name, _)| (name.is_some(), *id));
        for (id, image, name, key) in ordered {
            if conflicts.contains(&key) {
                continue;
            }
            let format = if image.dimensions.is_some() {
                "png"
            } else {
                "svg"
            };
            let file = graphic_path(&mut used, name.map(String::as_str), id, format);
            entries.push((
                id,
                json!({
                    "name":name, "id":id, "file":file, "format":format,
                    "width":image.dimensions.map(|d| d.0), "height":image.dimensions.map(|d| d.1),
                    "bytes":image.bytes.len(), "sha256":crate::hash::sha256_hex(&image.bytes)
                }),
            ));
            ensure!(
                bundle.files.insert(file, image.bytes.clone()).is_none(),
                "Compiled graphic path collision."
            );
        }
        entries.sort_by_key(|(id, _)| *id);
        let graphics: Vec<_> = entries.into_iter().map(|(_, entry)| entry).collect();
        let mut selection = Vec::new();
        if !self.stamp.is_live() {
            selection.push(json!({
                "code":"compiled-identity-user-confirmed",
                "message":"The selected Saved compile shares screen names with the VCI workspace. Its identity was user-confirmed."
            }));
        }
        if freshness == "stale" {
            selection.push(json!({
                "code":"stale-compiled",
                "message":"The Saved compile is older than the VCI screen export."
            }));
        }
        let mut diagnostics = Vec::new();
        for ((&code, message), &id) in self
            .report
            .warning_codes
            .iter()
            .zip(&self.report.warnings)
            .zip(&self.report.warning_ids)
        {
            let mut issue = json!({"code":code, "message":message});
            if let Some(id) = id {
                issue["id"] = json!(id);
                if let Some(name) = joined
                    .names
                    .get(&id)
                    .or_else(|| self.identity.names.get(&id))
                {
                    issue["name"] = json!(name);
                }
            }
            match code {
                "unsaved-compile" => selection.push(issue),
                "graphic-library-unavailable" => diagnostics.push(issue),
                _ => diagnostics.push(issue),
            }
        }
        let mut inventory_diagnostics = selection.clone();
        if omit {
            inventory_diagnostics.extend_from_slice(&diagnostics);
        } else {
            diagnostics.extend(joined.diagnostics);
            diagnostics.extend(selection);
        }
        for issue in &mut inventory_diagnostics {
            issue["path"] = json!(INDEX);
        }
        let index = json!({
            "source":{"kind":"compiled","device":self.report.device,"compiledAt":self.report.compiled_at,"tool":"Native RDF"},
            "graphics":graphics, "diagnostics":diagnostics
        });
        Ok(GraphicsExport {
            index,
            omit,
            inventory_diagnostics,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_compiled_graphics_export_for_collisions_and_invalid_stems() {
        let mut used = HashSet::new();
        let mut file = |name, id| graphic_path(&mut used, name, id, "png");
        assert_eq!(file(None, 7), "graphics/graphic-7.png");
        assert_eq!(
            file(Some("..-graphic Θ 7_"), 3),
            "graphics/graphic-7-3-1.png"
        );
        assert_eq!(file(Some("Pump 1"), 8), "graphics/Pump-1.png");
        assert_eq!(file(Some("Pump-1-9-1"), 4), "graphics/Pump-1-9-1.png");
        assert_eq!(file(Some("pump-1"), 9), "graphics/pump-1-9-2.png");
        assert_eq!(file(Some("cOm0.txt"), 10), "graphics/graphic-10.png");
        assert_eq!(file(Some(".__😀"), 11), "graphics/graphic-11.png");
        let stem = "a".repeat(89);
        assert_eq!(
            file(Some(&format!("{stem}--foo")), 12),
            format!("graphics/{stem}.png")
        );
    }
}
