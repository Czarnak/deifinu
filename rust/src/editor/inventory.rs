use super::*;
use crate::bundle::array;

pub(super) fn device<'a>(path: &'a str, section: &str) -> Option<&'a str> {
    let mut offset = 0;
    for part in path.split('/') {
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

fn tags(name: &str, export_name: &str, data: &Value, result: &mut Vec<Value>) {
    let scalar = |key: &str| match &data[key] {
        Value::String(s) => Some(s.clone()),
        v @ (Value::Number(_) | Value::Bool(_)) => Some(v.to_string()),
        _ => None,
    };
    result.push(json!({"name":name,"exportName":export_name,
        "objectType":scalar("ObjectType"),"dataType":scalar("DataType").or_else(||scalar("StructureType")),
        "startValue":scalar("InitialValue").or_else(||scalar("StartValue")),
        "address":scalar("Address"),"symbolicAddress":scalar("SymbolicAddress"),
        "plcTag":scalar("PlcTag"),"connection":scalar("Connection")}));
    let mut members: BTreeMap<&str, _> = entries(&data["Members"])
        .map(|(name, item)| (name.as_str(), item))
        .collect();
    for (member, item) in entries(data) {
        if let Some(key) = member.strip_prefix('.').filter(|s| !s.is_empty()) {
            members.insert(key, item);
        }
    }
    for (member, item) in members {
        let index = data["ObjectType"]
            .as_str()
            .is_some_and(|s| s.contains("Array"))
            && member.bytes().all(|b| b.is_ascii_digit());
        let child = if index {
            format!("{name}[{member}]")
        } else {
            format!("{name}.{member}")
        };
        tags(&child, &format!("{export_name}.{member}"), item, result);
    }
}

impl Screen {
    fn contains(&self, path: &str) -> bool {
        let stem = &self.source_path[..self.source_path.len() - SCREEN_SUFFIX.len()];
        path.to_lowercase()
            .starts_with(&format!("source/{stem}.screen.").to_lowercase())
    }
}

impl Project {
    pub(crate) fn json(&self, path: &str) -> Result<Value> {
        let bytes = self.read(path)?;
        ensure!(bytes.len() <= MAX_JSON, "Project JSON exceeds 16 MiB.");
        Ok(serde_json::from_str(text(&bytes)?)?)
    }

    fn resource_path(&self, key: &str) -> Option<&str> {
        self.manifest()["contents"][key].as_str()
    }

    fn resources(&self) -> impl Iterator<Item = &str> {
        array(&self.manifest()["contents"]["resources"])
            .iter()
            .filter_map(Value::as_str)
    }

    pub(super) fn resource_inventory(
        &self,
        screen: Option<&Screen>,
        pending: &Changes,
        mut structures: Option<&mut BTreeMap<String, Value>>,
    ) -> Result<(Vec<Value>, Vec<Value>)> {
        let selected = screen.and_then(|s| device(&s.source_path, "Screens"));
        let include = |path: Option<&str>| {
            screen.is_none()
                || selected
                    .zip(path)
                    .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        };
        let mut tables = Vec::new();
        let mut scripts = Vec::new();
        let mut remaining = 2_000_000;
        let manifest;
        let contents = if let Some(Some(bytes)) = pending.get(MANIFEST) {
            manifest = serde_json::from_slice::<Value>(bytes)?;
            &manifest["contents"]
        } else {
            &self.manifest()["contents"]
        };
        let resources = || {
            array(&contents["resources"])
                .iter()
                .filter_map(Value::as_str)
        };
        for path in resources()
            .filter(|p| p.starts_with("source/") && p.to_ascii_lowercase().ends_with(".hmi.yml"))
        {
            let source = &path["source/".len()..];
            let original;
            let bytes = match pending.get(path) {
                Some(Some(bytes)) => bytes,
                Some(None) => bail!("Resource '{path}' is marked for removal."),
                None => {
                    original = self.read(path)?;
                    &original
                }
            };
            let doc = crate::projection::parse(text(bytes)?, &mut remaining)?;
            let scope = device(source, "HMI tags");
            if include(scope) {
                for (name, table) in entries(&doc["TagTables"]) {
                    let mut children = Vec::new();
                    for group in ["SimpleTags", "StructureTags", "ArrayTags"] {
                        for (tag, record) in entries(&table[group]) {
                            tags(tag, tag, record, &mut children);
                        }
                    }
                    tables.push(
                        json!({"name":name,"sourcePath":source,"devicePath":scope,"tags":children}),
                    );
                }
            }
            let scope = device(source, "Scripts");
            if include(scope) {
                for (name, item) in entries(&doc["ScriptModules"]) {
                    let pair = format!("{}js", &path[..path.len() - 3]);
                    let module = resources()
                        .find(|p| p.eq_ignore_ascii_case(&pair))
                        .and_then(|p| p.strip_prefix("source/"));
                    scripts.push(json!({"name":name,"sourcePath":source,"devicePath":scope,"modulePath":module,"scriptFile":item["ScriptFile"]}));
                }
            }
            if let Some(resources) = structures.as_deref_mut() {
                ensure!(
                    resources.insert(path.to_owned(), doc).is_none(),
                    "Duplicate resource path."
                );
            }
        }
        Ok((tables, scripts))
    }

    pub fn inspect(&self, selector: Option<&str>, kind: Option<&str>) -> Result<Value> {
        let selected = selector.map(|s| self.screen(s)).transpose()?;
        let mut screens = Vec::new();
        let mut items = Vec::new();
        let mut report = json!({"name":self.name()});
        let mut summary = json!({});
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
            if kind == Some("objects") {
                report["objects"] = json!(items);
                return Ok(report);
            }
            summary["screens"] = json!(screens.len());
            report["screens"] = json!(screens);
            if kind == Some("screens") {
                return Ok(report);
            }
            report["objects"] = if selected.is_some() {
                json!(items)
            } else {
                Value::Null
            };
        }
        let mut collect = |name: &str, data: &[Value]| {
            if kind.is_some() {
                report[name] = json!(data);
            } else {
                summary[name] = json!(data.len());
            }
        };
        if matches!(kind, None | Some("tags" | "scripts")) {
            let (tables, scripts) = self.resource_inventory(selected, &Changes::new(), None)?;
            if kind != Some("scripts") {
                collect("tagTables", &tables);
            }
            if kind != Some("tags") {
                collect("scripts", &scripts);
            }
        }
        if matches!(kind, None | Some("faceplates")) {
            collect(
                "faceplates",
                array(&self.manifest()["contents"]["faceplates"]),
            );
        }
        if matches!(kind, None | Some("lists")) {
            let index = self
                .resource_path("lists")
                .map(|path| self.json(path))
                .transpose()?
                .unwrap_or_default();
            let mut lists = Vec::new();
            for (field, category) in [("textLists", "text"), ("graphicLists", "graphic")] {
                for (name, item) in entries(&index[field]) {
                    lists.push(
                        json!({"name":name,"kind":category,"id":item["id"],"mode":item["mode"]}),
                    );
                }
            }
            collect("lists", &lists);
        }
        if matches!(kind, None | Some("graphics")) {
            let index = self
                .resource_path("graphics")
                .map(|path| self.json(path))
                .transpose()?
                .unwrap_or_default();
            collect("graphics", array(&index["graphics"]));
        }
        if kind.is_none() {
            report["summary"] = summary;
        }
        ensure!(
            report.as_object().unwrap().len() > 1,
            "Unsupported project inventory kind."
        );
        Ok(report)
    }

    pub fn diff(&self, selector: Option<&str>) -> Result<Vec<Value>> {
        let selected = selector.map(|s| self.screen(s)).transpose()?;
        let mut result = Vec::new();
        let baseline: BTreeMap<_, _> = self
            .view
            .state
            .baseline
            .iter()
            .map(|b| (&b.path, &b.hash))
            .collect();
        let paths: BTreeSet<_> = self
            .sources()
            .iter()
            .chain(baseline.keys().copied())
            .collect();
        for path in paths {
            if selected.is_some_and(|s| !s.contains(path)) {
                continue;
            }
            let base_path = format!("{BASELINE}{path}");
            let before = baseline.get(path).copied();
            if let Some(stamp) = before {
                ensure!(
                    self.files()[&base_path].version.eq_ignore_ascii_case(stamp),
                    Problem(
                        "baseline_changed",
                        format!("The original snapshot for '{path}' was modified.")
                    )
                );
            }
            let after = self
                .sources()
                .contains(path)
                .then(|| self.files()[path].version.to_lowercase());
            if before.is_some_and(|s| after.as_ref().is_some_and(|a| s.eq_ignore_ascii_case(a))) {
                continue;
            }
            let status = if before.is_none() {
                "added"
            } else if after.is_none() {
                "removed"
            } else {
                "modified"
            };
            let lines = if status == "modified" && path.to_ascii_lowercase().ends_with(".hmi.yml") {
                diff_lines(text(&self.read(&base_path)?)?, text(&self.read(path)?)?)
            } else {
                Value::Null
            };
            result.push(json!({"path":path,"status":status,"beforeHash":before,"afterHash":after,"lines":lines}));
        }
        Ok(result)
    }

    pub fn check(&self, selector: Option<&str>) -> Result<Vec<Value>> {
        let selected = selector.map(|s| self.screen(s)).transpose()?;
        let mut diagnostics = Vec::new();
        let mut unreadable = BTreeSet::new();
        let mut requests = Vec::new();
        let mut batch_size = 0;
        if !self.sources().is_empty() {
            let inventory = crate::vci::Workspace::project_inventory(
                self.files()
                    .keys()
                    .filter_map(|path| path.strip_prefix("source/")),
                |path| self.read(&format!("source/{path}")),
            )?;
            for issue in array(&inventory["diagnostics"]) {
                let path = format!("source/{}", issue["path"].as_str().unwrap_or("."));
                if !self.sources().contains(&path) || selected.is_some_and(|s| !s.contains(&path)) {
                    continue;
                }
                diagnostics.push(json!({"severity":"error","code":issue["code"],"message":format!("{path}: {}",issue["message"].as_str().unwrap_or_default()),
                    "screen":selected.map(|s|&s.name),"suggestion":"Compare this file and its companions with the original TIA export."}));
                if issue["code"] == "invalid-yaml" {
                    unreadable.insert(path);
                }
            }
        }
        let mut checks: Vec<_> = self
            .screens()
            .iter()
            .filter(|s| selected.is_none_or(|t| t.source_path == s.source_path))
            .map(|s| (format!("source/{}", s.source_path), "screen", Some(&s.name)))
            .collect();
        if selected.is_none() {
            for path in self.resources() {
                let lower = path.to_ascii_lowercase();
                if !lower.ends_with(".hmi.yml") {
                    continue;
                }
                let kind = if lower.ends_with(".tagtable.hmi.yml") || lower.contains("/hmi tags/") {
                    "tags"
                } else if lower.contains("/scripts/") {
                    "script"
                } else {
                    continue;
                };
                checks.push((path.to_owned(), kind, None));
            }
        }
        for (path, kind, screen) in checks {
            if unreadable.contains(&path) {
                continue;
            }
            let bytes = self.read(&path)?;
            if batch_size + bytes.len() > 4 * 1024 * 1024 {
                preflight(&mut requests, &mut diagnostics)?;
                batch_size = 0;
            }
            batch_size += bytes.len();
            let siblings: Vec<_> = self
                .sources()
                .iter()
                .filter_map(|p| p.rsplit_once('/'))
                .filter(|(dir, _)| {
                    kind != "tags"
                        && path
                            .rsplit_once('/')
                            .is_some_and(|(other, _)| dir.eq_ignore_ascii_case(other))
                })
                .map(|(_, name)| name)
                .collect();
            let mut options = json!({"screen":screen,"retainedFiles":siblings});
            if kind == "screen" {
                let source = &self.manifest()["source"];
                options["profile"] =
                    json!({"tiaVersion":source["tiaVersion"],"deviceType":source["deviceType"]});
            }
            requests.push(json!({"kind":kind,"files":{"source":text(&bytes)?},"options":options}));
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

fn diff_lines(before: &str, after: &str) -> Value {
    let before = before.replace("\r\n", "\n").replace('\r', "\n");
    let after = after.replace("\r\n", "\n").replace('\r', "\n");
    let old: Vec<_> = before.split('\n').collect();
    let new: Vec<_> = after.split('\n').collect();
    let start = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let suffix = old[start..]
        .iter()
        .rev()
        .zip(new[start..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let mut truncated = false;
    let mut clip = |lines: &[&str]| {
        let lines = &lines[start..lines.len() - suffix];
        truncated |= lines.len() > 100;
        lines
            .iter()
            .take(100)
            .map(|s| {
                truncated |= s.chars().nth(400).is_some();
                s.chars().take(400).collect::<String>()
            })
            .collect::<Vec<_>>()
    };
    json!({"firstLine":start+1,"before":clip(&old),"after":clip(&new),"truncated":truncated})
}
