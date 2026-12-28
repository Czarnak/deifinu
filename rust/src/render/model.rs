//! Same diagnostic scene for desktop inspection and opt-in CLI comparisons.
//! Serialize the already evaluated state so the report matches the PNG.
use super::{Address, Scene, text};
use anyhow::Result;
use serde::Serialize;
use serde_json::Value;

impl Scene {
    pub fn model(&self, root: &Value, language: &str) -> Result<Vec<u8>> {
        let items: Vec<_> = self
            .items
            .iter()
            .map(|hit| ModelItem {
                address: &hit.address,
                parent: hit.parent.as_ref(),
                name: &hit.name,
                kind: &hit.kind,
                bounds: hit.bounds,
                visible: hit.visible,
                operable: hit.operable && hit.interaction_target(),
                properties: &hit.properties,
            })
            .collect();
        let data = Model {
            schema: "deifinu.native-scene.1",
            name: text(&root["name"]),
            source_path: text(&root["sourcePath"]),
            language,
            items,
            problems: &self.problems,
        };
        let mut bytes = Vec::new();
        serde_json::to_writer_pretty(Limited(&mut bytes), &data)?;
        Ok(bytes)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Model<'a> {
    schema: &'static str,
    name: &'a str,
    source_path: &'a str,
    language: &'a str,
    items: Vec<ModelItem<'a>>,
    problems: &'a [String],
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelItem<'a> {
    address: &'a Address,
    parent: Option<&'a Address>,
    name: &'a str,
    kind: &'a str,
    bounds: [f64; 4],
    visible: bool,
    operable: bool,
    properties: &'a Value,
}

struct Limited<'a>(&'a mut Vec<u8>);
impl std::io::Write for Limited<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if data.len() > 32 * 1024 * 1024 - self.0.len() {
            return Err(std::io::Error::other("Render model exceeds 32 MiB."));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
