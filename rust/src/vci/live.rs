//! Build a live workspace exclusively from verified worker responses.

use super::*;

#[cfg(test)]
mod tests;

#[derive(Default)]
pub struct Capture {
    files: BTreeMap<String, Vec<u8>>,
    paths: HashSet<String>,
    bytes: usize,
    device: Option<String>,
    scopes: HashMap<String, Scope>,
}

#[derive(Default)]
struct Scope {
    names: HashSet<String>,
    references: HashSet<String>,
}

impl Capture {
    /// Confirm only a unique worker claim matching the exact requested name and YAML root.
    /// No file or dependency is merged until the entire batch has passed validation.
    pub fn accept(
        &mut self,
        files: BTreeMap<String, Vec<u8>>,
        device: &str,
        expected: &[String],
        reported: &[(String, String)],
    ) -> Result<Vec<String>> {
        let device = device.replace('\\', "/");
        validate_path(&device)?;
        ensure!(
            self.device
                .as_ref()
                .is_none_or(|previous| previous == &device),
            "The export device changed between batches."
        );
        let prefix = ordinal_path_key(&format!("{device}/"));
        let screens = format!("{prefix}SCREENS/");
        let mut files = device_files(files, &prefix)?;

        // Index only this response, so a claim cannot borrow an earlier package
        // or companion. Keep non-SIMATIC files for the retained workspace.
        let mut batch = Workspace::default();
        let paths = Workspace::project_paths(files.keys().map(String::as_str))?;
        batch.read_sources(
            paths,
            |path, _| files.remove(path).context("Missing verified source"),
            catalog::scalar_document,
        )?;
        batch.index_packages();

        let mut claims = HashMap::new();
        for (name, path) in reported {
            claims
                .entry(name.as_str())
                .and_modify(|claim| *claim = None)
                .or_insert(Some(path.as_str()));
        }

        let mut confirmed = Vec::new();
        let mut selected = HashSet::new();
        let mut scopes = HashMap::<String, Scope>::new();
        for name in expected {
            let Some(claim) = claims.remove(name.as_str()).flatten() else {
                continue;
            };
            let Some(path) = batch.indexed_path(&claim.replace('\\', "/")) else {
                continue;
            };
            let Some(package) = batch.packages.get(path) else {
                continue;
            };
            if !ordinal_path_key(path).starts_with(&screens)
                || screen_root(&batch.sources[path].document).map(|(root, _)| root)
                    != Some(name.as_str())
            {
                continue;
            }

            confirmed.push(name.clone());
            selected.insert(path.clone());
            selected.extend(package.companions.iter().flatten().cloned());
            let scope = scopes.entry(package.scope.clone()).or_default();
            scope.names.insert(ordinal_path_key(name));
            scope.references.extend(
                catalog::references(&batch, path, name)?
                    .into_iter()
                    .filter_map(|(target, _)| target),
            );
        }

        files.extend(
            batch
                .sources
                .into_iter()
                .map(|(path, source)| (path, source.bytes)),
        );
        files.retain(|path, _| {
            if ordinal_path_key(path).starts_with(&screens) {
                return selected.contains(path);
            }
            // A misplaced screen outside Screens/ would otherwise enter the final
            // catalog as an unconfirmed screen when the retained files are indexed.
            let key = path.to_ascii_lowercase();
            !key.ends_with(SCREEN)
                && !COMPANIONS
                    .iter()
                    .any(|(_, suffix, _)| key.ends_with(suffix))
        });
        ensure!(
            self.files.len() + files.len() <= MAX_FILES,
            "SIMATIC SD workspace exceeds the 8192 file limit."
        );
        let mut bytes = self.bytes;
        let mut paths = Vec::with_capacity(files.len());
        for (path, contents) in &files {
            let key = ordinal_path_key(path);
            ensure!(
                !self.paths.contains(&key),
                "The worker's file '{path}' is outside the export device or listed twice."
            );
            ensure!(
                contents.len() <= (32 * MIB).min(64 * MIB - bytes),
                "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
            );
            bytes += contents.len();
            paths.push(key);
        }

        self.files.extend(files);
        self.paths.extend(paths);
        self.bytes = bytes;
        self.device = Some(device);
        for (key, pending) in scopes {
            let scope = self.scopes.entry(key).or_default();
            scope.names.extend(pending.names);
            scope.references.extend(pending.references);
        }
        Ok(confirmed)
    }

    /// Keep reference spellings distinct, even when they resolve to a single
    /// case-insensitive name in a subsequent worker batch.
    pub fn missing(&self) -> Vec<String> {
        let mut missing = HashSet::new();
        for scope in self.scopes.values() {
            for target in &scope.references {
                if !scope.names.contains(&ordinal_path_key(target)) {
                    missing.insert(target);
                }
            }
        }
        let mut names: Vec<_> = missing.into_iter().cloned().collect();
        names.sort_unstable_by(|a, b| ordinal(a, b));
        names
    }

    pub fn files(&self) -> &BTreeMap<String, Vec<u8>> {
        &self.files
    }

    pub fn finish(
        self,
        workspace: &Path,
        project: &Path,
        device_type: Option<&str>,
        compiled: bool,
    ) -> Result<Workspace> {
        let project_file = publish::resolve_destination(&std::path::absolute(project)?)?;
        let project_folder = project_file
            .parent()
            .context("The live project must have a project folder.")?;
        let mut ws = Workspace::from_capture(workspace.canonicalize()?, self.files)?;
        ws.requested_root = Some(std::path::absolute(workspace)?);
        ws.live_project = Some(project_folder.to_owned());
        ws.live_device_type = device_type.map(str::to_owned);
        ws.live_compiled = compiled;
        Ok(ws)
    }
}

fn device_files(
    files: BTreeMap<String, Vec<u8>>,
    prefix: &str,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut paths = HashSet::new();
    let mut normalized = BTreeMap::new();
    for (original, contents) in files {
        let path = original.replace('\\', "/");
        let key = ordinal_path_key(&path);
        ensure!(
            key.starts_with(prefix) && validate_path(&path).is_ok() && paths.insert(key),
            "The worker's file '{original}' is outside the export device or listed twice."
        );
        normalized.insert(path, contents);
    }
    Ok(normalized)
}
