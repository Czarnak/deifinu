use super::*;
use crate::ordinal_path_key;

fn tags(name: &str, export_name: &str, data: &Value, result: &mut Vec<Value>) {
    let scalar = |key: &str| data[key].as_str();
    result.push(json!({"name":name,"exportName":export_name,
        "objectType":scalar("ObjectType"),"dataType":scalar("DataType").or_else(||scalar("StructureType")),
        "startValue":scalar("InitialValue").or_else(||scalar("StartValue")),
        "address":scalar("Address"),"symbolicAddress":scalar("SymbolicAddress"),
        "plcTag":scalar("PlcTag"),"connection":scalar("Connection")}));

    // Native .Member entries replace a matching Members entry in place.
    // Additional native entries follow in declaration order, even for arrays.
    let members = &data["Members"];
    let declared = entries(members).map(|(key, item)| {
        let native = data.get(format!(".{key}")).filter(|v| v.is_object());
        (key.as_str(), native.unwrap_or(item))
    });
    let extra = entries(data).filter_map(|(key, item)| {
        let member = key.strip_prefix('.')?;
        (!member.is_empty() && !members[member].is_object()).then_some((member, item))
    });
    let is_array = scalar("ObjectType").is_some_and(|s| s.contains("Array"));
    for (member, row) in declared.chain(extra) {
        let child = if is_array && member.bytes().all(|b| b.is_ascii_digit()) {
            format!("{name}[{member}]")
        } else {
            format!("{name}.{member}")
        };
        tags(&child, &format!("{export_name}.{member}"), row, result);
    }
}

impl Project {
    pub(in crate::editor) fn resource_inventory(
        &self,
        screen: Option<&Screen>,
        pending: &Changes,
        mut structures: Option<&mut BTreeMap<String, Value>>,
    ) -> Result<(Vec<Value>, Vec<Value>)> {
        let selected = screen
            .and_then(|s| device(&s.source_path, "Screens"))
            .map(ordinal_path_key);
        let include = |path: Option<&str>| {
            screen.is_none()
                || selected
                    .as_ref()
                    .zip(path)
                    .is_some_and(|(a, b)| *a == ordinal_path_key(b))
        };
        let manifest;
        let contents = if let Some(Some(bytes)) = pending.get(MANIFEST) {
            manifest = serde_json::from_str::<Value>(text(bytes)?)?;
            &manifest["contents"]
        } else {
            &self.manifest()["contents"]
        };
        let paths: BTreeSet<_> = self
            .files()
            .keys()
            .filter(|path| !pending.contains_key(*path))
            .chain(
                pending
                    .iter()
                    .filter_map(|(path, bytes)| bytes.as_ref().map(|_| path)),
            )
            .filter_map(|path| path.strip_prefix("source/"))
            .collect();
        let mut retained = BTreeSet::new();
        if contents.get("resources").is_some() {
            for path in crate::editor::bundle::list(contents, "resources")? {
                if let Some(source) = path.strip_prefix("source/") {
                    ensure!(
                        !matches!(pending.get(path), Some(None)),
                        "Resource '{path}' is marked for removal."
                    );
                    ensure!(paths.contains(source), "Missing project file '{path}'.");
                    retained.insert(source);
                }
            }
        }
        let modules: BTreeMap<_, _> = retained
            .iter()
            .copied()
            .filter(|path| path.to_ascii_lowercase().ends_with(".hmi.js"))
            .map(|path| (ordinal_path_key(path), path))
            .collect();
        let mut tables = Vec::new();
        let mut scripts = Vec::new();
        let mut structure_events = 2_000_000;
        crate::vci::Workspace::project_resources(
            paths.into_iter(),
            |source| {
                let path = format!("source/{source}");
                match pending.get(&path) {
                    Some(Some(data)) => Ok(data.clone()),
                    _ => self.read(&path),
                }
            },
            |source, bytes, doc| {
                if !retained.contains(source) {
                    return Ok(());
                }
                // Structured binding validation uses typed YAML properties,
                // unlike the CLI inventory's literal scalar strings.
                if let Some(documents) = structures.as_deref_mut()
                    && source.to_ascii_lowercase().ends_with(".hmi.yml")
                {
                    let typed = if doc.is_object() {
                        let yaml =
                            crate::vci::decode_text(bytes).context("Invalid resource encoding.")?;
                        crate::projection::parse(&yaml, &mut structure_events)?
                    } else {
                        Value::Null
                    };
                    documents.insert(format!("source/{source}"), typed);
                }
                if doc["TagTables"].is_object() {
                    let scope = device(source, "HMI tags");
                    if include(scope) {
                        for (name, table) in entries(&doc["TagTables"]) {
                            let mut children = Vec::new();
                            for group in ["SimpleTags", "StructureTags", "ArrayTags"] {
                                for (tag, record) in entries(&table[group]) {
                                    tags(tag, tag, record, &mut children);
                                }
                            }
                            tables.push(json!({"name":name,"sourcePath":source,
                                "devicePath":scope,"tags":children}));
                        }
                    }
                } else if doc["ScriptModules"].is_object()
                    && source.to_ascii_lowercase().ends_with(".hmi.yml")
                {
                    let scope = device(source, "Scripts");
                    if include(scope) {
                        let pair = format!("{}.hmi.js", &source[..source.len() - ".hmi.yml".len()]);
                        let module = modules.get(&ordinal_path_key(&pair));
                        for (name, item) in entries(&doc["ScriptModules"]) {
                            scripts
                                .push(json!({"name":name,"sourcePath":source,"devicePath":scope,
                                "modulePath":module,"scriptFile":item["ScriptFile"].as_str()}));
                        }
                    }
                }
                Ok(())
            },
        )?;
        Ok((tables, scripts))
    }
}
