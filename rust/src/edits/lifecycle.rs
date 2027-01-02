//! Two-phase screen changes. Select the package and read set before the host
//! checks the fingerprint, then compute file edits and guards from that snapshot.
use super::{check::file_stem, diagnostic, issue, yaml};
use anyhow::{Result, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

const MAIN: &str = ".screen.hmi.yml";
const EVENTS: &str = ".screen.VirtualEventModule.hmi.js";
const TRIGGERS: &str = ".screen.VirtualTriggerModule.hmi.js";
const PACKAGE: [&str; 5] = [
    MAIN,
    ".screen.TextLibrary.hmi.yml",
    ".screen.FontLibrary.hmi.yml",
    EVENTS,
    TRIGGERS,
];

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Screen {
    name: String,
    source_path: String,
    view_path: String,
}

#[derive(Deserialize)]
struct Inventory {
    screens: Vec<Screen>,
    sources: Vec<String>,
    resources: Vec<String>,
    baseline: Vec<String>,
    occupied: Vec<String>,
    drafts: Vec<Value>,
}

#[derive(Deserialize, Serialize)]
struct Member {
    suffix: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Prepared {
    previous: Option<Screen>,
    package_files: Vec<Member>,
    references: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    source_path: Option<String>,
    view_path: Option<String>,
    diagnostics: Vec<Value>,
    edits: Vec<Value>,
    guards: Vec<String>,
    sources: Vec<String>,
    views: Vec<String>,
    drafts: Vec<Value>,
}

pub(super) fn change(input: &Value) -> Result<Value> {
    let inventory: Inventory = serde_json::from_value(input["inventory"].clone())?;
    let cmd = &input["command"];
    let result = if input["prepared"].is_null() {
        prepare(&inventory, cmd)
    } else {
        let prepared = serde_json::from_value(input["prepared"].clone())?;
        complete(inventory, cmd, prepared, &input["files"]).map(|plan| json!(plan))
    };
    Ok(match result {
        Ok(result) => json!({"result":result}),
        Err(e) => {
            let err = diagnostic(&e);
            json!({"error":{"code":err["code"],"message":err["message"]}})
        }
    })
}

fn failure(code: &str, message: impl Into<String>) -> anyhow::Error {
    issue(code, message, None)
}

fn required<'a>(cmd: &'a Value, field: &str) -> Result<&'a str> {
    cmd[field]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            failure(
                "invalid_screen_operation",
                format!("Supply '{field}' for the screen operation."),
            )
        })
}

fn dimension(cmd: &Value, field: &str) -> Result<i32> {
    cmd[field]
        .as_f64()
        .filter(|n| n.fract() == 0. && *n > 0. && *n <= i32::MAX as f64)
        .map(|n| n as i32)
        .ok_or_else(|| {
            failure(
                "invalid_screen_size",
                format!("'{field}' must be a positive whole number of pixels."),
            )
        })
}

fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

fn section<'a>(path: &'a str, key: &str) -> Option<&'a str> {
    let mut start = 0;
    for (end, _) in path.match_indices('/') {
        if path[start..end].eq_ignore_ascii_case(key) {
            return Some(&path[..end]);
        }
        start = end + 1;
    }
    None
}

fn device(path: &str) -> String {
    directory(section(path, "screens").unwrap_or("")).to_lowercase()
}

fn package_stem(path: &str) -> Result<&str> {
    path.get(..path.len().saturating_sub(MAIN.len()))
        .filter(|_| path.to_lowercase().ends_with(MAIN))
        .ok_or_else(|| failure("file_error", "The screen package has no primary source."))
}

fn select<'a>(screens: &'a [Screen], selector: &str) -> Result<&'a Screen> {
    let path = selector.replace('\\', "/").to_lowercase();
    let relative = path.strip_prefix("source/").unwrap_or(&path);
    if let Some(screen) = screens
        .iter()
        .find(|s| s.source_path.to_lowercase() == relative)
    {
        return Ok(screen);
    }
    let mut matches = screens.iter().filter(|s| s.name == selector);
    let screen = matches.next().ok_or_else(|| {
        failure(
            "screen_not_found",
            format!("The project has no screen named '{selector}'."),
        )
    })?;
    ensure!(
        matches.next().is_none(),
        failure(
            "ambiguous_screen",
            format!("More than one screen is named '{selector}'. Select its source path.")
        )
    );
    Ok(screen)
}

fn member(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|tail| !tail.contains('/'))
}

fn untracked(path: &str) -> anyhow::Error {
    failure(
        "untracked_screen_companion",
        format!("The retained screen package does not declare '{path}'."),
    )
}

fn package(inventory: &Inventory, source: &str) -> Result<Vec<Member>> {
    let stem = format!("source/{}", package_stem(source)?.to_lowercase());
    let prefix = format!("{stem}.screen.");
    let belongs = |p: &&String| member(&p.to_lowercase(), &prefix);
    if let Some(shared) = inventory.resources.iter().find(belongs) {
        return Err(failure(
            "unsupported_screen_companion",
            format!("The screen package contains a shared file '{shared}'."),
        ));
    }
    let mut files = Vec::new();
    let mut found = HashSet::new();
    for path in inventory.sources.iter().filter(belongs) {
        let lower = path.to_lowercase();
        let suffix = PACKAGE
            .into_iter()
            .find(|s| lower[stem.len()..].eq_ignore_ascii_case(s))
            .filter(|s| found.insert(*s))
            .ok_or_else(|| {
                failure(
                    "unsupported_screen_companion",
                    format!(
                        "The screen package contains an ambiguous or unsupported file '{path}'."
                    ),
                )
            })?;
        files.push(Member {
            suffix: suffix.into(),
            path: path.clone(),
        });
    }
    ensure!(
        found.contains(MAIN),
        failure("file_error", "The screen package has no primary source.")
    );
    if let Some(path) = inventory
        .occupied
        .iter()
        .filter(belongs)
        .find(|p| !files.iter().any(|f| f.path == **p))
    {
        return Err(untracked(path));
    }
    Ok(files)
}

fn removes(cmd: &Value) -> bool {
    cmd["op"] == "renameScreen" || cmd["op"] == "deleteScreen"
}

fn prepare(inventory: &Inventory, cmd: &Value) -> Result<Value> {
    if cmd["op"] == "createScreen" {
        return Ok(json!({"previous":null,"packageFiles":[],"references":[]}));
    }
    let previous = select(&inventory.screens, required(cmd, "screen")?)?;
    if removes(cmd)
        && !inventory
            .drafts
            .iter()
            .any(|d| d["sourcePath"] == previous.source_path && d["viewPath"] == previous.view_path)
    {
        return Err(failure(
            "protected_screen",
            format!(
                "Screen '{}' comes from TIA. Rename or delete it in TIA and read the project again.",
                previous.name
            ),
        ));
    }
    let files = package(inventory, &previous.source_path)?;
    let mut references = Vec::new();
    if removes(cmd) && !(cmd["op"] == "renameScreen" && cmd["name"] == previous.name) {
        let target = device(&previous.source_path);
        for path in &inventory.sources {
            let lower = path.to_lowercase();
            let script = lower.ends_with(".hmi.js");
            if (!script && !lower.ends_with(MAIN))
                || files.iter().any(|f| f.path.to_lowercase() == lower)
            {
                continue;
            }
            let relative = lower.strip_prefix("source/").unwrap_or(&lower);
            let root = section(relative, "screens").or_else(|| {
                if script {
                    section(relative, "scripts")
                } else {
                    None
                }
            });
            if root.is_none_or(|r| directory(r) == target) {
                references.push(path);
            }
        }
    }
    Ok(json!({"previous":previous,"packageFiles":files,"references":references}))
}

fn destination(screens: &[Screen], cmd: &Value, previous: Option<&Screen>) -> Result<String> {
    if cmd.get("directory").is_some() {
        let dir = required(cmd, "directory")?.replace('\\', "/");
        ensure!(
            !dir.split('/').any(|p| p.is_empty()
                || p.chars()
                    .any(|ch| ch.is_control() || "<>:\"|?*".contains(ch))
                || p.ends_with('.')
                || p.ends_with(char::is_whitespace)),
            failure("file_error", "A project file path is invalid.")
        );
        ensure!(
            cmd["op"] != "renameScreen"
                && dir.split('/').any(|p| p.eq_ignore_ascii_case("screens")),
            failure(
                "invalid_screen_directory",
                "Choose a directory under the device's Screens folder for a new screen or copy."
            )
        );
        if let Some(prev) = previous {
            ensure!(
                device(&format!("{dir}/screen")) == device(&prev.source_path),
                failure(
                    "cross_device_copy",
                    "Copy the screen within the device where its references were captured."
                )
            );
        }
        return Ok(dir);
    }
    if let Some(prev) = previous {
        return Ok(directory(&prev.source_path).into());
    }
    let mut roots = screens
        .iter()
        .filter_map(|s| section(&s.source_path, "screens"));
    let first = roots.next().unwrap_or("Screens");
    ensure!(
        roots.all(|r| r.to_lowercase() == first.to_lowercase()),
        failure(
            "ambiguous_screen_directory",
            "The project has multiple HMI devices. Specify the new screen's source directory."
        )
    );
    Ok(first.into())
}

fn rename_references(node: &mut Value, old: &str, stem: &str, new: &str) -> Result<()> {
    match node {
        Value::Array(values) => {
            for v in values {
                rename_references(v, old, stem, new)?
            }
        }
        Value::Object(map) => {
            for (key, value) in map {
                match (key.as_str(), value.as_str()) {
                    ("ScriptFile", Some(path)) => {
                        let tail = path.strip_prefix(&format!("{stem}.screen.")).ok_or_else(
                            || {
                                failure(
                                    "unsupported_screen_reference",
                                    "A screen key or package reference cannot be changed safely.",
                                )
                            },
                        )?;
                        *value = json!(format!("{new}.screen.{tail}"));
                    }
                    ("Source", Some(path))
                        if path.starts_with(&format!("{old}.Layers.")) && path.contains('#') =>
                    {
                        *value = json!(format!("{new}{}", &path[old.len()..]));
                    }
                    _ => rename_references(value, old, stem, new)?,
                }
            }
        }
        _ => (),
    }
    Ok(())
}

fn identity(
    previous: Option<&Screen>,
    main: Option<&str>,
    source: Option<&str>,
    name: &str,
    width: i32,
    height: i32,
) -> Result<String> {
    if let Some(message) = file_stem(name) {
        return Err(failure("invalid_screen_name", message));
    }
    let Some(screen) = previous else {
        let name = json!(name);
        return Ok(format!(
            "#Version: 2.0\n#DirectExport\n\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    BackColor: White\n    Height: {height}\n    Width: {width}\n    Layers:\n      Layer_0:\n        ObjectType: HmiLayerPart\n"
        ));
    };
    let source = source.ok_or_else(|| {
        failure(
            "invalid_screen_file",
            "Supply the original screen and its name.",
        )
    })?;
    let invalid = || {
        failure(
            "invalid_screen_file",
            "The source must contain exactly the named HmiScreen.",
        )
    };
    let before = yaml::parse(source).map_err(|_| invalid())?;
    let mut after = before.clone();
    let screens = after["Screens"]
        .as_object_mut()
        .filter(|v| v.len() == 1)
        .ok_or_else(invalid)?;
    let mut content = screens
        .remove(&screen.name)
        .filter(|v| v["ObjectType"] == "HmiScreen")
        .ok_or_else(invalid)?;
    let stem = package_stem(main.unwrap_or(&screen.source_path))?
        .rsplit('/')
        .next()
        .unwrap_or(&screen.name);
    rename_references(&mut content, &screen.name, stem, name)?;
    screens.insert(name.into(), content);
    yaml::update(source, &before, &after).map_err(|_| {
        failure(
            "invalid_edited_source",
            "The renamed screen would have invalid YAML.",
        )
    })
}

fn read<'a>(files: &'a Value, path: &str) -> Result<&'a str> {
    files[path]
        .as_str()
        .ok_or_else(|| failure("file_error", format!("The project is missing '{path}'.")))
}

impl Prepared {
    fn path(&self, suffix: &str) -> Option<&str> {
        self.package_files
            .iter()
            .find(|m| m.suffix == suffix)
            .map(|m| m.path.as_str())
    }

    fn guard(
        &self,
        cmd: &Value,
        files: &Value,
        occupied: &HashSet<String>,
        baseline: &[String],
        guards: &mut Vec<String>,
    ) -> Result<()> {
        let Some(prev) = &self.previous else {
            return Ok(());
        };
        let name = &prev.name;
        let stem = package_stem(&prev.source_path)?;
        for suffix in PACKAGE {
            if self.path(suffix).is_none() {
                let path = format!("source/{stem}{suffix}");
                ensure!(!occupied.contains(&path.to_lowercase()), untracked(&path));
                guards.push(path);
            }
        }
        if removes(cmd) {
            let captured: HashSet<_> = baseline.iter().map(|p| p.to_lowercase()).collect();
            ensure!(
                !self
                    .package_files
                    .iter()
                    .any(|m| captured.contains(&m.path.to_lowercase())),
                failure(
                    "protected_screen",
                    "The screen package includes captured TIA files."
                )
            );
        }
        let key = regex::escape(name);
        let qualified = Regex::new(&format!(r"(?i)(?:^|[^\p{{L}}\p{{Nd}}_-]){key}\.layers\."))?;
        let known = Regex::new(&format!(
            r#"(?im)^[ \t]*Screen:[ \t]*["']?{key}["']?[ \t]*(?:#.*)?\r?$"#
        ))?;
        let script = |text: &str| {
            let lower = text.to_lowercase();
            ['"', '\'', '\x60']
                .iter()
                .any(|quote| lower.contains(&format!("{quote}{}{quote}", name.to_lowercase())))
                || qualified.is_match(text)
        };
        let referenced = |path: &str| {
            failure(
                "screen_referenced",
                format!(
                    "'{path}' may refer to screen '{name}'. Resolve that reference before changing the screen name or deleting it."
                ),
            )
        };
        if cmd["op"] != "deleteScreen" {
            for suffix in [EVENTS, TRIGGERS] {
                if let Some(path) = self.path(suffix) {
                    ensure!(!script(read(files, path)?), referenced(path));
                }
            }
        }
        if removes(cmd) {
            if cmd["op"] == "renameScreen"
                && let Some(path) = self.path(MAIN)
            {
                ensure!(!known.is_match(read(files, path)?), referenced(path));
            }
            for path in &self.references {
                let text = read(files, path)?;
                let used = if path.to_lowercase().ends_with(".hmi.js") {
                    script(text)
                } else {
                    known.is_match(text) || qualified.is_match(text)
                };
                ensure!(!used, referenced(path));
                guards.push(path.clone());
            }
        } else {
            guards.extend(self.package_files.iter().map(|m| m.path.clone()));
            guards.push(prev.view_path.clone());
        }
        Ok(())
    }
}

fn replace(paths: &mut Vec<String>, old: Option<&str>, new: Option<String>) -> Result<()> {
    if let Some(old) = old {
        let index = paths.iter().position(|p| p == old).ok_or_else(|| {
            failure(
                "file_error",
                format!("The project manifest does not contain '{old}'."),
            )
        })?;
        if let Some(new) = new {
            paths[index] = new
        } else {
            paths.remove(index);
        }
    } else if let Some(new) = new {
        paths.push(new);
    }
    Ok(())
}

fn complete(inventory: Inventory, cmd: &Value, prepared: Prepared, files: &Value) -> Result<Plan> {
    let previous = prepared.previous.as_ref();
    let removing = removes(cmd);
    let name = if cmd["op"] == "deleteScreen" {
        None
    } else {
        Some(required(cmd, "name")?)
    };
    let (width, height) = if cmd["op"] == "createScreen" {
        (dimension(cmd, "width")?, dimension(cmd, "height")?)
    } else {
        (0, 0)
    };
    let mut plan = Plan {
        source_path: previous.map(|s| s.source_path.clone()),
        view_path: previous.map(|s| s.view_path.clone()),
        diagnostics: vec![],
        edits: vec![],
        guards: vec![],
        sources: inventory.sources,
        views: inventory
            .screens
            .iter()
            .map(|s| s.view_path.clone())
            .collect(),
        drafts: inventory.drafts,
    };
    if cmd["op"] == "renameScreen"
        && let (Some(name), Some(prev)) = (name, previous)
    {
        if prev.name == name {
            return Ok(plan);
        }
        ensure!(
            prev.name.to_lowercase() != name.to_lowercase(),
            failure(
                "case_only_screen_rename",
                "The old and new names identify the same Windows path. Use an intermediate screen name."
            )
        );
    }
    let main = prepared.path(MAIN);
    let source = main.map(|path| read(files, path)).transpose()?;
    let mut occupied: HashSet<_> = inventory
        .occupied
        .iter()
        .map(|p| p.to_lowercase())
        .collect();
    if let Some(name) = name {
        let edited = match identity(previous, main, source, name, width, height) {
            Ok(edited) => edited,
            Err(e) => {
                let mut d = diagnostic(&e);
                d["screen"] = json!(previous.map_or(name, |s| &s.name));
                plan.diagnostics.push(d);
                return Ok(plan);
            }
        };
        prepared.guard(cmd, files, &occupied, &inventory.baseline, &mut plan.guards)?;
        if cmd["op"] == "copyScreen" {
            plan.diagnostics
                .extend(crate::workspace::problems(&edited, name, None));
            if plan.diagnostics.iter().any(|d| d["severity"] == "error") {
                return Ok(plan);
            }
        }
        let dir = destination(&inventory.screens, cmd, previous)?;
        let stem = if dir.is_empty() {
            name.into()
        } else {
            format!("{dir}/{name}")
        };
        let source_path = format!("{stem}{MAIN}");
        let target = device(&source_path);
        ensure!(
            !inventory.screens.iter().any(|s| (!removing
                || Some(&s.source_path) != plan.source_path.as_ref())
                && s.name.to_lowercase() == name.to_lowercase()
                && device(&s.source_path) == target),
            failure(
                "duplicate_screen",
                format!("A screen named '{name}' already exists on this device.")
            )
        );
        let prefix = format!("source/{}.screen.", stem.to_lowercase());
        for path in inventory
            .occupied
            .iter()
            .chain(&plan.sources)
            .chain(&inventory.resources)
            .chain(&inventory.baseline)
            .chain(&plan.views)
        {
            let path = path.to_lowercase();
            ensure!(
                !member(&path, &prefix),
                failure(
                    "screen_path_exists",
                    format!("The screen package path '{path}' is already in use.")
                )
            );
            occupied.insert(path);
        }
        let view = if let Some(prev) = previous.filter(|_| removing) {
            prev.view_path.clone()
        } else {
            (1usize..)
                .map(|n| format!("screens/{n:04}.json"))
                .find(|path| !occupied.contains(path))
                .unwrap()
        };
        for suffix in PACKAGE {
            let path = format!("source/{stem}{suffix}");
            let from = prepared.path(suffix);
            let mut edit = json!({"path":path});
            if let Some(old) = from {
                edit["copyFrom"] = json!(old)
            }
            if suffix == MAIN {
                edit["text"] = json!(edited)
            } else if from.is_none() {
                plan.guards.push(path);
                continue;
            }
            plan.edits.push(edit);
            replace(&mut plan.sources, from.filter(|_| removing), Some(path))?;
        }
        let draft = json!({"sourcePath":source_path,"viewPath":view});
        if let Some(prev) = previous.filter(|_| removing) {
            for d in &mut plan.drafts {
                if d["sourcePath"] == prev.source_path {
                    *d = draft.clone();
                }
            }
        } else {
            plan.views.push(view.clone());
            plan.drafts.push(draft);
        }
        plan.source_path = Some(source_path);
        plan.view_path = Some(view);
    } else if let Some(prev) = previous {
        prepared.guard(cmd, files, &occupied, &inventory.baseline, &mut plan.guards)?;
        plan.source_path = None;
        plan.view_path = None;
        replace(&mut plan.views, Some(&prev.view_path), None)?;
        plan.drafts.retain(|d| d["sourcePath"] != prev.source_path);
    }
    if removing {
        for file in &prepared.package_files {
            plan.edits.push(json!({"path":file.path}));
            if name.is_none() {
                replace(&mut plan.sources, Some(&file.path), None)?;
            }
        }
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    const PATH: &str = "Device/Screens/Draft.screen.hmi.yml";
    const MAIN_PATH: &str = "source/Device/Screens/Draft.screen.hmi.yml";
    const JS_PATH: &str = "source/Device/Screens/Draft.screen.VirtualEventModule.hmi.js";
    const CALLER: &str = "source/Device/Scripts/Main.hmi.js";
    const OTHER: &str = "source/Other/Scripts/Main.hmi.js";
    const VIEW: &str = "screens/0001.json";
    const SOURCE: &str = "#Version: 2.0\r\nScreens:\r\n  Draft: # keep\r\n    ObjectType: HmiScreen\r\n    ScriptFile: Draft.screen.VirtualEventModule.hmi.js\r\n    Source: Draft.Layers.Bottom#Text\r\n";
    fn request(cmd: Value) -> Value {
        json!({"command":cmd,
            "inventory":{"screens":[{"name":"Draft","sourcePath":PATH,"viewPath":VIEW}],
            "sources":[MAIN_PATH,JS_PATH,CALLER,OTHER],"resources":[],"occupied":[],"baseline":[],
            "drafts":[{"sourcePath":PATH,"viewPath":VIEW}]},
            "files":{MAIN_PATH:SOURCE,JS_PATH:"",CALLER:"",OTHER:"const other = 'Draft';"}})
    }
    fn run(mut request: Value) -> Value {
        let selected = change(&request).unwrap();
        if selected["result"].is_null() {
            return selected;
        }
        request["prepared"] = selected["result"].clone();
        change(&request).unwrap()
    }
    #[test]
    fn copy_and_rename_preserve_companions_and_update_package_links() {
        for op in ["copyScreen", "renameScreen"] {
            let result = run(request(json!({"op":op,"screen":"Draft","name":"Edited"})));
            let plan = &result["result"];
            assert_eq!(plan["diagnostics"], json!([]), "{result}");
            assert_eq!(plan["edits"][0]["text"], SOURCE.replace("Draft", "Edited"));
            assert_eq!(plan["edits"][1]["copyFrom"], JS_PATH);
            assert_eq!(
                plan["viewPath"],
                if op == "copyScreen" {
                    "screens/0002.json"
                } else {
                    VIEW
                }
            );
        }
    }

    #[test]
    fn deletion_respects_captured_sources_and_same_device_references() {
        let mut req = request(json!({"op":"deleteScreen","screen":"Draft"}));
        let result = run(req.clone());
        assert_eq!(result["result"]["sources"], json!([CALLER, OTHER]));
        assert_eq!(result["result"]["drafts"], json!([]));
        req["files"][CALLER] = json!("let target='Draft';");
        assert_eq!(run(req.clone())["error"]["code"], "screen_referenced");
        req["inventory"]["drafts"] = json!([]);
        assert_eq!(run(req)["error"]["code"], "protected_screen");
    }

    #[test]
    fn copying_checks_every_object_against_the_new_workspace() {
        let mut req = request(json!({"op":"copyScreen","screen":"Draft","name":"Copy"}));
        req["files"][MAIN_PATH] = json!(
            "#Version: 2.0\nScreens:\n  Draft:\n    ObjectType: HmiScreen\n    Width: 300\n    Height: 200\n    Layers:\n      Main:\n        ObjectType: HmiLayerPart\n        Items:\n          Plate:\n            ObjectType: HmiRectangle\n            Top: 10\n            Left: 700\n            Width: 40\n            Height: 30\n"
        );
        let result = run(req.clone());
        assert_eq!(
            result["result"]["diagnostics"][0]["code"], "workspace_limit",
            "{result}"
        );
        assert_eq!(result["result"]["diagnostics"][0]["screen"], "Copy");
        assert_eq!(result["result"]["edits"], json!([]));
        req["command"]["op"] = json!("renameScreen");
        assert_eq!(run(req)["result"]["diagnostics"], json!([]));
    }

    #[test]
    fn creation_reserves_all_package_suffixes() {
        let mut req = request(json!({"op":"createScreen","name":"New","width":320,"height":240}));
        let result = run(req.clone());
        assert_eq!(
            result["result"]["sourcePath"],
            "Device/Screens/New.screen.hmi.yml"
        );
        req["inventory"]["occupied"] = json!(["source/Device/Screens/New.screen.Extra.hmi.yml"]);
        assert_eq!(run(req)["error"]["code"], "screen_path_exists");
    }
}
