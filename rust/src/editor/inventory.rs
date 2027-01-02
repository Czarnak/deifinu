use super::*;
use crate::bundle::array;
mod diff;
mod resources;
#[cfg(test)]
mod tests;

pub(super) fn device<'a>(path: &'a str, section: &str) -> Option<&'a str> {
    let (directory, _) = path.rsplit_once('/')?;
    let mut offset = 0;
    for part in directory.split('/') {
        if part.eq_ignore_ascii_case(section) {
            return Some(if offset == 0 {
                "."
            } else {
                &path[..offset - 1]
            });
        }
        offset += part.len() + 1;
    }
    None
}

fn text(bytes: &[u8]) -> Result<&str> {
    Ok(std::str::from_utf8(
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes),
    )?)
}

fn entries(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(name, item)| !name.is_empty() && item.is_object())
}

fn objects(screen: &Screen, node: &Value, layer: &Value, parent: &Value, result: &mut Vec<Value>) {
    if matches!(node["kind"].as_str(), Some("item" | "group")) {
        result.push(json!({"screen":screen.name,"sourcePath":screen.source_path,
            "id":node["id"],"parentId":parent,"layer":layer,"name":node["name"],
            "objectType":node["objectType"],"visible":node["visible"],"faceplateType":node["faceplateType"],"geometry":node["geometry"]}));
    }
    let layer = if node["kind"] == "layer" {
        &node["name"]
    } else {
        layer
    };
    for child in array(&node["children"]) {
        objects(screen, child, layer, &node["id"], result);
    }
}

impl Screen {
    /// Does a project-relative source path belong to this screen package?
    pub fn contains(&self, path: &str) -> bool {
        let stem = &self.source_path[..self.source_path.len() - SCREEN_SUFFIX.len()];
        crate::ordinal_path_key(path)
            .starts_with(&crate::ordinal_path_key(&format!("source/{stem}.screen.")))
    }
}

impl Project {
    pub(crate) fn json(&self, path: &str) -> Result<Value> {
        let bytes = self.read(path)?;
        ensure!(bytes.len() <= MAX_JSON, "Project JSON exceeds 16 MiB.");
        Ok(serde_json::from_str(text(&bytes)?)?)
    }

    pub(super) fn resource_index(&self, key: &str) -> Result<Value> {
        let value = &self.manifest()["contents"][key];
        if value.is_null() {
            return Ok(Value::Null);
        }
        let path = value
            .as_str()
            .with_context(|| format!("The project manifest has an invalid {key} index path."))?;
        let bytes = self.read(path)?;
        ensure!(
            bytes.len() <= MAX_JSON,
            "The project {key} index exceeds the 16 MiB file limit."
        );
        let index: Value = serde_json::from_str(text(&bytes)?)?;
        ensure!(
            index.is_object(),
            "Expected an object in the project {key} index."
        );
        Ok(index)
    }

    fn resources(&self) -> impl Iterator<Item = &str> {
        array(&self.manifest()["contents"]["resources"])
            .iter()
            .filter_map(Value::as_str)
    }

    pub fn inspect(&self, selector: Option<&str>, kind: Option<&str>) -> Result<Value> {
        let selected = selector.map(|s| self.screen(s)).transpose()?;
        let name = self.name();
        let mut screens = Vec::new();
        let mut items = Vec::new();
        if matches!(kind, None | Some("objects" | "screens")) {
            for screen in self
                .screens()
                .iter()
                .filter(|s| selected.is_none_or(|t| t.source_path == s.source_path))
            {
                let view = self.json(&screen.view_path)?;
                if kind != Some("objects") {
                    screens.push(json!({"name":screen.name,"sourcePath":screen.source_path,
                        "hash":self.fingerprint(screen)?,"origin":if screen.draft {"draft"} else {"capture"},
                        "width":view["width"],"height":view["height"]}));
                }
                if kind == Some("objects") || (kind.is_none() && selected.is_some()) {
                    objects(
                        screen,
                        &view["root"],
                        &Value::Null,
                        &Value::Null,
                        &mut items,
                    );
                }
            }
        }
        let (tables, scripts) = if matches!(kind, None | Some("tags" | "scripts")) {
            self.resource_inventory(selected, &Changes::new(), None)?
        } else {
            (vec![], vec![])
        };
        let faceplates = array(&self.manifest()["contents"]["faceplates"]);
        let mut lists = Vec::new();
        if matches!(kind, None | Some("lists")) {
            let index = self.resource_index("lists")?;
            for (field, category) in [("textLists", "text"), ("graphicLists", "graphic")] {
                for (name, item) in index[field].as_object().into_iter().flatten() {
                    if item.is_object() {
                        lists.push(json!({"name":name,"kind":category,"id":item["id"],"mode":item["mode"]}));
                    }
                }
            }
        }
        let index = if matches!(kind, None | Some("graphics")) {
            self.resource_index("graphics")?
        } else {
            Value::Null
        };
        let graphics = array(&index["graphics"]);
        Ok(match kind {
            Some("objects") => json!({"name":name,"objects":items}),
            Some("screens") => json!({"name":name,"screens":screens}),
            Some("tags") => json!({"name":name,"tagTables":tables}),
            Some("scripts") => json!({"name":name,"scripts":scripts}),
            Some("faceplates") => json!({"name":name,"faceplates":faceplates}),
            Some("lists") => json!({"name":name,"lists":lists}),
            Some("graphics") => json!({"name":name,"graphics":graphics}),
            Some(kind) => bail!("Unsupported project inventory kind '{kind}'."),
            None => json!({"name":name,"summary":{
                "screens":screens.len(), "tagTables":tables.len(), "faceplates":faceplates.len(),
                "scripts":scripts.len(), "lists":lists.len(), "graphics":graphics.len()
            },"screens":screens,"objects":selected.map(|_|items)}),
        })
    }

    fn resource_checks(&self, workspace: &crate::vci::Workspace) -> Vec<(String, &'static str)> {
        let declared: BTreeSet<_> = self.resources().collect();
        let mut queued = BTreeSet::new();
        let mut checks = Vec::new();
        for (relative, kind) in workspace.resource_checks() {
            let path = format!("source/{relative}");
            if declared.contains(path.as_str()) && queued.insert(crate::ordinal_path_key(&path)) {
                checks.push((path, kind));
            }
        }
        // A damaged module or tag table may no longer be recognizable by
        // its contents. Still check a file identified by its export path.
        for path in self.resources() {
            let lower = path.to_ascii_lowercase();
            if !lower.ends_with(".hmi.yml") || !queued.insert(crate::ordinal_path_key(path)) {
                continue;
            }
            if lower.ends_with(".tagtable.hmi.yml") || lower.contains("/hmi tags/") {
                checks.push((path.to_owned(), "tags"));
            } else if lower.contains("/scripts/") {
                checks.push((path.to_owned(), "script"));
            }
        }
        checks
    }

    pub fn check(&self, selector: Option<&str>) -> Result<Vec<Value>> {
        let selected = selector.map(|s| self.screen(s)).transpose()?;
        let mut diagnostics = Vec::new();
        let mut unreadable = BTreeSet::new();
        let mut requests = Vec::new();
        let mut batch_size = 0;
        let mut siblings: BTreeMap<String, Vec<&str>> = BTreeMap::new();
        let mut seen = BTreeSet::new();
        let paths = array(&self.manifest()["contents"]["sources"])
            .iter()
            .filter_map(Value::as_str)
            .chain(self.resources().filter(|path| path.starts_with("source/")))
            .filter(|path| seen.insert(crate::ordinal_path_key(path)));
        for path in paths {
            if self.files().contains_key(path) {
                if let Some((folder, name)) = path.rsplit_once('/') {
                    siblings
                        .entry(crate::ordinal_path_key(folder))
                        .or_default()
                        .push(name);
                }
                continue;
            }
            if selected.is_some_and(|s| !s.contains(path)) {
                continue;
            }
            diagnostics.push(json!({
                "severity":"error", "code":"missing_source",
                "message":format!("The source file '{path}' is missing."),
                "screen":selected.map(|s| &s.name),
                "suggestion":"Restore the source from a fresh export or the original snapshot."
            }));
            unreadable.insert(path.to_owned());
        }
        let mut checks: Vec<_> = self
            .screens()
            .iter()
            .filter(|s| selected.is_none_or(|t| t.source_path == s.source_path))
            .map(|s| (format!("source/{}", s.source_path), "screen", Some(&s.name)))
            .collect();
        if !self.sources().is_empty()
            && (!siblings.is_empty() || self.root().join("source").is_dir())
        {
            let workspace = crate::vci::Workspace::project_inventory(
                self.files()
                    .keys()
                    .filter_map(|path| path.strip_prefix("source/")),
                |path| self.read(&format!("source/{path}")),
            )?;
            for issue in array(&workspace.inventory()["diagnostics"]) {
                let path = format!("source/{}", issue["path"].as_str().unwrap_or("."));
                if (issue["path"] != "." && !self.sources().contains(&path))
                    || selected.is_some_and(|s| !s.contains(&path))
                {
                    continue;
                }
                diagnostics.push(json!({"severity":"error","code":issue["code"],"message":format!("{path}: {}",issue["message"].as_str().unwrap_or_default()),
                    "screen":selected.map(|s|&s.name),"suggestion":"Compare this file and its companions with the original TIA export."}));
                if issue["code"] == "invalid-yaml" {
                    unreadable.insert(path);
                }
            }
            if selected.is_none() {
                checks.extend(
                    self.resource_checks(&workspace)
                        .into_iter()
                        .map(|(path, kind)| (path, kind, None)),
                );
            }
        }
        for (path, kind, screen) in checks {
            if unreadable.contains(&path) {
                continue;
            }
            let bytes = self.read(&path)?;
            let source = text(&bytes)?;
            let characters = source.encode_utf16().count();
            if batch_size + characters > 4 * 1024 * 1024 {
                preflight(&mut requests, &mut diagnostics)?;
                batch_size = 0;
            }
            batch_size += characters;
            let retained = path
                .rsplit_once('/')
                .filter(|_| kind != "tags")
                .and_then(|(dir, _)| siblings.get(&crate::ordinal_path_key(dir)))
                .map(Vec::as_slice)
                .unwrap_or_default();
            let mut options = json!({"screen":screen,"retainedFiles":retained});
            if kind == "screen" {
                let source = &self.manifest()["source"];
                options["profile"] =
                    json!({"tiaVersion":source["tiaVersion"],"deviceType":source["deviceType"]});
            }
            requests.push(json!({"kind":kind,"files":{"source":source},"options":options}));
        }
        preflight(&mut requests, &mut diagnostics)?;
        Ok(diagnostics)
    }
}

fn preflight(requests: &mut Vec<Value>, issues: &mut Vec<Value>) -> Result<()> {
    if requests.is_empty() {
        return Ok(());
    }
    let count = requests.len();
    let result = crate::edits::check_import(&Value::Array(std::mem::take(requests)))?;
    ensure!(array(&result).len() == count, "Invalid preflight result.");
    for checks in array(&result) {
        issues.extend(
            checks
                .as_array()
                .context("Invalid import diagnostics.")?
                .iter()
                .cloned(),
        );
    }
    Ok(())
}
