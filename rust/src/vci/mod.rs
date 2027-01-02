//! Offline SIMATIC SD input. Keep the original bytes next to the parsed documents.
//! The catalog and exported projections are always derived from that same snapshot.
mod bundle;
mod catalog;
pub mod live;
mod pairing;
mod publish;
mod readiness;
mod resources;
#[cfg(test)]
mod tests;

use crate::{ordinal_path_key, projection};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub use bundle::{Bundle, Registry, Resolution};
pub(crate) use pairing::CompiledInputs;
pub use publish::{BundleDestination, validate_path};
pub(crate) use publish::{move_directory, move_directory_checked};

const MIB: usize = 1024 * 1024;
const MAX_FILES: usize = 8192;
const LANGUAGE: &str = ".vci/workspace.vci.config";
const SCREEN: &str = ".screen.hmi.yml";

// .NET's StringComparer.Ordinal compares UTF-16 code units. UTF-8 byte order
// differs for supplementary characters relative to the upper BMP.
fn ordinal(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
const COMPANIONS: [(&str, &str, Option<&str>); 4] = [
    (
        "TextLibrary",
        ".screen.textlibrary.hmi.yml",
        Some("TextLibraries"),
    ),
    (
        "FontLibrary",
        ".screen.fontlibrary.hmi.yml",
        Some("FontDescLibraries"),
    ),
    (
        "VirtualEventModule",
        ".screen.virtualeventmodule.hmi.js",
        None,
    ),
    (
        "VirtualTriggerModule",
        ".screen.virtualtriggermodule.hmi.js",
        None,
    ),
];

#[derive(Serialize, Clone)]
struct Diagnostic {
    code: &'static str,
    path: String,
    message: String,
}

impl Diagnostic {
    fn new(code: &'static str, path: &str, message: impl Into<String>) -> Self {
        Self {
            code,
            path: path.into(),
            message: message.into(),
        }
    }
}

struct Source {
    bytes: Vec<u8>,
    document: Value,
}

struct Package {
    device: Option<String>,
    scope: String,
    companions: [Option<String>; 4],
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Inventory {
    devices: usize,
    screens: usize,
    text_libraries: usize,
    font_libraries: usize,
    event_modules: usize,
    trigger_modules: usize,
    tag_tables: usize,
    global_scripts: usize,
}

#[derive(Default)]
pub struct Workspace {
    from_folder: bool,
    requested_root: Option<PathBuf>,
    live_project: Option<PathBuf>,
    live_device_type: Option<String>,
    live_compiled: bool,
    live_saved: Option<Box<crate::rdf::Saved>>,
    root: PathBuf,
    sources: BTreeMap<String, Source>,
    // Retain original case for display and export, matching Windows paths on every OS.
    paths: HashMap<String, String>,
    devices: HashSet<String>,
    packages: BTreeMap<String, Package>,
    tags: Vec<String>,
    scripts: Vec<(String, Option<String>)>,
    screens: BTreeMap<String, catalog::Screen>,
    language: Option<String>,
    diagnostics: Vec<Diagnostic>,
    inventory: Inventory,
}

impl Workspace {
    pub fn read(path: &Path) -> Result<Self> {
        let root = path
            .canonicalize()
            .context("Cannot open the VCI workspace.")?;
        let files = source_paths(&root)?;
        let mut ws = Self {
            root: root.clone(),
            from_folder: true,
            requested_root: Some(std::path::absolute(path)?),
            ..Self::default()
        };
        ws.index(files, |path, remaining| {
            read_file(&root.join(path), remaining)
        })?;
        Ok(ws)
    }

    /// Only folder exports can be re-read during a handoff. Never
    /// enumerate the TIA project directory of an in-memory capture.
    pub fn from_folder(&self) -> bool {
        self.from_folder
    }

    /// Consume the exact bytes verified against a worker manifest. The live
    /// project directory remains off limits as a bundle destination.
    pub(crate) fn from_capture(
        root: PathBuf,
        mut files: BTreeMap<String, Vec<u8>>,
    ) -> Result<Self> {
        let mut ws = Self {
            root,
            ..Self::default()
        };
        let mut names: Vec<_> = files
            .keys()
            .filter(|p| is_source(&p.to_ascii_lowercase()))
            .cloned()
            .collect();
        names.sort_unstable_by(|a, b| ordinal(a, b));
        ws.index(names, |path, _| {
            files.remove(path).context("Missing verified source")
        })?;
        Ok(ws)
    }

    #[cfg(test)]
    pub(crate) fn match_live_saved(
        &mut self,
        saved: crate::rdf::Saved,
        station: &str,
        software: &str,
    ) -> Result<Value> {
        ensure!(
            !self.from_folder
                && self.live_saved.is_none()
                && !station.trim().is_empty()
                && !software.trim().is_empty(),
            "Expected a fresh live device capture."
        );
        let pc = format!("{station}/{software}");
        let mut names = HashSet::new();
        for path in self.screens.keys() {
            let device = self.device_for_saved(path)?;
            ensure!(
                device == station || device == pc,
                "The captured HMI device changed."
            );
            names.insert(
                screen_root(&self.sources[path].document)
                    .context("Invalid screen.")?
                    .0,
            );
        }
        saved.corroborate(&self.root, software, &names)?;
        let report = saved.live_report();
        self.live_saved = Some(Box::new(saved));
        Ok(report)
    }

    /// Check the exact file set in the editor, including unsaved edits and
    /// deletions. The project supplies its own version-checked byte reader.
    pub(crate) fn project_inventory<'a>(
        paths: impl Iterator<Item = &'a str>,
        read: impl Fn(&str) -> Result<Vec<u8>>,
    ) -> Result<Self> {
        let mut files = Self::project_paths(paths)?;
        files.sort_unstable_by(|a, b| ordinal(a, b));
        let mut ws = Self::default();
        ws.index(files, |path, _| read(path))?;
        Ok(ws)
    }

    /// Project a single staged screen with its own VCI document. A rejected
    /// header leaves a null document for the projector to diagnose, whereas
    /// companion diagnostics alone do not make a readable screen invalid.
    pub(crate) fn edited_screen(&self, source: &str) -> Result<&Value> {
        let path = self
            .packages
            .keys()
            .next()
            .filter(|path| {
                self.packages.len() == 1
                    && crate::ordinal_path_key(path) == crate::ordinal_path_key(source)
            })
            .context("The edited source does not contain a readable VCI screen.")?;
        Ok(&self.sources[path].document)
    }

    /// Check recognized script metadata before tag tables, irrespective of
    /// the directory names a retained project uses for those resources.
    pub(crate) fn resource_checks(&self) -> impl Iterator<Item = (&str, &'static str)> {
        self.scripts
            .iter()
            .map(|(path, _)| (path.as_str(), "script"))
            .chain(self.tags.iter().map(|path| (path.as_str(), "tags")))
    }

    fn project_paths<'a>(paths: impl Iterator<Item = &'a str>) -> Result<Vec<String>> {
        let mut files = Vec::new();
        for path in paths.filter(|path| is_source(&path.to_ascii_lowercase())) {
            validate_path(path)?;
            files.push(path.to_owned());
            ensure!(
                files.len() <= MAX_FILES,
                "SIMATIC SD workspace exceeds the 8192 file limit."
            );
        }
        Ok(files)
    }

    /// Editor inventory exposes YAML scalar spellings, including TRUE and null.
    /// Keep the workspace reader's header, encoding, size and syntax checks.
    pub(crate) fn project_resources<'a>(
        paths: impl Iterator<Item = &'a str>,
        read: impl Fn(&str) -> Result<Vec<u8>>,
        mut visit: impl FnMut(&str, &[u8], Value) -> Result<()>,
    ) -> Result<()> {
        let mut files = Self::project_paths(paths)?;
        files.sort_unstable_by(|a, b| ordinal(a, b));
        let mut ws = Self::default();
        ws.read_sources(files, |path, _| read(path), catalog::scalar_document)?;
        let mut sources: Vec<_> = ws.sources.into_iter().collect();
        sources.sort_unstable_by(|(a, _), (b, _)| ordinal(a, b));
        for (path, source) in sources {
            let key = path.to_ascii_lowercase();
            if !key.ends_with(SCREEN)
                && !COMPANIONS
                    .iter()
                    .any(|(_, suffix, _)| key.ends_with(suffix))
            {
                visit(&path, &source.bytes, source.document)?;
            }
        }
        Ok(())
    }

    fn index(
        &mut self,
        files: Vec<String>,
        read: impl FnMut(&str, usize) -> Result<Vec<u8>>,
    ) -> Result<()> {
        self.read_sources(files, read, projection::parse)?;
        self.index_packages();
        self.screens = catalog::resolve(self)?;
        Ok(())
    }

    fn read_sources(
        &mut self,
        files: Vec<String>,
        mut read: impl FnMut(&str, usize) -> Result<Vec<u8>>,
        parse: fn(&str, &mut usize) -> Result<Value>,
    ) -> Result<()> {
        let mut remaining = 64 * MIB;
        let mut events = 2_000_000;
        for path in files {
            let path_key = ordinal_path_key(&path);
            if self.paths.contains_key(&path_key) {
                self.diagnostics.push(Diagnostic::new(
                    "duplicate-path",
                    &path,
                    "A SIMATIC SD path differs from another path only by case.",
                ));
                continue;
            }
            let bytes = read(&path, remaining)?;
            ensure!(
                bytes.len() <= (32 * MIB).min(remaining),
                "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
            );
            remaining -= bytes.len();
            let key = path.to_ascii_lowercase();
            if key == LANGUAGE {
                self.language = workspace_language(&bytes);
                if self.language.is_none() {
                    self.diagnostics.push(Diagnostic::new(
                        "invalid-workspace-config",
                        &path,
                        "Expected a WorkspaceLanguage value.",
                    ));
                }
            }
            let document = parse_source(
                &path,
                &key,
                &bytes,
                &mut events,
                &mut self.diagnostics,
                parse,
            )?;
            self.paths.insert(path_key, path.clone());
            self.sources.insert(path, Source { bytes, document });
        }
        Ok(())
    }

    pub fn inventory(&self) -> Value {
        json!({"language": self.language, "inventory": self.inventory, "diagnostics": self.diagnostics})
    }

    pub fn catalog(&self) -> Value {
        let screens: Vec<_> = self
            .ordered_screen_paths()
            .iter()
            .map(|path| &self.screens[path])
            .collect();
        json!({"screens": screens, "diagnostics": self.diagnostics,
                "liveTarget": null})
    }

    fn indexed_path(&self, path: &str) -> Option<&String> {
        self.paths.get(&ordinal_path_key(path))
    }

    fn index_packages(&mut self) {
        let mut inventory = Inventory::default();
        let mut sources: Vec<_> = self.sources.iter().collect();
        sources.sort_unstable_by(|(a, _), (b, _)| ordinal(a, b));
        for (path, source) in sources {
            // Fold only ASCII for suffix tests. Full Unicode lowercasing can
            // change an otherwise distinct stem before the ordinal lookup.
            let key = path.to_ascii_lowercase();
            let section = if let Some(stem) = key.strip_suffix(SCREEN) {
                let companions = COMPANIONS
                    .map(|(_, suffix, _)| self.indexed_path(&format!("{stem}{suffix}")).cloned());
                inventory.text_libraries += usize::from(companions[0].is_some());
                inventory.font_libraries += usize::from(companions[1].is_some());
                inventory.event_modules += usize::from(companions[2].is_some());
                inventory.trigger_modules += usize::from(companions[3].is_some());
                if let Some((_, root)) = screen_root(&source.document) {
                    check_companions(
                        path,
                        root,
                        &companions,
                        &self.sources,
                        &mut self.diagnostics,
                    );
                } else if !source.document.is_null() {
                    self.diagnostics.push(Diagnostic::new(
                        "invalid-document",
                        path,
                        "Expected a single screen under Screens.",
                    ));
                }
                let device = device_path(path, "Screens");
                let scope = match &device {
                    Some(name) if key.split('/').filter(|part| *part == "screens").count() == 1 => {
                        format!("device:{}", ordinal_path_key(name))
                    }
                    _ => format!("folder:{}", ordinal_path_key(parent(path))),
                };
                self.packages.insert(
                    path.clone(),
                    Package {
                        device,
                        scope,
                        companions,
                    },
                );
                "Screens"
            } else if let Some(stem) = COMPANIONS
                .iter()
                .find_map(|(_, suffix, _)| key.strip_suffix(suffix))
            {
                if self.indexed_path(&format!("{stem}{SCREEN}")).is_none() {
                    self.diagnostics.push(Diagnostic::new(
                        "orphan-companion",
                        path,
                        "Screen package is missing its main YAML.",
                    ));
                }
                continue;
            } else if let Some(tables) = source.document["TagTables"].as_object() {
                inventory.tag_tables += tables.len();
                self.tags.push(path.clone());
                "HMI tags"
            } else if source.document["ScriptModules"].is_object() {
                let companion = key
                    .strip_suffix(".hmi.yml")
                    .and_then(|stem| self.indexed_path(&format!("{stem}.hmi.js")))
                    .cloned();
                if companion.is_none() {
                    self.diagnostics.push(Diagnostic::new(
                        "missing-companion",
                        path,
                        "Missing the global script JavaScript file.",
                    ));
                }
                self.scripts.push((path.clone(), companion));
                "Scripts"
            } else {
                if let Some(stem) = key.strip_suffix(".hmi.js")
                    && self.indexed_path(&format!("{stem}.hmi.yml")).is_none()
                {
                    self.diagnostics.push(Diagnostic::new(
                        "orphan-companion",
                        path,
                        "Global script package is missing its metadata YAML.",
                    ));
                }
                continue;
            };
            if let Some(device) = device_path(path, section) {
                self.devices.insert(ordinal_path_key(&device));
            }
        }
        if !self
            .sources
            .keys()
            .any(|path| simatic_sd(&path.to_ascii_lowercase()))
        {
            self.diagnostics.push(Diagnostic::new(
                "no-simatic-sd-files",
                ".",
                "No SIMATIC SD files were found in the folder.",
            ));
        }
        inventory.devices = self.devices.len();
        inventory.screens = self.packages.len();
        inventory.global_scripts = self.scripts.len();
        self.inventory = inventory;
    }
}

fn simatic_sd(key: &str) -> bool {
    key.ends_with(".hmi.yml") || key.ends_with(".hmi.js")
}

fn is_source(key: &str) -> bool {
    simatic_sd(key)
        || key.ends_with(".libinfo")
        || key.ends_with(".libint")
        || key == LANGUAGE
        || key == ".vci/workspace.vci.exportformats.config"
}

pub(crate) fn source_paths(root: &Path) -> Result<Vec<String>> {
    let mut files = vec![];
    let mut folders = vec![root.to_owned()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if entry.metadata()?.file_attributes() & 0x400 != 0 {
                    continue; // Also skip directory junctions.
                }
            }
            if kind.is_dir() {
                folders.push(entry.path());
            } else if kind.is_file() {
                let full = entry.path();
                let path = full
                    .strip_prefix(root)?
                    .to_str()
                    .context("Expected UTF-8 filenames.")?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                let key = path.to_ascii_lowercase();
                if is_source(&key) {
                    validate_path(&path)?;
                    files.push(path);
                    ensure!(
                        files.len() <= MAX_FILES,
                        "SIMATIC SD workspace exceeds the 8192 file limit."
                    );
                }
            }
        }
    }
    files.sort_unstable_by(|a, b| ordinal(a, b));
    Ok(files)
}

fn read_file(path: &Path, remaining: usize) -> Result<Vec<u8>> {
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(path)?;
    let metadata = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        ensure!(
            metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "The SIMATIC SD source was replaced by a link."
        );
    }
    ensure!(
        metadata.is_file(),
        "Expected a regular SIMATIC SD source file."
    );
    let len = metadata.len();
    ensure!(
        len <= (32 * MIB).min(remaining) as u64,
        "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
    );
    let mut data = vec![0; len as usize];
    file.read_exact(&mut data)?;
    ensure!(
        file.read(&mut [0])? == 0,
        "A SIMATIC SD source file grew during ingestion."
    );
    Ok(data)
}

/// Read text with the managed reader's Unicode byte-order marks. The caller
/// keeps the original bytes for source retention or settings migration.
pub fn decode_text(bytes: &[u8]) -> Option<Cow<'_, str>> {
    match bytes {
        [0xff, 0xfe, 0, 0, rest @ ..] | [0, 0, 0xfe, 0xff, rest @ ..] => {
            let read = if bytes[0] == 0xff {
                u32::from_le_bytes
            } else {
                u32::from_be_bytes
            };
            rest.chunks(4)
                .map(|part| char::from_u32(read(part.try_into().ok()?)))
                .collect::<Option<String>>()
                .map(Cow::Owned)
        }
        [0xff, 0xfe, rest @ ..] | [0xfe, 0xff, rest @ ..] => {
            let read = if bytes[0] == 0xff {
                u16::from_le_bytes
            } else {
                u16::from_be_bytes
            };
            let units: Option<Vec<_>> = rest
                .chunks(2)
                .map(|part| part.try_into().ok().map(read))
                .collect();
            String::from_utf16(&units?).ok().map(Cow::Owned)
        }
        _ => std::str::from_utf8(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .ok()
            .map(Cow::Borrowed),
    }
}

fn workspace_language(bytes: &[u8]) -> Option<String> {
    let text = decode_text(bytes)?;
    if text.encode_utf16().count() > 4096 {
        return None;
    }
    let document = roxmltree::Document::parse(&text).ok()?;
    let root = document.root_element();
    let value: String = root
        .descendants()
        .filter(|n| n.is_text())
        .filter_map(|n| n.text())
        .collect();
    let code = value.trim();
    (root.tag_name().name() == "WorkspaceLanguage" && !code.is_empty()).then(|| code.to_owned())
}

fn parse_source(
    path: &str,
    key: &str,
    bytes: &[u8],
    events: &mut usize,
    diagnostics: &mut Vec<Diagnostic>,
    parse: fn(&str, &mut usize) -> Result<Value>,
) -> Result<Value> {
    let metadata = key.ends_with(".libinfo") || key.ends_with(".libint");
    if !metadata && !key.ends_with(".hmi.yml") {
        return Ok(Value::Null);
    }
    let Some(text) = decode_text(bytes) else {
        diagnostics.push(Diagnostic::new(
            "invalid-yaml",
            path,
            "Could not decode the SIMATIC SD text.",
        ));
        return Ok(Value::Null);
    };
    let version = text
        .split(['\r', '\n'])
        .map(str::trim)
        .take_while(|line| line.is_empty() || line.starts_with('#'))
        .filter_map(|line| line.strip_prefix("#Version:"))
        .last()
        .map(str::trim);
    if !metadata && version != Some("2.0") {
        diagnostics.push(Diagnostic::new(
            "unsupported-format-version",
            path,
            "Expected the SIMATIC SD header #Version: 2.0.",
        ));
        return Ok(Value::Null);
    }
    match parse(&text, events) {
        Ok(value) => Ok(value),
        Err(error) if *events == 0 => Err(error),
        Err(error) => {
            let message = error.to_string();
            let code = if message == "Expected one YAML mapping document." {
                "invalid-document"
            } else {
                "invalid-yaml"
            };
            diagnostics.push(Diagnostic::new(code, path, message));
            Ok(Value::Null)
        }
    }
}

fn screen_root(document: &Value) -> Option<(&str, &Value)> {
    let entries = document["Screens"].as_object()?;
    let (name, root) = entries.iter().next()?;
    (entries.len() == 1 && !name.is_empty() && root.is_object()).then_some((name, root))
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(p, _)| p)
}

fn device_path(path: &str, section: &str) -> Option<String> {
    let mut parts = vec![];
    for part in parent(path).split('/') {
        if part.eq_ignore_ascii_case(section) {
            return Some(if parts.is_empty() {
                ".".into()
            } else {
                parts.join("/")
            });
        }
        parts.push(part);
    }
    None
}

// Arrays have no property names but may contain companion references.
fn visit<'a>(node: &'a Value, f: &mut impl FnMut(&'a str, &'a Value)) {
    match node {
        Value::Array(values) => {
            for value in values {
                f("", value);
                visit(value, f);
            }
        }
        Value::Object(entries) => {
            for (key, value) in entries {
                f(key, value);
                visit(value, f);
            }
        }
        _ => {}
    }
}

fn check_companions(
    path: &str,
    root: &Value,
    companions: &[Option<String>; 4],
    sources: &BTreeMap<String, Source>,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let mut values = HashSet::new();
    visit(root, &mut |_, value| {
        if let Some(s) = value.as_str() {
            values.insert(s);
        }
    });
    for ((name, _, section), companion) in COMPANIONS.iter().zip(companions) {
        let prefix = format!("{name}.");
        let references = values.iter().filter_map(|s| s.strip_prefix(&prefix));
        if let Some(file) = companion {
            let document = &sources[file].document;
            if let Some(section) = section
                && !document.is_null()
            {
                let entries = &document[section][name]["Entries"];
                let missing = references.filter(|id| entries.get(*id).is_none()).count();
                if missing > 0 {
                    diagnostics.push(Diagnostic::new(
                        "missing-companion-entry",
                        path,
                        format!("{missing} referenced entries are missing from {name}."),
                    ));
                }
            }
        } else if references.count() > 0 || root["ScriptModules"].get(*name).is_some() {
            diagnostics.push(Diagnostic::new(
                "missing-companion",
                path,
                format!("Missing the {name} companion."),
            ));
        }
    }
}
