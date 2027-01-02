//! Produce the ordinary registry capture layout in memory. Publication and
//! owner review remain separate operations, just as for a decoded directory.
use super::*;
use crate::bundle::Document;
use crate::rdf::selection::{FaceplateInput, FaceplateReader};
use std::borrow::Cow;
use std::collections::{BTreeSet, VecDeque};

#[derive(Default)]
pub(crate) struct Captured {
    pub files: Files,
    pub definitions: Vec<String>,
    pub diagnostics: Vec<Value>,
    pub evidence: Vec<Value>,
}

fn diagnostic(path: &str, token: Option<&str>, code: &str, message: &str, warning: bool) -> Value {
    json!({
        "path":path, "message":message, "code":code,
        "containedType":token, "severity":u8::from(warning)
    })
}

fn valid_identity(token: &str) -> bool {
    let Some((kind, version)) = token.rsplit_once("_V_") else {
        return false;
    };
    !kind.trim().is_empty()
        && (2..=4).contains(&version.split('_').count())
        && version
            .split('_')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

impl Graph<'_> {
    // Load each ID once, in discovery order. An explicit type comes before
    // its referenced children, even if a child turns out to be missing.
    fn stage(
        &mut self,
        roots: Vec<u32>,
        mut reader: Option<FaceplateReader<'_>>,
        diagnostics: &mut Vec<Value>,
    ) -> Result<Vec<Package>> {
        let identities = &self.source.identity.faceplates;
        let mut discovered: HashSet<_> = roots.iter().copied().collect();
        let mut queue = VecDeque::from(roots);
        let mut ordered = Vec::new();
        while let Some(id) = queue.pop_front() {
            check(self.source.start)?;
            let token = &identities[&id];
            let file = format!("faceplate_{id}.rdf");
            let issue =
                |code: &str, message: &str| diagnostic(&file, Some(token), code, message, false);
            if self.ids.get(token.as_str()) != Some(&id) || !valid_identity(token) {
                diagnostics.push(issue(
                    "rdf-faceplate-identity",
                    "The faceplate lacks a unique exact compiled identity.",
                ));
                continue;
            }
            let key = format!("faceplates/{file}");
            let input = match &mut reader {
                Some(reader) => match reader.read(&key)? {
                    FaceplateInput::Bytes(bytes) => Some(Cow::Owned(bytes)),
                    FaceplateInput::Missing => None,
                    FaceplateInput::OverLimit(message) => {
                        diagnostics.push(issue("rdf-faceplate-invalid", message));
                        continue;
                    }
                },
                None => self.source.faceplates.get(&key).copied().map(Cow::Borrowed),
            };
            let Some(input) = input else {
                diagnostics.push(issue(
                    "rdf-faceplate-missing",
                    "The faceplate identified by the Saved catalog is missing.",
                ));
                continue;
            };
            if let Err(error) = self.load(token, &input) {
                diagnostics.push(issue("rdf-faceplate-invalid", &error.to_string()));
                continue;
            }
            let package = &self.packages[token];
            for child in array(&package.metadata["children"]) {
                let name = child["containedType"]
                    .as_str()
                    .context("Invalid child link.")?;
                if let Some(&child_id) = self.ids.get(name)
                    && discovered.insert(child_id)
                {
                    queue.push_back(child_id);
                }
            }
            for (code, message) in &package.warnings {
                diagnostics.push(diagnostic(&file, Some(token), code, message, true));
            }
            ordered.push(token);
        }
        let mut verified = HashMap::new();
        for &token in &ordered {
            if let Err(error) = self.validate_links(token, &mut Vec::new(), &mut verified) {
                diagnostics.push(diagnostic(
                    token,
                    Some(token),
                    "required-faceplate-link",
                    &error.to_string(),
                    false,
                ));
            }
        }
        ordered
            .into_iter()
            .map(|token| {
                let mut package = self
                    .packages
                    .remove(token)
                    .context("Missing compiled faceplate package.")?;
                package.linked = verified.contains_key(token);
                Ok(package)
            })
            .collect()
    }
}

impl Saved {
    /// Empty selection means all compiled names. Include the exact transitive
    /// dependencies of each successful root; expose every skipped root.
    pub fn capture(&self, tokens: &[String]) -> Result<(Files, Vec<Value>)> {
        let captured = self.capture_with_evidence(tokens)?;
        Ok((captured.files, captured.diagnostics))
    }

    pub(crate) fn capture_with_evidence(&self, tokens: &[String]) -> Result<Captured> {
        let start = self.review_start.unwrap_or_else(Instant::now);
        self.stamp.verify(start, true)?;
        let mut capture = Captured::default();
        let identities = &self.identity.faceplates;
        if identities.is_empty() {
            capture.diagnostics.push(diagnostic(
                ".",
                None,
                "rdf-no-faceplates",
                "The Saved identification catalog contains no faceplates.",
                false,
            ));
            return Ok(capture);
        }
        let selected: BTreeSet<_> = tokens.iter().collect();
        ensure!(selected.len() <= 1024, "Too many faceplates requested.");
        let mut roots: Vec<_> = identities
            .iter()
            .filter_map(|(&id, token)| {
                (selected.is_empty() || selected.contains(token)).then_some(id)
            })
            .collect();
        roots.sort_unstable();
        ensure!(roots.len() <= 1024, "Too many faceplates requested.");
        let present: BTreeSet<_> = roots.iter().map(|id| &identities[id]).collect();
        for token in selected.difference(&present) {
            capture.diagnostics.push(diagnostic(
                ".", Some(token), "rdf-type-absent",
                "The requested exact faceplate type and version are absent from this Saved compile.", false,
            ));
        }
        if roots.is_empty() {
            return Ok(capture);
        }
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
        let reader = self.review_start.map(|start| self.stamp.faceplates(start));
        let entries = graph.stage(roots, reader, &mut capture.diagnostics)?;
        let proof = self.dependency_evidence(&entries, graph.source.lists)?;
        capture.evidence = proof.records;
        for (token, code, message) in proof.gaps {
            capture
                .diagnostics
                .push(diagnostic(&token, Some(&token), &code, &message, false));
        }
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
            capture.definitions.push(format!("{dir}/{family}.json"));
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
                    capture.files.insert(key, bytes).is_none(),
                    "Duplicate capture path."
                );
            }
        }
        self.stamp.verify(start, true)?;
        Ok(capture)
    }

    // Keep references and child links from this exact decode. The ordinary
    // registry capture layout has no place for that information.
    fn dependency_evidence(
        &self,
        packages: &[Package],
        lists: ResourceLists,
    ) -> Result<crate::rdf::dependencies::CaptureEvidence> {
        let packages: Vec<_> = packages.iter().filter(|package| package.linked).collect();
        if packages.is_empty() {
            return Ok(Default::default());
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
