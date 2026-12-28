//! A rendered value alone never authorizes input. Resolve a unique direct
//! binding at this placement and check the captured declaration separately.
use super::*;
use deifinu::render::{Hit, plate_restricted, plate_start};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Target {
    pub name: String,
    pub kind: String,
}

impl Target {
    pub(crate) fn coerce(&self, value: &Value) -> Option<Value> {
        if matches!(self.kind.to_ascii_lowercase().as_str(), "char" | "wchar")
            && value.as_str()?.encode_utf16().count() != 1
        {
            return None;
        }
        scope::coerce(&self.kind, value)
    }
}

fn one<T>(mut matches: impl Iterator<Item = T>) -> Option<T> {
    let candidate = matches.next()?;
    matches.next().is_none().then_some(candidate)
}

fn flag(value: &Value, default: bool) -> Option<bool> {
    if value.is_null() {
        Some(default)
    } else {
        scope::coerce("Bool", value)?.as_bool()
    }
}

fn allowed(props: &Value) -> bool {
    ["Authorization", "authorization"]
        .iter()
        .all(|key| props[*key].is_null() || props[*key] == "None")
        && ["ReadOnly", "readOnly", "isArray", "IsArray"]
            .iter()
            .all(|key| flag(&props[*key], false) == Some(false))
}

// Explicitly typed export keys are aliases, never a second source of truth.
fn field<'a>(props: &'a Value, key: &str) -> Option<&'a Value> {
    let mut fields = props.as_object()?.iter().filter(|(k, _)| {
        k.as_str() == key || k.split_once(" AS ").is_some_and(|(name, _)| name == key)
    });
    let value = fields.next().map_or(&Value::Null, |(_, v)| v);
    fields.next().is_none().then_some(value)
}

fn input_mode(props: &Value) -> Option<()> {
    let mode = field(props, "IOFieldType")?;
    let input = match mode {
        // Screen and compiled IO fields default to InputOutput.
        Value::Null => true,
        Value::String(s) => matches!(
            s.trim().rsplit('.').next()?.to_ascii_lowercase().as_str(),
            "1" | "2" | "input" | "inout" | "inputoutput"
        ),
        _ => mode == 1 || mode == 2,
    };
    input.then_some(())
}

fn target(name: &str, kind: &str, limit: &Value, current: &Value) -> Option<Target> {
    if name.is_empty()
        || name.trim() != name
        || name.starts_with('@')
        || name.chars().any(char::is_control)
    {
        return None;
    }
    let kind = if kind.to_ascii_lowercase().starts_with("chromdatatype_") {
        &kind["chromdatatype_".len()..]
    } else {
        kind
    };
    let kind =
        if matches!(kind.to_ascii_lowercase().as_str(), "string" | "wstring") && !limit.is_null() {
            let n = limit.as_u64().or_else(|| text(limit).parse().ok())?;
            format!("{kind}[{n}]")
        } else {
            kind.to_owned()
        };
    // Empty Char is the implicit initial state. Explicit writes need one unit.
    scope::coerce(&kind, current)?;
    Some(Target {
        name: name.into(),
        kind,
    })
}

fn bound_tag<'a>(dynamics: &'a Value, property: &str, definitions: &Value) -> Option<&'a str> {
    let targets = |s: &str| s.trim_start_matches('.').eq_ignore_ascii_case(property);
    let (key, binding) = one(dynamics
        .as_object()?
        .iter()
        .filter(|(key, b)| targets(key) || targets(text(&b["Property"]))))?;
    let explicit = &binding["Property"];
    let key = if explicit.is_null() {
        key.as_str()
    } else {
        explicit.as_str()?
    };
    if key.strip_prefix('.').unwrap_or(key) != property
        || binding["ObjectType"] != "HmiTagDynamic"
        || !field(binding, "Direction")?
            .as_str()?
            .eq_ignore_ascii_case("biDirectional")
        || !deifinu::render::identity_converter(field(binding, "ValueConverter")?, definitions)
        || flag(field(binding, "Indirect")?, false)?
        || flag(field(binding, "AffectsCurrentQuality")?, false)?
        || !flag(field(binding, "TwoWay")?, true)?
        || !allowed(binding)
    {
        return None;
    }
    // The screen renderer reads the exact Tag key. A typed alias alone
    // must not authorize a write when the displayed value is only a literal.
    field(binding, "Tag")?;
    binding["Tag"].as_str()
}

fn tag_declaration<'a>(doc: &'a Document, device: &str, name: &str) -> Option<&'a Value> {
    // The simulator uses flat names. An identically named declaration on
    // another device can shadow this one in the store, so reject both.
    let mut candidate = None;
    for (path, yaml) in &doc.libraries {
        for table in yaml["TagTables"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.values())
        {
            for group in ["SimpleTags", "ArrayTags", "StructureTags"] {
                let Some(rows) = table[group].as_object() else {
                    continue;
                };
                for (key, tag) in rows
                    .iter()
                    .filter(|(key, _)| key.eq_ignore_ascii_case(name))
                {
                    if key != name
                        || group != "SimpleTags"
                        || candidate.is_some()
                        || catalog::device(path, "hmi tags")? != device
                        || !allowed(table)
                        || !allowed(tag)
                        || (!tag["ObjectType"].is_null() && tag["ObjectType"] != "HmiSimpleTag")
                    {
                        return None;
                    }
                    candidate = Some(tag);
                }
            }
        }
    }
    candidate
}

impl Desk {
    fn input_hit(&self, address: &Address) -> Option<&Hit> {
        if self.using_preview()
            || self.view.previewing
            || self.scene_dirty
            || self.scene.screens.get(&[][..]) != Some(&self.screen)
            || self
                .scripts
                .active
                .as_ref()
                .is_some_and(|s| s.leaving.is_some())
        {
            return None;
        }
        let hit = self.scene.find(address)?;
        let mut item = hit;
        loop {
            let p = &item.properties;
            if !item.operable
                || !allowed(p)
                || !flag(&p["Enabled"], true)?
                || !flag(&p["Visible"], true)?
            {
                return None;
            }
            let Some(parent) = &item.parent else { break };
            item = self.scene.find(parent)?;
        }
        Some(hit)
    }

    /// The caller commits to a device tag only after resolving this address
    /// again. A faceplate route must never fall back to the device store.
    pub(crate) fn writable(&self, address: &Address) -> Option<Target> {
        let hit = self.input_hit(address)?;
        let property = match hit.kind.as_str() {
            "HmiIOField" | "HmiSymbolicIOField" => {
                input_mode(&hit.properties)?;
                "ProcessValue"
            }
            "HmiToggleSwitch" => "IsAlternateState",
            _ => return None,
        };
        let index = *self.scene.screens.get(&address.route)?;
        let screen = self.doc.screens.get(index)?;
        let device = catalog::device(text(&screen["sourcePath"]), "screens")?;
        if catalog::device(
            text(&self.doc.screens.get(self.screen)?["sourcePath"]),
            "screens",
        )? != device
            || address
                .route
                .last()
                .is_some_and(|step| screen["sourcePath"] != step.target_path)
        {
            return None;
        }
        let node = plate::owner(screen, &address.id)?;
        if node["objectType"] != hit.kind {
            return None;
        }
        let name = bound_tag(
            &node["properties"]["Dynamics"],
            property,
            &screen["root"]["properties"]["ValueConverters"],
        )?;
        let tag = tag_declaration(&self.doc, &device, name)?;
        let kind = tag["DataType"].as_str()?;
        if let Some(session) = &self.scripts.active
            && (session.windows.get(&address.route) != Some(&index)
                || session.types.get(name)? != kind)
        {
            return None;
        }
        let current = self.tags.get(name)?;
        let result = target(name, kind, &tag["MaxLength"], current)?;
        if hit.properties.get(property)? != current
            || (property == "IsAlternateState"
                && (!result.kind.eq_ignore_ascii_case("bool") || !current.is_boolean()))
        {
            return None;
        }
        Some(result)
    }

    /// Compiled IO can edit only an explicitly direct, private scalar of
    /// this exact instance. Compiled bidirectional and quality propagation
    /// have no supported write semantics.
    pub(crate) fn writable_local(&self, address: &Address) -> Option<Target> {
        self.private_input(address).map(|(target, _)| target)
    }

    fn private_input(&self, address: &Address) -> Option<(Target, Value)> {
        let hit = self.input_hit(address)?;
        if !matches!(hit.kind.as_str(), "HmiIOField" | "HmiSymbolicIOField")
            || self.scripts.popup.is_some()
        {
            return None;
        }
        input_mode(&hit.properties)?;
        let def = self
            .doc
            .definitions
            .get(&address.route.last()?.target_path)?;
        let item = one(array(&def["screenItems"])
            .iter()
            .filter(|item| plate::element(item).as_deref() == Some(&address.id)))?;
        let binding = &item["dynamics"]["ProcessValue"];
        let link = &binding["tagDynamic"];
        let name = link["tag"]["name"].as_str()?;
        if item["type"] != hit.kind
            || plate_restricted(def, item)
            || binding["dynamicType"] != "TagDynamic"
            || !binding["valueConverter"].is_null()
            || link["isDirect"] != true
            || !link["direction"].is_null()
            || !link["tag"]["idRef"].is_null()
            || flag(&link["affectsCurrentQuality"], false)?
            || !flag(&link["twoWay"], true)?
            || array(&def["interface"])
                .iter()
                .any(|port| port["localTagName"] == name)
        {
            return None;
        }
        let tag = one(array(&def["localTags"])
            .iter()
            .filter(|v| v["name"] == name))?;
        if !allowed(tag) {
            return None;
        }
        let (record, kinds) = scenario::placement(&self.doc, self.screen, &address.route).ok()?;
        let initial = plate_start(tag);
        let value = self
            .scripts
            .overlays
            .locals
            .get(&address.route)
            .and_then(|v| v.get(name))
            .unwrap_or(&initial);
        if &hit.properties["ProcessValue"] != value {
            return None;
        }
        Some((
            target(name, kinds.get(name)?, &tag["maxLength"], value)?,
            record,
        ))
    }

    pub(crate) fn set_private_input(
        &mut self,
        address: &Address,
        name: &str,
        value: Value,
    ) -> Result<()> {
        let (target, mut record) = self
            .private_input(address)
            .context("This local field is no longer writable")?;
        ensure!(name == target.name, "The field binding changed");
        let value = target.coerce(&value).context("Invalid local input")?;
        let mut records = self.scripts.instance_records.clone();
        if let Some(old) = records
            .iter_mut()
            .find(|r| r["rootScreen"] == record["rootScreen"] && r["route"] == record["route"])
        {
            ensure!(
                old["contentHashes"] == record["contentHashes"],
                "The faceplate input changed"
            );
            old["values"][name] = value.clone();
        } else {
            record["values"][name] = value.clone();
            records.push(record);
        }
        // Validate the combined record set before touching any runtime values.
        // load_instances updates only authored inputs, preserving script output.
        self.scripts.load_instances(
            &self.doc,
            self.screen,
            &json!({"schemaVersion":"0.5","instances":records}),
        )?;
        self.scripts
            .overlays
            .locals
            .entry(address.route.clone())
            .or_default()
            .insert(name.into(), value);
        if let Some(session) = &mut self.scripts.active {
            session
                .local_inputs
                .entry(address.route.clone())
                .or_default()
                .insert(name.into());
            let tag = Address {
                route: address.route.clone(),
                id: name.into(),
            };
            if let Err(e) = session.changed_local(&tag, 0, None) {
                self.script_failure(e);
            }
        }
        self.invalidate();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::demo;
    use super::*;

    const TABLE: &str = "source/Simulator/HMI tags/Demo.hmi.yml";
    const PLATE: &str = "faceplates/BitToggle/1.0/definition.json";

    fn setpoint(desk: &mut Desk) -> &mut Value {
        desk.doc.screens[0]["root"]["children"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|item| item["id"] == "setpoint")
            .unwrap()
    }

    fn root() -> Address {
        Address {
            route: vec![],
            id: "setpoint".to_owned(),
        }
    }

    fn refresh(desk: &mut Desk) {
        desk.invalidate();
        desk.refresh_scene().unwrap();
    }

    #[test]
    fn only_a_verified_empty_editor_converter_is_an_identity() {
        let mut desk = demo();
        setpoint(&mut desk)["properties"]["Dynamics"]["ProcessValue"]["ValueConverter"] =
            json!("Identity");
        refresh(&mut desk);
        assert!(desk.writable(&root()).is_none());
        desk.doc.screens[0]["root"]["properties"]["ValueConverters"] =
            json!({"Identity":{"ObjectType":"HmiValueConverter","ConditionType":"Undefined"}});
        desk.set_tag("Setpoint".into(), json!(51));
        refresh(&mut desk);
        assert_eq!(
            desk.scene.find(&root()).unwrap().properties["ProcessValue"],
            51
        );
        assert_eq!(desk.writable(&root()).unwrap().name, "Setpoint");
        for key in ["Expression", "Default", "Entries"] {
            let entry =
                &mut desk.doc.screens[0]["root"]["properties"]["ValueConverters"]["Identity"];
            entry[key] = json!({});
            refresh(&mut desk);
            assert!(desk.writable(&root()).is_none());
            desk.doc.screens[0]["root"]["properties"]["ValueConverters"]["Identity"]
                .as_object_mut()
                .unwrap()
                .remove(key);
        }
    }

    #[test]
    fn direct_fields_require_the_exact_resolved_tag_and_input_mode() {
        let mut desk = demo();
        let addr = root();
        refresh(&mut desk);
        let input = desk.writable(&addr).unwrap();
        assert_eq!(
            (input.name.as_str(), input.kind.as_str()),
            ("Setpoint", "Int")
        );
        assert_eq!(input.coerce(&json!("-32768")), Some(json!(-32768)));
        assert_eq!(input.coerce(&json!("32768")), None);
        let original = setpoint(&mut desk).clone();
        for (key, value) in [
            ("Property", json!("Visible")),
            ("Tag", json!("setpoint")),
            ("Direction", json!("toTag")),
            ("Direction", json!("fromTag")),
            ("Direction", Value::Null),
            ("Indirect", json!(true)),
            ("Indirect", json!("yes")),
            ("ValueConverter", json!({})),
            ("ObjectType", json!("HmiScriptDynamic")),
            ("AffectsCurrentQuality", json!(true)),
        ] {
            let item = setpoint(&mut desk);
            item.clone_from(&original);
            item["properties"]["Dynamics"]["ProcessValue"][key] = value;
            refresh(&mut desk);
            assert!(desk.writable(&addr).is_none(), "{key}");
        }
        let item = setpoint(&mut desk);
        item.clone_from(&original);
        item["properties"]["Dynamics"]["second"] =
            json!({"Property":".ProcessValue","Tag":"Setpoint"});
        refresh(&mut desk);
        assert!(desk.writable(&addr).is_none());
        for mode in [json!("Output"), json!("0"), json!(false), json!("invalid")] {
            let item = setpoint(&mut desk);
            item.clone_from(&original);
            item["properties"]["IOFieldType"] = mode;
            refresh(&mut desk);
            assert!(desk.writable(&addr).is_none());
        }
        for mode in [
            json!("Input"),
            json!("HmiIOFieldType.InOut"),
            json!(1),
            json!(2),
            Value::Null,
        ] {
            let item = setpoint(&mut desk);
            item["objectType"] = json!("HmiSymbolicIOField");
            item["properties"]["IOFieldType"] = mode;
            refresh(&mut desk);
            assert_eq!(desk.writable(&addr).as_ref(), Some(&input));
        }
        desk.invalidate();
        assert!(desk.writable(&addr).is_none());
    }

    #[test]
    fn toggle_requires_a_boolean_and_the_declaration_must_be_unique_and_writable() {
        let mut desk = demo();
        let addr = root();
        let item = setpoint(&mut desk);
        item["objectType"] = json!("HmiToggleSwitch");
        item["properties"]["Dynamics"] = json!({"IsAlternateState":{
            "ObjectType":"HmiTagDynamic", "Tag":"Setpoint", "Direction":"biDirectional"
        }});
        refresh(&mut desk);
        assert!(desk.writable(&addr).is_none());
        setpoint(&mut desk)["properties"]["Dynamics"]["IsAlternateState"]["Tag"] = json!("Pressed");
        refresh(&mut desk);
        let toggle = desk.writable(&addr).unwrap();
        assert_eq!(toggle.name, "Pressed");
        assert_eq!(toggle.coerce(&json!("1")), Some(json!(true)));
        assert_eq!(toggle.coerce(&json!("2")), None);
        for (property, denied) in [
            ("ReadOnly", json!("1")),
            ("Authorization", json!("Operator")),
            ("IsArray", json!(true)),
        ] {
            desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"]["SimpleTags"]["Pressed"]
                [property] = denied;
            assert!(desk.writable(&addr).is_none(), "{property}");
            desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"]["SimpleTags"]["Pressed"]
                [property] = Value::Null;
        }
        let foreign = "source/Other/HMI tags/Other.hmi.yml";
        desk.doc.libraries.insert(
            foreign.to_owned(),
            json!({"TagTables":{"Other":{"SimpleTags":{"Pressed":{"DataType":"Bool"}}}}}),
        );
        assert!(desk.writable(&addr).is_none());
        desk.doc.libraries.remove(TABLE);
        assert!(desk.writable(&addr).is_none());
    }

    #[test]
    fn window_input_requires_current_mounted_route_and_unrestricted_ancestors() {
        let mut desk = demo();
        let field = setpoint(&mut desk).clone();
        let child = desk.doc.screen("WindowControls").unwrap();
        desk.doc.screens[child]["root"]["children"]
            .as_array_mut()
            .unwrap()
            .push(field);
        refresh(&mut desk);
        let addr = desk
            .scene
            .items
            .iter()
            .find(|h| h.address.id == "setpoint" && !h.address.route.is_empty())
            .unwrap()
            .address
            .clone();
        assert_eq!(desk.writable(&addr), desk.writable(&root()));
        assert!(desk.writable(&addr).is_some());
        let mut session = Session::default();
        session.types.insert("Setpoint".into(), "Int".into());
        desk.scripts.active = Some(session);
        assert!(desk.writable(&addr).is_none());
        desk.scripts
            .active
            .as_mut()
            .unwrap()
            .windows
            .insert(addr.route.clone(), child);
        assert!(desk.writable(&addr).is_some());
        desk.scripts.active = None;
        for (key, value) in [
            ("Authorization", json!("Admin")),
            ("Enabled", json!(false)),
            ("Visible", json!("False")),
        ] {
            desk.doc.screens[child]["root"]["properties"][key] = value;
            refresh(&mut desk);
            assert!(desk.writable(&addr).is_none(), "{key}");
            assert!(desk.writable(&root()).is_some());
            desk.doc.screens[child]["root"]["properties"][key] = Value::Null;
        }
    }

    #[test]
    fn input_limits_preserve_wide_integers_and_declared_string_lengths() {
        let wide = target("Wide", "ChromDataType_ULInt", &Value::Null, &json!(0)).unwrap();
        let max = json!(u64::MAX.to_string());
        assert_eq!(wide.coerce(&max), Some(max));
        assert_eq!(wide.coerce(&json!(u64::MAX)), None);
        let label = target("Name", "WString", &json!("2"), &json!("")).unwrap();
        assert_eq!(label.coerce(&json!("ab")), Some(json!("ab")));
        assert!(label.coerce(&json!("abc")).is_none());
        assert!(label.coerce(&json!(true)).is_none());
        assert!(target("@UserName", "String", &Value::Null, &json!("Operator")).is_none());
    }

    fn private_fields() -> (Desk, Address, Address) {
        let mut desk = demo();
        let def = desk.doc.definitions.get_mut(PLATE).unwrap();
        def["localTags"].as_array_mut().unwrap().extend([
            json!({"name":"Private","dataType":"Int","startValue":"8"}),
            json!({"name":"Unrelated","dataType":"Int"}),
        ]);
        let item = &mut def["screenItems"][0];
        item["type"] = json!("HmiIOField");
        item["properties"]["IOFieldType"] = json!("InputOutput");
        item["dynamics"] = json!({"ProcessValue":{"dynamicType":"TagDynamic",
            "tagDynamic":{"tag":{"name":"Private"}, "isDirect":true}}});
        desk.doc
            .files
            .insert(PLATE.to_owned(), serde_json::to_vec(def).unwrap());
        refresh(&mut desk);
        let left = desk.scene.hit(110., 20.).unwrap().address.clone();
        let right = desk.scene.hit(330., 20.).unwrap().address.clone();
        (desk, left, right)
    }

    #[test]
    fn private_input_preserves_script_outputs_and_triggers_only_its_own_placement() -> Result<()> {
        let (mut desk, left, right) = private_fields();
        assert!(desk.writable(&left).is_none());
        assert_eq!(desk.writable_local(&left).unwrap().name, "Private");
        assert!(desk.set_private_input(&left, "Bits", json!(3)).is_err());
        assert!(
            desk.set_private_input(&left, "Private", json!(40000))
                .is_err()
        );
        assert!(desk.scripts.scenario_instances().is_empty());
        desk.set_private_input(&right, "Private", json!(45))?;
        desk.scripts
            .overlays
            .locals
            .entry(left.route.clone())
            .or_default()
            .insert("Unrelated".into(), json!(99));
        let mut session = Session::default();
        for (i, field) in [&left, &right].into_iter().enumerate() {
            session.local_reads.entry(i).or_default().insert(
                Address {
                    route: field.route.clone(),
                    id: "Private".into(),
                },
                "Private".into(),
            );
        }
        desk.scripts.active = Some(session);
        refresh(&mut desk);
        desk.set_private_input(&left, "Private", json!("0"))?;
        let session = desk.scripts.active.as_ref().unwrap();
        assert_eq!(session.queue.len(), 1);
        assert_eq!(session.queue[0].index, 0);
        assert!(session.local_inputs[&left.route].contains("Private"));
        assert_eq!(desk.scripts.overlays.locals[&left.route]["Private"], 0);
        assert_eq!(desk.scripts.overlays.locals[&left.route]["Unrelated"], 99);
        assert_eq!(desk.scripts.overlays.locals[&right.route]["Private"], 45);
        assert!(!desk.tags.contains_key("Private"));
        let saved = &desk.scripts.instance_inputs[&desk.screen];
        assert_eq!(saved[&right.route]["Private"], 45);
        assert_eq!(saved[&left.route]["Private"], 0);
        assert!(!saved[&left.route].contains_key("Unrelated"));
        Ok(())
    }

    #[test]
    fn compiled_bound_toggle_never_uses_an_unbound_local_override() {
        let (mut desk, addr, _) = private_fields();
        let item = &mut desk.doc.definitions.get_mut(PLATE).unwrap()["screenItems"][0];
        item["type"] = json!("HmiToggleSwitch");
        item["dynamics"] = json!({"IsAlternateState":{"dynamicType":"TagDynamic",
            "tagDynamic":{"tag":{"name":"Bits"}, "isDirect":true, "direction":"biDirectional"}}});
        desk.scripts.operator.manual = true;
        refresh(&mut desk);
        let hit = desk.scene.find(&addr).unwrap();
        assert!(hit.operable);
        assert_eq!(
            hit.properties["Dynamics"]["IsAlternateState"]["dynamicType"],
            "TagDynamic"
        );
        assert!(desk.writable(&addr).is_none());
        assert!(desk.writable_local(&addr).is_none());
        let before = desk.tags.clone();
        desk.activate_control(&addr, None);
        assert_eq!(desk.tags, before);
        assert!(!desk.scripts.overlays.properties.contains_key(&addr));
    }

    #[test]
    fn compiled_links_quality_and_bidirectional_declarations_remain_read_only() {
        let (mut desk, addr, _) = private_fields();
        for (key, value) in [
            ("direction", json!("biDirectional")),
            ("isDirect", json!(false)),
            ("affectsCurrentQuality", json!(true)),
            ("twoWay", json!(false)),
            ("tag", json!({"name":"Bits"})),
        ] {
            let link = &mut desk.doc.definitions.get_mut(PLATE).unwrap()["screenItems"][0]["dynamics"]
                ["ProcessValue"]["tagDynamic"];
            let old = link[key].take();
            link[key] = value;
            refresh(&mut desk);
            assert!(desk.writable_local(&addr).is_none(), "{key}");
            desk.doc.definitions.get_mut(PLATE).unwrap()["screenItems"][0]["dynamics"]["ProcessValue"]
                ["tagDynamic"][key] = old;
        }
    }
}
