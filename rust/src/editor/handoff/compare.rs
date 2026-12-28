//! Offline readback uses only the newly captured workspace and the immutable
//! reviewed bytes. A match is never inferred from a missing file or failed parse.
use super::*;

const ROLES: [&str; 5] = [
    "source",
    "textLibrary",
    "fontLibrary",
    "eventModule",
    "triggerModule",
];
const SECTIONS: [(&str, &str, &str); 3] = [
    ("screen", "Screens", "Screens"),
    ("script", "Scripts", "ScriptModules"),
    ("tags", "HMI tags", "TagTables"),
];

struct Index<'a> {
    files: BTreeMap<&'a str, &'a [u8]>,
    by_name: BTreeMap<(&'static str, String), BTreeSet<&'a str>>,
    tags: BTreeMap<String, BTreeSet<&'a str>>,
}

fn relative<'a>(path: &'a str, device: &str) -> Option<&'a str> {
    if device == "." {
        Some(path)
    } else {
        path.strip_prefix(device)?.strip_prefix('/')
    }
}

impl<'a> Index<'a> {
    fn new(device: &str, fresh: &'a Workspace) -> Self {
        let mut index = Self {
            files: BTreeMap::new(),
            by_name: BTreeMap::new(),
            tags: BTreeMap::new(),
        };
        let device = normalized(device);
        for (path, bytes, doc) in fresh.readiness_streams() {
            let lower = normalized(path);
            let Some((section, rest)) = relative(&lower, &device).and_then(|p| p.split_once('/'))
            else {
                continue;
            };
            let Some(&(kind, _, group)) = SECTIONS
                .iter()
                .find(|(_, folder, _)| section.eq_ignore_ascii_case(folder))
            else {
                continue;
            };
            if !lower.ends_with(".hmi.yml") && !lower.ends_with(".hmi.js") {
                continue;
            }
            // Index both the declared name and the filename. A second package
            // under a different subfolder must never be silently ignored.
            index.files.insert(path, bytes);
            if kind == "tags" {
                for table in std::iter::once(doc)
                    .chain(doc[group].as_object().into_iter().flat_map(|m| m.values()))
                {
                    for group in ["SimpleTags", "StructureTags", "ArrayTags"] {
                        for tag in table[group].as_object().into_iter().flat_map(|m| m.keys()) {
                            index.tags.entry(normalized(tag)).or_default().insert(path);
                        }
                    }
                }
            }
            for name in doc[group].as_object().into_iter().flat_map(|m| m.keys()) {
                index
                    .by_name
                    .entry((kind, normalized(name)))
                    .or_default()
                    .insert(path);
            }
            let file = rest.rsplit('/').next().unwrap();
            let stem = match kind {
                "screen" => file.split_once(".screen.").map(|v| v.0),
                "tags" => file.strip_suffix(".tagtable.hmi.yml"),
                _ => None,
            }
            .or_else(|| file.strip_suffix(".hmi.yml"))
            .or_else(|| file.strip_suffix(".hmi.js"));
            if let Some(name) = stem {
                index
                    .by_name
                    .entry((kind, name.to_owned()))
                    .or_default()
                    .insert(path);
            }
        }
        index
    }
}

pub(super) fn compare(
    packages: &[Package],
    device: &str,
    fresh: &Workspace,
) -> Result<Vec<String>> {
    ensure!(
        !packages.is_empty() && !device.is_empty(),
        "No reviewed packages or device to compare."
    );
    let mut differences = Vec::new();
    for (path, _, message) in fresh.readiness_issues() {
        differences.push(format!("{path} · {message}"));
    }
    let index = Index::new(device, fresh);
    let mut names = BTreeSet::new();
    for package in packages {
        let name = &package.name;
        let key = (package.kind, normalized(name));
        ensure!(
            names.insert(key.clone()),
            "Duplicate reviewed {} {name}",
            package.kind
        );
        let mut complete = true;
        if let Some(files) = index.by_name.get(&key) {
            for file in files.iter().filter(|p| !package.approved.contains_key(**p)) {
                differences.push(format!(
                    "Unexpected or moved {} file for {name} · {file}",
                    package.kind
                ));
                complete = false;
            }
        }
        let (_, section, _) = SECTIONS
            .iter()
            .find(|(kind, _, _)| *kind == package.kind)
            .context("Unknown reviewed package type.")?;
        let mut bytes = 0usize;
        for (path, approved) in &package.approved {
            ensure!(
                relative(path, device).is_some_and(|s| s.starts_with(&format!("{section}/"))),
                "The reviewed path {path} is outside the selected device or section."
            );
            if let Some(read) = index.files.get(path.as_str()) {
                bytes += approved.len() + read.len();
            } else {
                differences.push(format!("Missing approved file · {path}"));
                complete = false;
            }
        }
        if !complete {
            continue;
        }
        if bytes > 64 * 1024 * 1024 {
            differences.push(format!(
                "Cannot verify {name}. The combined package exceeds 64 MiB."
            ));
            continue;
        }
        let action = match package.kind {
            "screen" => screen(package, &index, &mut differences),
            "tags" => tags(package, &index, &mut differences),
            "script" => script(package, &index, &mut differences),
            _ => unreachable!(),
        };
        if let Err(error) = action {
            differences.push(format!("Cannot verify {} {name} · {error:#}", package.kind));
        }
    }
    Ok(differences)
}

fn source(bytes: &[u8]) -> Result<&str> {
    Ok(std::str::from_utf8(
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes),
    )?)
}

fn primary<'a>(package: &'a Package, suffix: &str) -> Result<&'a str> {
    let file = format!("{}{suffix}", package.name);
    package
        .approved
        .keys()
        .find(|path| path.rsplit('/').next() == Some(file.as_str()))
        .map(String::as_str)
        .context("Missing or incorrectly named approved source.")
}

fn screen(package: &Package, index: &Index<'_>, differences: &mut Vec<String>) -> Result<()> {
    let main = primary(package, SCREEN_SUFFIX)?;
    let mut expected = json!({"sourceStem":package.name});
    let mut actual = expected.clone();
    let mut count = 0;
    for (role, path) in ROLES.into_iter().zip(readiness::package_paths(main)) {
        if let Some(bytes) = package.approved.get(&path) {
            expected[role] = json!(source(bytes)?);
            actual[role] = json!(source(index.files[path.as_str()])?);
            count += 1;
        }
    }
    ensure!(
        count == package.approved.len(),
        "Unexpected approved screen companion."
    );
    let mut request = json!({});
    request["expected"] = expected;
    request["actual"] = actual;
    let result = crate::edits::verify_screen(&request)?;
    let issues = result["differences"]
        .as_array()
        .context("Incomplete screen verification result.")?;
    ensure!(
        result["equal"] == issues.is_empty(),
        "Inconsistent screen verification result."
    );
    if issues.is_empty() {
        ensure!(
            result["screen"] == package.name,
            "The screen identity does not match the reviewed name."
        );
    }
    for issue in issues {
        let path = issue["path"].as_str().unwrap_or("Screen");
        let reason = issue["message"]
            .as_str()
            .unwrap_or("Unresolved screen difference.");
        differences.push(format!("{main} · {path} · {reason}"));
    }
    Ok(())
}

// The only recognized generated JavaScript change is an additional copy
// of this exact comment on its own line at the beginning of the module.
const MARKER: &str = "/*<auto-generated>\n***End of Global definition area***\nChanges to this comment may cause incorrect behavior during document based import.\n</auto-generated>*/";

fn script_text(bytes: &[u8]) -> Result<String> {
    let raw = source(bytes)?.replace("\r\n", "\n").replace('\r', "\n");
    let mut text = raw.trim_end_matches('\n');
    while let Some(rest) = text.strip_prefix(MARKER).and_then(|s| s.strip_prefix('\n'))
        && rest
            .strip_prefix(MARKER)
            .is_some_and(|after| after.is_empty() || after.starts_with('\n'))
    {
        text = rest;
    }
    Ok(text.to_owned())
}

fn script(package: &Package, index: &Index<'_>, differences: &mut Vec<String>) -> Result<()> {
    let metadata = primary(package, ".hmi.yml")?;
    let js = format!("{}.js", metadata.trim_end_matches(".yml"));
    let name = &package.name;
    ensure!(
        package.approved.len() == 2 && package.approved.contains_key(&js),
        "Expected a complete script pair."
    );
    let before = crate::edits::read_source(source(&package.approved[metadata])?)?;
    let after = crate::edits::read_source(source(index.files[metadata])?)?;
    let modules = &before["ScriptModules"];
    ensure!(
        modules.as_object().is_some_and(|m| m.len() == 1)
            && modules[name]["ObjectType"] == "HmiScriptModule"
            && modules[name]["ScriptFile"] == format!("{name}.hmi.js"),
        "Invalid approved script identity."
    );
    if before != after {
        differences.push(format!("Global script metadata changed · {metadata}"));
    }
    if script_text(&package.approved[&js])? != script_text(index.files[js.as_str()])? {
        differences.push(format!("Global JavaScript changed · {js}"));
    }
    Ok(())
}

fn tag_fields(tag: &assets::Tag) -> Result<BTreeMap<&str, String>> {
    ensure!(
        tag.internal(),
        "{} is no longer a simple internal tag.",
        tag.name
    );
    let mut fields = BTreeMap::new();
    for (name, value) in tag.fields.as_object().context("Missing tag fields.")? {
        let raw = value.as_str().context("Expected scalar tag properties.")?;
        let field = match name.as_str() {
            "Connection" | "Address" | "SymbolicAddress" | "PlcTag" if raw.is_empty() => continue,
            "StartValue" => "InitialValue",
            other => other,
        };
        let value = if field == "InitialValue"
            && tag.fields["DataType"] == "Bool"
            && ["true", "false"]
                .iter()
                .any(|b| raw.eq_ignore_ascii_case(b))
        {
            raw.to_ascii_lowercase()
        } else {
            raw.to_owned()
        };
        ensure!(
            fields.insert(field, value).is_none(),
            "Ambiguous initial value for {}.",
            tag.name
        );
    }
    Ok(fields)
}

fn metadata(table: &assets::Table) -> Value {
    let mut value = table.metadata.clone();
    if matches!(
        value["ObjectType"].as_str(),
        Some("TagTable" | "HmiTagTable")
    ) {
        value.as_object_mut().unwrap().shift_remove("ObjectType");
    }
    value
}

fn tags(package: &Package, index: &Index<'_>, differences: &mut Vec<String>) -> Result<()> {
    ensure!(
        package.approved.len() == 1,
        "Expected one approved tag table."
    );
    let (path, approved) = package.approved.first_key_value().unwrap();
    let expected = assets::table(path, approved)?;
    let actual = assets::table(path, index.files[path.as_str()])?;
    ensure!(
        expected.name == package.name && actual.name == package.name && !expected.rows.is_empty(),
        "Invalid tag table identity or empty payload."
    );
    let backup = match (package.action, package.backup.iter().next()) {
        ("create", None) => None,
        ("merge", Some((original, bytes))) if package.backup.len() == 1 => {
            let table = assets::table(original, bytes)?;
            ensure!(
                table.name == package.name,
                "Tag table backup identity changed."
            );
            Some(table)
        }
        _ => bail!("Incomplete tag merge backup."),
    };
    if metadata(&actual) != metadata(backup.as_ref().unwrap_or(&expected)) {
        differences.push(format!("Tag table metadata changed · {path}"));
    }
    for (key, row) in &expected.rows {
        let name = &row.name;
        if index.tags.get(key).is_some_and(|paths| paths.len() > 1) {
            differences.push(format!("Ambiguous tag {name} in multiple tables · {path}"));
        }
        let Some(read) = actual.rows.get(key) else {
            differences.push(format!("Missing approved tag {name} · {path}"));
            continue;
        };
        if read.name != *name || !read.internal() {
            differences.push(format!(
                "Tag identity or connection changed for {name} · {path}"
            ));
            continue;
        }
        let before = tag_fields(row)?;
        let after = tag_fields(read)?;
        for field in before.keys().chain(after.keys()).collect::<BTreeSet<_>>() {
            if before.get(*field) != after.get(*field) {
                differences.push(format!("Tag {name} · {field} changed · {path}"));
            }
        }
    }
    // A merge contains only changed internal rows. Unmentioned rows must
    // still agree with the reviewed target backup, including bound PLC data.
    if let Some(backup) = &backup {
        for (key, row) in &backup.rows {
            if !expected.rows.contains_key(key)
                && !actual.rows.get(key).is_some_and(|other| row.same(other))
            {
                differences.push(format!(
                    "Unapproved change to retained tag {} · {path}",
                    row.name
                ));
            }
        }
    }
    for (key, row) in &actual.rows {
        if !expected.rows.contains_key(key)
            && !backup.as_ref().is_some_and(|t| t.rows.contains_key(key))
        {
            differences.push(format!("Unexpected tag {} · {path}", row.name));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const DEVICE: &str = "Plant/Panel";
    const SCREEN: &str = "Plant/Panel/Screens/Area/Main.screen.hmi.yml";
    const SOURCE: &str = "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Width: 320\n    Height: 240\n    BackColor: White\n";
    const EVENT: &str = "Plant/Panel/Screens/Area/Main.screen.VirtualEventModule.hmi.js";
    const GLOBAL: &str = "Plant/Panel/Scripts/Tools.hmi.yml";
    const MODULE: &str = "Plant/Panel/Scripts/Tools.hmi.js";
    const META: &str = "#Version: 2.0\n#DirectExport\nScriptModules:\n  Tools:\n    ObjectType: HmiScriptModule\n    ScriptFile: Tools.hmi.js\n";
    type Streams = BTreeMap<String, Vec<u8>>;
    fn files(values: &[(&str, &str)]) -> Streams {
        values
            .iter()
            .map(|(path, value)| (path.to_string(), value.as_bytes().to_vec()))
            .collect()
    }
    fn create(kind: &'static str, name: &str, values: &[(&str, &str)]) -> Package {
        Package {
            kind,
            name: name.into(),
            action: "create",
            approved: files(values),
            backup: Streams::new(),
        }
    }
    fn run(package: &Package, streams: Streams) -> Result<String> {
        let workspace = Workspace::from_capture(PathBuf::new(), streams)?;
        Ok(compare(std::slice::from_ref(package), DEVICE, &workspace)?.join("\n"))
    }

    #[test]
    fn exact_identity_is_device_scoped_and_rejects_moved_or_ambiguous_names() -> Result<()> {
        let package = create("screen", "Main", &[(SCREEN, SOURCE)]);
        let other = "Plant/Other/Screens/Area/Main.screen.hmi.yml";
        let result = run(&package, files(&[(SCREEN, SOURCE), (other, SOURCE)]))?;
        assert!(result.is_empty(), "{result}");
        assert!(run(&package, files(&[(other, SOURCE)]))?.contains("Missing"));
        for moved in [
            "Plant/Panel/Screens/Sub/Main.screen.hmi.yml",
            "Plant/Panel/Screens/Area/Other.screen.hmi.yml",
            "Plant/Panel/Screens/Area/main.screen.hmi.yml",
        ] {
            let issues = run(&package, files(&[(SCREEN, SOURCE), (moved, SOURCE)]))?;
            assert!(issues.contains(moved), "{issues}");
        }
        let wrong = SOURCE.replace("Main:", "Different:");
        assert!(run(&package, files(&[(SCREEN, &wrong)]))?.contains("screen name"));
        Ok(())
    }

    #[test]
    fn screen_equivalence_still_requires_the_exact_companions_and_parseable_js() -> Result<()> {
        let with_event = format!(
            "{SOURCE}    EventHandlers:\n      H:\n        EventName: Tapped\n        Script: VirtualEventModule.run\n"
        );
        let body = "export function run(item) { return 1; }";
        let package = create("screen", "Main", &[(SCREEN, &with_event), (EVENT, body)]);
        let normalized = with_event
            .replace("White", "0xFFFFFFFF")
            .replace(".run", ".tap");
        let renamed = body.replace("run", "tap");
        let result = run(&package, files(&[(SCREEN, &normalized), (EVENT, &renamed)]))?;
        assert!(result.is_empty(), "{result}");
        let wrong = with_event.replace("Width: 320", "Width: 640");
        assert!(run(&package, files(&[(SCREEN, &wrong), (EVENT, body)]))?.contains("Width"));
        assert!(run(&package, files(&[(SCREEN, &with_event)]))?.contains(EVENT));
        assert!(
            run(
                &package,
                files(&[(SCREEN, &with_event), (EVENT, "export function () {")])
            )?
            .contains("JavaScript")
        );
        let extra = EVENT.replace("VirtualEvent", "VirtualTrigger");
        assert!(
            run(
                &package,
                files(&[(SCREEN, &with_event), (EVENT, body), (&extra, "")])
            )?
            .contains(&extra)
        );
        Ok(())
    }

    #[test]
    fn global_module_requires_exact_metadata_and_only_removes_repeated_leading_markers()
    -> Result<()> {
        let original = format!("{MARKER}\nexport function read() {{ return 17; }}\n");
        let package = create("script", "Tools", &[(GLOBAL, META), (MODULE, &original)]);
        let repeated = format!("\u{feff}{MARKER}\n{original}").replace('\n', "\r\n");
        let meta = META.replace("#DirectExport", "# new export");
        assert!(run(&package, files(&[(GLOBAL, &meta), (MODULE, &repeated)]))?.is_empty());
        for body in [
            format!("{original}{MARKER}"),
            original.replace("17", "18"),
            repeated.replacen("Global definition", "global definition", 1),
        ] {
            let report = run(&package, files(&[(GLOBAL, META), (MODULE, &body)]))?;
            assert!(
                report.contains("JavaScript") && !report.contains("return"),
                "{report}"
            );
        }
        let wrong = META.replace("Tools.hmi.js", "Other.hmi.js");
        assert!(
            run(&package, files(&[(GLOBAL, &wrong), (MODULE, &original)]))?.contains("metadata")
        );
        assert!(run(&package, files(&[(GLOBAL, META)]))?.contains(MODULE));
        Ok(())
    }

    #[test]
    fn approved_partial_tags_merge_with_reviewed_target_and_preserve_unmentioned_plc_rows()
    -> Result<()> {
        let path = "Plant/Panel/HMI tags/Local.tagtable.hmi.yml";
        let header =
            "#Version: 2.0\nTagTables:\n  Local:\n    ObjectType: TagTable\n    SimpleTags:\n";
        let local = "      Ready:\n        ObjectType: HmiSimpleTag\n        DataType: Bool\n        InitialValue: True\n";
        let plc = "      Input:\n        ObjectType: HmiSimpleTag\n        DataType: Int\n        Connection: PLC\n        Address: DB1\n";
        let approved = format!("{header}{local}");
        let previous = format!("{header}{plc}");
        let mut package = create("tags", "Local", &[(path, &approved)]);
        package.action = "merge";
        package.backup = files(&[(path, &previous)]);
        let fresh = format!("{approved}{plc}").replace(
            "InitialValue: True",
            "StartValue: true\n        Connection: ''",
        );
        let issues = run(&package, files(&[(path, &fresh)]))?;
        assert!(issues.is_empty(), "{issues}");
        for (replacement, fragment) in [
            (fresh.replace("true", "false"), "InitialValue"),
            (fresh.replace("DB1", "DB2"), "retained tag Input"),
            (fresh.replace("Ready:", "ready:"), "identity"),
            (
                fresh.replace("Connection: ''", "Connection: PLC"),
                "identity",
            ),
            (
                fresh.replace(
                    "StartValue: true",
                    "StartValue: true\n        InitialValue: true",
                ),
                "Ambiguous",
            ),
            (
                fresh.replace("DataType: Bool", "DataType: Bool\n        Comment: changed"),
                "Comment",
            ),
            (fresh.replace("Input:", "Added:"), "Unexpected tag Added"),
            (approved.clone(), "retained tag Input"),
        ] {
            let issues = run(&package, files(&[(path, &replacement)]))?;
            assert!(issues.contains(fragment), "{issues}");
        }
        let other = "Plant/Panel/HMI tags/Other.hmi.yml";
        assert!(
            run(
                &package,
                files(&[(path, &fresh), (other, &fresh.replace("Local:", "Other:"))])
            )?
            .contains("Ambiguous tag Ready")
        );
        Ok(())
    }
}
