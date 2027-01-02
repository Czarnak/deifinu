//! Produce the ordinary registry capture layout in memory. Publication and
//! owner review remain separate operations, just as for a decoded directory.
use super::*;
use std::collections::BTreeSet;

impl Saved {
    /// Empty selection means all compiled names. Include the exact transitive
    /// dependencies of each successful root; expose every skipped root.
    pub fn capture(&self, tokens: &[String]) -> Result<(Files, Vec<Value>)> {
        let start = Instant::now();
        self.stamp.verify(start, true)?;
        let mut diagnostics = Vec::new();
        let graphics = self
            .images
            .iter()
            .map(|(&id, image)| {
                let extension = if image.dimensions.is_some() {
                    "png"
                } else {
                    "svg"
                };
                (id, (extension, image.bytes.as_slice()))
            })
            .collect();
        // Compiled list references are valid only if they resolve by qualified
        // ID in this Saved snapshot. Definitions carry IDs, not copied lists.
        let images = self
            .images
            .iter()
            .map(|(id, image)| json!({"id":id,"name":image.name}))
            .collect::<Vec<_>>();
        let lists = lists::project(
            &self.files,
            &self.identity,
            &json!({"graphics":images}),
            start,
            &mut Vec::new(),
        )?;
        let source = Source {
            faceplates: faceplate_files(&self.files),
            identity: &self.identity,
            graphics,
            lists: ResourceLists::from(lists.unwrap_or_default()),
            texts: lists::texts(&self.files, start).ok(),
            start,
        };
        let mut graph = Graph::new(source);
        let selection: BTreeSet<_> = if tokens.is_empty() {
            self.identity.faceplates.values().collect()
        } else {
            tokens.iter().collect()
        };
        ensure!(selection.len() <= 1024, "Too many faceplates requested.");
        let mut roots = Vec::new();
        for token in selection {
            check(start)?;
            match graph.load(token, 0) {
                Ok(()) => roots.push(token),
                Err(error) => {
                    let name = token.chars().take(128).collect::<String>();
                    let message = format!("Could not capture '{name}': {error}");
                    diagnostics.push(json!({"code":"rdf-faceplate-invalid","message":message}));
                }
            }
        }
        let mut entries = Vec::new();
        for token in roots {
            graph.take(token, &mut entries)?;
        }
        let mut output = Files::new();
        let mut names = HashMap::new();
        for package in entries {
            let metadata = &package.metadata;
            let family = metadata["type"]
                .as_str()
                .context("Missing compiled type.")?;
            let version = metadata["version"]
                .as_str()
                .context("Missing compiled version.")?;
            ensure!(
                !family.contains('/')
                    && family.len() <= 240
                    && version.len() <= 240
                    && !family.trim().is_empty(),
                "Unsupported faceplate folder name."
            );
            crate::vci::validate_path(family)?;
            ensure!(
                names
                    .insert(family.to_lowercase(), family.to_owned())
                    .is_none_or(|existing| existing == family),
                "Compiled type names differ only by case."
            );
            let dir = format!("{family}/v{version}");
            for (code, message) in package.warnings {
                diagnostics.push(json!({"code":code,"message":format!("{dir}: {message}")}));
            }
            let prefix = metadata["path"]
                .as_str()
                .and_then(|path| path.strip_suffix("definition.json"))
                .context("Missing compiled package path.")?;
            for (path, bytes) in package.files {
                let relative = path
                    .strip_prefix(prefix)
                    .context("Inconsistent compiled package path.")?;
                let key = if relative == "definition.json" {
                    format!("{dir}/{family}.json")
                } else {
                    format!("{dir}/{relative}")
                };
                crate::vci::validate_path(&key)?;
                ensure!(
                    output.insert(key, bytes).is_none(),
                    "Duplicate capture path."
                );
            }
        }
        self.stamp.verify(start, true)?;
        Ok((output, diagnostics))
    }
}
