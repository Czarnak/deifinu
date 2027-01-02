//! Produce the ordinary registry capture layout in memory. Publication and
//! owner review remain separate operations, just as for a decoded directory.
use super::*;
use crate::bundle::Document;
use std::collections::BTreeSet;

pub(crate) struct Captured {
    pub files: Files,
    pub diagnostics: Vec<Value>,
    pub evidence: Vec<Value>,
}

impl Saved {
    /// Empty selection means all compiled names. Include the exact transitive
    /// dependencies of each successful root; expose every skipped root.
    pub fn capture(&self, tokens: &[String]) -> Result<(Files, Vec<Value>)> {
        let captured = self.capture_with_evidence(tokens)?;
        Ok((captured.files, captured.diagnostics))
    }

    pub(crate) fn capture_with_evidence(&self, tokens: &[String]) -> Result<Captured> {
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
        let evidence = self.dependency_evidence(&entries, graph.source.lists)?;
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
        Ok(Captured {
            files: output,
            diagnostics,
            evidence,
        })
    }

    // Keep references and child links from this exact decode. The ordinary
    // registry capture layout has no place for that information.
    fn dependency_evidence(
        &self,
        packages: &[Package],
        lists: ResourceLists,
    ) -> Result<Vec<Value>> {
        if packages.is_empty() {
            return Ok(Vec::new());
        }
        let index = "graphics/index.json";
        let mut doc = Document {
            lists,
            manifest: json!({"contents":{"graphics":index,
                "faceplates":packages.iter().map(|p| &p.metadata).collect::<Vec<_>>()}}),
            ..Document::default()
        };
        let mut graphics = Vec::new();
        for (id, image) in &self.images {
            let format = if image.dimensions.is_some() {
                "png"
            } else {
                "svg"
            };
            let name = image
                .name
                .clone()
                .unwrap_or_else(|| format!("graphic-{id}"));
            let path = format!("graphics/{id}.{format}");
            ensure!(
                doc.graphics.insert(name, path.clone()).is_none(),
                "Ambiguous graphic key."
            );
            graphics.push(json!({"id":id, "name":image.name, "file":path,
                "format":format, "sha256":crate::hash::sha256_hex(&image.bytes)}));
        }
        doc.files
            .insert(index.into(), json_bytes(&json!({"graphics":graphics}))?);
        for package in packages {
            let path = package.metadata["path"]
                .as_str()
                .context("Missing definition path.")?;
            let bytes = package
                .files
                .get(path)
                .context("Missing definition bytes.")?;
            doc.definitions
                .insert(path.into(), serde_json::from_slice(bytes)?);
        }
        crate::rdf::dependencies::capture_evidence(&doc, self.identity.system, &self.stamp.id)
    }
}
