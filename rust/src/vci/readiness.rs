//! Comparison reads the exact bytes and parse results already captured in
//! the workspace. It must not enumerate or follow paths from a report.
use super::*;
use std::collections::BTreeSet;

impl Workspace {
    /// Preserve original spelling for exact device selection. A tag table or
    /// global script can identify a device with no exported screens yet.
    pub fn readiness_devices(&self) -> Vec<String> {
        self.packages
            .values()
            .filter_map(|p| p.device.clone())
            .chain(self.tags.iter().filter_map(|p| device_path(p, "HMI tags")))
            .chain(
                self.scripts
                    .iter()
                    .filter_map(|(p, _)| device_path(p, "Scripts")),
            )
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    pub(crate) fn readiness_root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn readiness_streams(&self) -> impl Iterator<Item = (&str, &[u8], &Value)> {
        self.sources
            .iter()
            .map(|(path, s)| (path.as_str(), s.bytes.as_slice(), &s.document))
    }

    pub(crate) fn import_file(&self, path: &str) -> Option<(&[u8], &Value)> {
        self.sources
            .get(path)
            .map(|s| (s.bytes.as_slice(), &s.document))
    }

    pub(crate) fn import_packages(
        &self,
    ) -> impl Iterator<Item = (&str, Option<&str>, &[Option<String>; 4])> {
        self.packages.iter().map(|(path, package)| {
            (
                path.as_str(),
                package.device.as_deref(),
                &package.companions,
            )
        })
    }

    pub(crate) fn import_scripts(&self) -> impl Iterator<Item = (&str, Option<&str>)> {
        self.scripts
            .iter()
            .map(|(path, code)| (path.as_str(), code.as_deref()))
    }

    pub(crate) fn readiness_issues(&self) -> impl Iterator<Item = (&str, &str, &str)> {
        self.diagnostics
            .iter()
            .map(|d| (d.path.as_str(), d.code, d.message.as_str()))
    }

    /// The project provides only version-checked bytes. Use the same parse
    /// budget, companion checks and duplicate-path detection as a fresh VCI.
    pub(crate) fn readiness_snapshot<'a>(
        paths: impl Iterator<Item = &'a str>,
        read: impl Fn(&str) -> Result<Vec<u8>>,
    ) -> Result<Self> {
        let mut files = Vec::new();
        for path in paths {
            let lower = path.to_ascii_lowercase();
            if lower.ends_with(SCREEN)
                || COMPANIONS
                    .iter()
                    .any(|(_, suffix, _)| lower.ends_with(suffix))
            {
                validate_path(path)?;
                ensure!(files.len() < MAX_FILES, "Too many retained screen files.");
                files.push(path.to_owned());
            }
        }
        let mut snapshot = Self::default();
        snapshot.index(files, |path, _| read(path))?;
        Ok(snapshot)
    }
}
