//! Managed VciImportPlan wire model. Declaration order is significant for
//! the default System.Text.Json bytes in both plan identity computations.
use serde::{Deserialize, Serialize, Serializer};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHashes {
    pub screen: String,
    pub text_library: Option<String>,
    pub font_library: Option<String>,
    pub event_module: Option<String>,
    pub trigger_module: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVersion {
    pub path: String,
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenStamp {
    pub name: String,
    pub source_path: String,
    pub files: FileHashes,
    #[serde(default)]
    pub has_known_unexported_content: bool,
    #[serde(default)]
    pub has_nested_groups: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub edited: ScreenStamp,
    pub baseline: Option<ScreenStamp>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub code: String,
    pub message: String,
    pub source_path: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenPlan {
    pub edited: ScreenStamp,
    pub baseline: Option<ScreenStamp>,
    pub target: Option<ScreenStamp>,
    pub replace_requested: bool,
    pub action: Action,
    pub diagnostics: Vec<Diagnostic>,
    pub changed_target_files: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetStamp {
    pub kind: String,
    pub name: String,
    pub source_path: String,
    pub files: Vec<FileVersion>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetPlan {
    pub edited: AssetStamp,
    pub baseline: Option<AssetStamp>,
    pub target: Option<AssetStamp>,
    pub replace_requested: bool,
    pub action: Action,
    pub diagnostics: Vec<Diagnostic>,
    pub changes: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub version: u32,
    pub plan_id: String,
    pub project_identity: String,
    pub target_identity: String,
    pub device_path: String,
    pub screens: Vec<ScreenPlan>,
    pub diagnostics: Vec<Diagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assets: Option<Vec<AssetPlan>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Blocked = 0,
    Create = 1,
    Replace = 2,
}

impl Serialize for Action {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(*self as u8)
    }
}

impl Diagnostic {
    pub fn new(code: &str, message: impl Into<String>, source: Option<&str>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            source_path: source.map(str::to_owned),
        }
    }
}

impl ScreenStamp {
    pub fn package_files(&self) -> Vec<FileVersion> {
        let hashes = &self.files;
        // Only called on stamped packages with a verified screen suffix.
        crate::editor::readiness::package_paths(&self.source_path)
            .into_iter()
            .zip([
                Some(hashes.screen.clone()),
                hashes.text_library.clone(),
                hashes.font_library.clone(),
                hashes.event_module.clone(),
                hashes.trigger_module.clone(),
            ])
            .map(|(path, sha256)| FileVersion { path, sha256 })
            .collect()
    }
}

impl Plan {
    pub fn can_approve(&self) -> bool {
        let assets = self.assets.as_deref().unwrap_or_default();
        self.diagnostics.is_empty()
            && (!self.screens.is_empty() || !assets.is_empty())
            && self
                .screens
                .iter()
                .all(|row| row.diagnostics.is_empty() && row.action != Action::Blocked)
            && assets
                .iter()
                .all(|row| row.diagnostics.is_empty() && row.action != Action::Blocked)
    }

    pub fn all_diagnostics(&self) -> impl Iterator<Item = &Diagnostic> {
        self.diagnostics
            .iter()
            .chain(self.screens.iter().flat_map(|row| &row.diagnostics))
            .chain(
                self.assets
                    .iter()
                    .flatten()
                    .flat_map(|row| &row.diagnostics),
            )
    }
}
