//! Faceplate tags and items are scoped to a placement. A device tag can
//! enter the script snapshot only through a chain of declared tag inputs.
//! A local tag always stays with the placement that declared it.
use super::{
    catalog::Binding,
    interface,
    protocol::{Call, Values},
    scope,
};
use crate::Desk;
use anyhow::{Context, Result, ensure};
use deifinu::bundle::{Document, array};
pub(super) use deifinu::render::plate_scalar_type as scalar_type;
use deifinu::render::{
    Address, Route, Simulation, blocked_plate_items, child_definition, plate_alias,
    plate_restricted, plate_start, plate_values, text,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

mod properties;

pub(super) fn element(item: &Value) -> Option<String> {
    match &item["elementId"] {
        Value::String(s) if usable(s) => Some(s.clone()),
        Value::Number(n) if n.is_i64() => Some(n.to_string()),
        _ => None,
    }
}

fn usable(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 1024
        && name.trim() == name
        && !name.chars().any(char::is_control)
}
fn local_name(name: &str) -> bool {
    usable(name) && !name.starts_with('@')
}

#[derive(Default)]
pub(super) struct Links {
    pub aliases: BTreeMap<String, String>,
    // Relative owner route length and local tag declaration index.
    pub locals: BTreeMap<String, (usize, usize)>,
}

impl Links {
    pub(super) fn read(
        def: &Value,
        container: &Value,
        parent: Option<&Links>,
        depth: usize,
    ) -> Option<Self> {
        let mut result = Self::default();
        let mut declared = BTreeSet::new();
        let mut ports = BTreeSet::new();
        for input in array(&def["interface"]) {
            let Some(name) = input["localTagName"].as_str() else {
                continue;
            };
            let port = input["name"].as_str()?;
            if !local_name(name) || !usable(port) || !declared.insert(name) || !ports.insert(port) {
                return None;
            }
            let Some(target) = plate_alias(container, input)? else {
                continue;
            };
            if let Some(parent) = parent {
                if let Some(owner) = parent.locals.get(target) {
                    result.locals.insert(name.into(), *owner);
                } else {
                    // A missing upstream port must not fall through to a
                    // same-named device tag or to a child default.
                    result
                        .aliases
                        .insert(name.into(), parent.aliases.get(target)?.clone());
                }
            } else {
                result.aliases.insert(name.into(), target.to_owned());
            }
        }
        let mut seen = BTreeSet::new();
        for (index, tag) in array(&def["localTags"]).iter().enumerate() {
            let name = tag["name"].as_str().filter(|s| local_name(s))?;
            if !seen.insert(name) {
                return None;
            }
            if scalar_type(tag).is_none() {
                result.aliases.remove(name);
                result.locals.remove(name);
            } else if !result.aliases.contains_key(name) && !result.locals.contains_key(name) {
                result.locals.insert(name.into(), (depth, index));
            }
        }
        // An interface property alone is not a declaration of a writable tag.
        result
            .aliases
            .retain(|name, _| seen.contains(name.as_str()));
        result.locals.retain(|name, _| seen.contains(name.as_str()));
        Some(result)
    }
}

pub(super) fn local(
    doc: &Document,
    b: &Binding,
    name: &str,
) -> Option<(Route, String, String, Value)> {
    let fp = b.faceplate.as_ref()?;
    let &(depth, index) = fp.locals.get(name)?;
    let owner = fp.route.get(..depth)?;
    let def = doc.definitions.get(&owner.last()?.target_path)?;
    let tag = array(&def["localTags"]).get(index)?;
    let kind = scalar_type(tag)?.to_owned();
    let value = scope::coerce(&kind, &plate_start(tag))?;
    Some((owner.to_vec(), tag["name"].as_str()?.into(), kind, value))
}

pub(super) fn owner<'a>(screen: &'a Value, id: &str) -> Option<&'a Value> {
    let mut pending = vec![(&screen["root"], false)];
    let mut found = None;
    while let Some((node, blocked)) = pending.pop() {
        let blocked = blocked || scope::restricted(node);
        if node["id"] == id && (blocked || found.replace(node).is_some()) {
            return None;
        }
        pending.extend(array(&node["children"]).iter().map(|n| (n, blocked)));
    }
    found
}

/// Resolve every link from the owning screen. The module path alone is
/// insufficient because several wrappers can contain the same child.
pub(super) fn definition<'a>(doc: &'a Document, b: &Binding) -> Option<&'a Value> {
    let fp = b.faceplate.as_ref()?;
    let (outer, nested) = fp.route.split_first()?;
    if outer.item_id != b.item || fp.route.len() > 8 {
        return None;
    }
    let container = owner(doc.screens.get(b.screen)?, &b.item)?;
    if container["faceplate"]["path"] != outer.target_path {
        return None;
    }
    let mut def = interface::capture(doc, container)?;
    let mut path = &outer.target_path;
    for step in nested {
        let child = array(&def["screenItems"])
            .iter()
            .find(|item| element(item).as_deref() == Some(&step.item_id))?;
        if scope::restricted(&def["faceplate"])
            || plate_restricted(def, child)
            || child_definition(doc, path, child)? != step.target_path
        {
            return None;
        }
        path = &step.target_path;
        def = doc.definitions.get(path)?;
    }
    (path == &b.module
        && !scope::restricted(&def["faceplate"])
        && !blocked_plate_items(def).contains(&fp.element))
    .then_some(def)
}

fn name(item: &Value, id: &str) -> String {
    item["properties"]["Name"]
        .as_str()
        .filter(|s| usable(s))
        .unwrap_or(id)
        .to_owned()
}

fn items(def: &Value) -> impl Iterator<Item = (String, String, &Value)> {
    let blocked = blocked_plate_items(def);
    array(&def["screenItems"]).iter().filter_map(move |item| {
        let id = element(item)?;
        if blocked.contains(&id) {
            return None;
        }
        Some((name(item, &id), id, item))
    })
}

/// The worker sends names. Only the host can convert a unique, unrestricted
/// name in the current definition to a concrete render address.
pub(super) fn property(doc: &Document, b: &Binding, window: &Route, name: &str) -> Option<Address> {
    let def = definition(doc, b)?;
    let mut candidates = items(def).filter(|(candidate, _, _)| candidate == name);
    let (_, id, _) = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    Some(Address {
        route: b.address(window).route,
        id,
    })
}

pub(super) fn snapshot(
    desk: &Desk,
    b: &Binding,
    window: &Route,
    tags: &Values,
    call: &mut Call,
) -> Result<()> {
    let fp = b
        .faceplate
        .as_ref()
        .context("Missing faceplate placement")?;
    let screen = scope::screen(desk, window, b.screen);
    let route = b.address(window).route;
    let overlays = &desk.scripts.overlays;
    let def = definition(&desk.doc, b).context("Unresolved or protected faceplate placement")?;
    let mut values = plate_values(&desk.doc, screen, &route, tags, overlays)
        .context("Unavailable faceplate inputs")?;
    let sim = Simulation {
        tags,
        ..desk.simulation()
    };
    let inputs = properties::snapshot(&desk.doc, screen, &fp.route, def, &sim, &mut values)?;
    call.item = fp.name.clone();
    call.screen = def["type"].as_str().unwrap_or(&b.name).to_owned();
    let mut duplicates = BTreeSet::new();
    let mut budget = 8 * 1024 * 1024usize;
    let mut charge = |name: &str, value: &Value| -> Result<()> {
        budget = budget
            .checked_sub(name.len() + 128 + serde_json::to_vec(value)?.len())
            .context("Faceplate snapshot exceeds 8 MiB")?;
        Ok(())
    };
    let mut add = |name: String, kind: &str, props: &Value| -> Result<()> {
        let fields = scope::fields(kind, props);
        charge(&name, &fields)?;
        let writable = scope::writable_fields(kind);
        charge(&name, &serde_json::to_value(&writable)?)?;
        if !duplicates.contains(&name) {
            if call.items.insert(name.clone(), fields).is_some() {
                call.items.remove(&name);
                call.writable.remove(&name);
                duplicates.insert(name);
            } else {
                call.writable.insert(name, writable);
            }
        }
        Ok(())
    };
    if fp.root() {
        let mut props = def["faceplate"]["properties"].clone();
        sim.localize_labels(&Value::Null, &mut props);
        add(fp.name.clone(), "HmiFaceplate", &props)?;
    }
    let mut found = fp.root();
    for (name, id, item) in items(def) {
        found |= id == fp.element && name == fp.name;
        let mut props = sim.plate_properties_at(def, item, &values, desk.flash_phases());
        sim.localize_labels(&Value::Null, &mut props);
        let address = Address {
            route: route.clone(),
            id,
        };
        scope::normalized_fields(text(&item["type"]), &mut props, None);
        if let Some(updates) = overlays.properties.get(&address).and_then(Value::as_object)
            && let Some(map) = props.as_object_mut()
        {
            map.extend(updates.clone());
        }
        add(name, text(&item["type"]), &props)?;
    }
    ensure!(
        found && call.items.contains_key(&fp.name),
        "Missing or ambiguous faceplate target"
    );
    for (name, target) in &fp.aliases {
        if let Some(value) = tags.get(target)
            && values.tags.get(name) == Some(value)
        {
            charge(name, value)?;
            call.tags.insert(name.clone(), value.clone());
        }
    }
    for name in fp.locals.keys() {
        if let Some((owner, key, kind, start)) = local(&desk.doc, b, name) {
            let mut absolute = window.clone();
            absolute.extend(owner);
            let value = overlays
                .locals
                .get(&absolute)
                .and_then(|store| store.get(&key))
                .unwrap_or(&start);
            if let Some(value) = scope::coerce(&kind, value)
                && values
                    .tags
                    .get(name)
                    .and_then(|v| scope::coerce(&kind, v))
                    .as_ref()
                    == Some(&value)
            {
                charge(name, &value)?;
                call.tags.insert(name.clone(), value);
                call.types.insert(name.clone(), kind);
            }
        }
    }
    call.types.retain(|name, _| call.tags.contains_key(name));
    for (name, value) in &inputs {
        charge(name, value)?;
    }
    call.faceplate_properties = inputs;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{
        catalog::{Catalog, Trigger},
        protocol::Raised,
    };
    use super::*;
    use deifinu::render::Step;
    use serde_json::json;
    use std::path::Path;

    const CHILD: &str = "faceplates/Inner/1.0/definition.json";

    // Two outer instances each own two placements of the same child. Every
    // pair shares a wrapper-local counter but has distinct private counters.
    fn nested() -> Document {
        let mut doc = Document::open(Path::new("../examples/script-demo.deifinu")).unwrap();
        let event = json!({"name":"Pulse","params":[{"name":"Code","typeSpecifier":"Int","isArray":false}]});
        let link = json!({"type":"Inner","version":"1.0","containedType":"Inner_V_1_0","path":CHILD,"contentHash":"a".repeat(64)});
        let refs = doc.manifest["contents"]["faceplates"]
            .as_array_mut()
            .unwrap();
        refs.push(link.clone());
        let outer = doc.definitions.values_mut().next().unwrap();
        outer["localTags"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"Shared","dataType":"Int","startValue":"4"}));
        outer["interfaceEvents"] = json!([event]);
        outer["screenItems"][0]["properties"]["Width"] = json!(60);
        outer["scriptModules"][0]["scripts"].as_array_mut().unwrap().push(json!({
            "elementID":2,"functionName":"Relay","code":"export function Relay(item, Code){ Faceplate.RaiseEvent('Pulse', {Code}); }"
        }));
        let mut children = vec![];
        for id in [5, 7] {
            let mut reference = link.clone();
            reference["itemId"] = json!(id.to_string());
            children.push(reference);
            outer["screenItems"].as_array_mut().unwrap().push(json!({
                "elementId":id,"type":"HmiFaceplateContainer","properties":{
                    "Name":format!("Slot {id}"),"ContainedType":"Inner_V_1_0",
                    "Left":if id==5 {65} else {120},"Top":3,"Width":50,"Height":25,
                    ".CustomProperties":{".Active":{"Tag":"Bits"},".Count":{"Tag":"Shared"}}
                },
                "events":[{"eventType":"Script","eventId":"Unknown","eventName":"Pulse",
                    "eventHandler":{"objectId":1,"elementId":2,"flags":7,"systemId":4294967295u32}}]
            }));
        }
        refs[0]["children"] = json!(children);
        let down = json!({"eventType":"Script","eventId":"Down","eventHandler":{"objectId":10,"elementId":1}});
        doc.definitions.insert(CHILD.into(),json!({
            "type":"Inner","version":"1.0","compiledName":"Inner_V_1_0",
            "faceplate":{"elementId":0,"properties":{"Width":50,"Height":25}},
            "interfaceEvents":[event],"interface":[
                {"name":"Active","localTagName":"Signal"},{"name":"Count","localTagName":"Count"}
            ],
            "localTags":[{"name":"Signal","dataType":"Int"},{"name":"Count","dataType":"Int"},
                {"name":"Private","dataType":"Int","startValue":"8"}],
            "scriptModules":[{"objectID":10,"scripts":[
                {"elementID":1,"functionName":"Send","code":r#"export function Send(){
                    Tags.SysFct.IncreaseTag("Private",1);
                    Tags.SysFct.IncreaseTag("Count",1);
                    Faceplate.RaiseEvent("Pulse",{Code:Tags("Count").Read()});
                }"#},
                {"elementID":2,"functionName":"Width","code":"export function Width(){return Tags('Private').Read();}"}
            ]}],
            "screenItems":[
                {"elementId":6,"type":"HmiButton","properties":{"Name":"Start","Text":"Initial",
                    "Left":2,"Top":2,"Width":8,"Height":20},"events":[down],
                 "dynamics":{"Width":{"dynamicType":"ScriptDynamic","scriptDynamic":{
                     "tagTriggerMode":"Automatic","scriptHandler":{"objectId":10,"elementId":2}}}}},
                {"elementId":8,"type":"HmiButton","properties":{
                    "Name":"Stop","Left":25,"Top":2,"Width":20,"Height":20},"events":down}
            ]
        }));
        let left = doc.screens[0]["root"]["children"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|node| node["id"] == "toggle-left")
            .unwrap();
        left["properties"]["EventHandlers"] = json!({"Pulse":{"ObjectType":"HmiScriptEventHandler","Script":"VirtualEventModule.onPulse"}});
        doc.files
            .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
            .unwrap()
            .extend_from_slice(b"\nexport function onPulse(item, Code) { HMIRuntime.Trace(item.Name + '/' + Code); }\n");
        doc
    }

    fn send<'a>(catalog: &'a Catalog, owner: &str, slot: &str) -> &'a Binding {
        catalog
            .bindings
            .iter()
            .find(|b| {
                b.item == owner
                    && b.function == "Send"
                    && b.faceplate
                        .as_ref()
                        .is_some_and(|fp| fp.element == "6" && fp.route[1].item_id == slot)
            })
            .unwrap()
    }

    #[test]
    fn child_click_updates_one_instance_and_relays_through_the_worker() {
        use super::super::{
            Scripts,
            tests::{demo, drain, run},
        };
        let mut desk = demo();
        desk.doc = nested();
        desk.scripts = Scripts::install(&desk.doc);
        run(&mut desk);
        let first = send(&desk.scripts.catalog, "toggle-left", "5").address(&vec![]);
        let sibling = send(&desk.scripts.catalog, "toggle-left", "7").address(&vec![]);
        let other = send(&desk.scripts.catalog, "toggle-right", "5").address(&vec![]);
        assert!(desk.scene.find(&first).is_some_and(|hit| hit.operable));
        desk.fire_at(&first, "Down", vec![]);
        drain(&mut desk);
        assert!(
            desk.scripts.problems.is_empty(),
            "{:?}",
            desk.scripts.problems
        );
        assert_eq!(desk.scripts.trace.len(), 1);
        assert!(desk.scripts.trace[0].message.ends_with("Left toggle/5"));
        let live = &desk.scripts.overlays;
        assert_eq!(live.locals[&first.route]["Private"], 9);
        assert_eq!(live.locals[&first.route[..1]]["Shared"], 5);
        assert!(!live.locals.contains_key(&sibling.route));
        assert!(!live.locals.contains_key(&other.route[..1]));
        assert_eq!(live.properties[&first]["Width"], 9);
        assert_eq!(live.properties[&sibling]["Width"], 8);
        assert_eq!(live.properties[&other]["Width"], 8);
        assert!(!desk.tags.contains_key("Private"));
    }

    #[test]
    fn nested_compiled_group_overrides_are_local_and_use_own_flags() {
        use super::super::{
            Scripts, placements,
            tests::{demo, drain, run},
        };
        let mut desk = demo();
        desk.doc = nested();
        let child = desk.doc.definitions.get_mut(CHILD).unwrap();
        child["screenItems"].as_array_mut().unwrap().push(json!({
            "elementId":99,"type":"HmiGroup","properties":{
                "Name":"Commands","ContainedItems":{"item":[8]}
            }
        }));
        child["scriptModules"][0]["scripts"][0]["code"] = json!(
            r#"
            export function Send() {
                const group = Screen.Items("Commands");
                if (!Screen.Items("Stop").Visible) throw "inherited hidden state";
                group.Enabled = !group.Enabled;
                group.Visible = !group.Visible;
            }
        "#
        );
        desk.scripts = Scripts::install(&desk.doc);
        run(&mut desk);
        let source = send(&desk.scripts.catalog, "toggle-left", "5").address(&vec![]);
        let mut stop = source.clone();
        stop.id = "8".into();
        let mut sibling = send(&desk.scripts.catalog, "toggle-left", "7").address(&vec![]);
        sibling.id = "8".into();
        assert!(placements::object_path(&desk.scene, &source.route, "Commands").is_err());
        assert!(desk.scene.find(&stop).unwrap().operable);
        desk.fire_at(&source, "Down", vec![]);
        drain(&mut desk);
        assert!(desk.scene.find(&stop).is_none());
        assert!(desk.scene.find(&sibling).unwrap().operable);
        desk.fire_at(&source, "Down", vec![]);
        drain(&mut desk);
        assert!(
            desk.scripts.problems.is_empty(),
            "{:?}",
            desk.scripts.problems
        );
        assert!(desk.scene.find(&stop).unwrap().operable);
        assert!(desk.scene.find(&sibling).unwrap().operable);
    }

    #[test]
    fn exact_child_identity_separates_same_named_events_and_relays_to_one_parent() {
        let doc = nested();
        let catalog = Catalog::read(&doc);
        assert!(catalog.problems.is_empty(), "{:?}", catalog.problems);
        assert_eq!(
            catalog
                .bindings
                .iter()
                .filter(|b| b.function == "Send")
                .count(),
            8
        );
        assert_eq!(
            catalog
                .bindings
                .iter()
                .filter(|b| b.trigger == Trigger::Automatic("Width".into()))
                .count(),
            4
        );
        let source = send(&catalog, "toggle-left", "5");
        let window = vec![Step {
            item_id: "win".into(),
            target_path: "Screen".into(),
        }];
        let address = source.address(&window);
        assert_eq!(address.route.len(), 3);
        assert_eq!(address.route[2].item_id, "5");
        assert_eq!(address.id, "6");
        let receivers = |from: &Binding| {
            catalog
                .bindings
                .iter()
                .filter(|b| b.receiver_for(from))
                .collect::<Vec<_>>()
        };
        let relays = receivers(source);
        assert_eq!(relays.len(), 1);
        assert_eq!(relays[0].address(&window).id, "5");
        assert_eq!(relays[0].function, "Relay");
        assert_eq!(receivers(relays[0])[0].function, "onPulse");
        let args = interface::resolve(
            &doc,
            source,
            &Raised {
                name: "Pulse".into(),
                payload: json!({"Code":17}),
            },
        )
        .unwrap();
        assert_eq!(args, [json!(17)]);
    }

    #[test]
    fn snapshots_keep_private_and_upstream_state_at_their_respective_placements() {
        let mut desk = Desk {
            doc: nested(),
            ..Desk::default()
        };
        let catalog = Catalog::read(&desk.doc);
        let first = send(&catalog, "toggle-left", "5");
        let second = send(&catalog, "toggle-left", "7");
        let other = send(&catalog, "toggle-right", "5");
        let tags = Values::from([
            ("LeftBits".into(), json!(1)),
            ("RightBits".into(), json!(2)),
            ("Shared".into(), json!(999)),
            ("Private".into(), json!(999)),
        ]);
        let route = first.address(&vec![]).route;
        let (owner, tag, _, _) = local(&desk.doc, first, "Count").unwrap();
        assert_eq!(owner, route[..1]);
        assert_eq!(tag, "Shared");
        desk.scripts
            .overlays
            .locals
            .insert(owner, Values::from([(tag, json!(13))]));
        desk.scripts
            .overlays
            .locals
            .insert(route, Values::from([("Private".into(), json!(18))]));
        let item = property(&desk.doc, first, &vec![], "Start").unwrap();
        desk.scripts
            .overlays
            .properties
            .insert(item, json!({"Text":"Changed"}));
        for (binding, signal, count, private, text) in [
            (first, 1, 13, 18, "Changed"),
            (second, 1, 13, 8, "Initial"),
            (other, 2, 4, 8, "Initial"),
        ] {
            let mut call = Call::default();
            snapshot(&desk, binding, &vec![], &tags, &mut call).unwrap();
            assert_eq!(call.tags["Signal"], signal);
            assert_eq!(call.tags["Count"], count);
            assert_eq!(call.tags["Private"], private);
            assert_eq!(call.items["Start"]["Text"], text);
            assert_eq!(call.faceplate_properties["Count"], count);
        }
    }

    #[test]
    fn captions_and_declared_bounded_defaults_are_local_to_each_snapshot() -> Result<()> {
        let mut desk = Desk {
            doc: nested(),
            language: "pl-PL".into(),
            ..Desk::default()
        };
        let nested_record = (0..26).fold(json!(true), |v, _| json!({"next":v}));
        let wide: Value = (0..300)
            .map(|i| (format!("field{i}"), json!(true)))
            .collect::<serde_json::Map<_, _>>()
            .into();
        let child = desk.doc.definitions.get_mut(CHILD).unwrap();
        child["screenItems"][0]["properties"]["Text"] =
            json!({"text":{"en-US":"Ready","pl-PL":"Gotowy"}});
        child["screenItems"][0]["properties"]["AlternateText"] =
            json!({"en-US":"Off","pl-PL":"Wyłączony"});
        child["interface"].as_array_mut().unwrap().extend([
            json!({"name":"Caption","defaultValue":{"text":{"en-US":"Title","pl-PL":"Napis"}}}),
            json!({"name":"Exact.Name","defaultValue":{"child":{"enabled":true}}}),
            json!({"name":"Missing","defaultValue":{"tag":"Absent"}}),
            json!({"name":"Empty"}),
            json!({"name":"Array","defaultValue":{"child":[1,2]}}),
            json!({"name":"TooDeep","defaultValue":nested_record}),
            json!({"name":"TooWide","defaultValue":wide}),
            json!({"name":"Protected","Authorization":"Admin","defaultValue":{"secret":true}}),
        ]);
        let outer = desk
            .doc
            .definitions
            .values_mut()
            .find(|def| def["type"] == "BitToggle")
            .unwrap();
        let placement = outer["screenItems"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|item| item["elementId"] == 7)
            .unwrap();
        placement["properties"][".CustomProperties"][".Caption"] = json!({"Value":"Second"});
        placement["properties"][".CustomProperties"][".Undeclared"] = json!({"Value":"private"});
        let catalog = Catalog::read(&desk.doc);
        let first = send(&catalog, "toggle-left", "5");
        let second = send(&catalog, "toggle-left", "7");
        let read = |desk: &Desk, b: &Binding| -> Result<Call> {
            let mut call = Call::default();
            snapshot(
                desk,
                b,
                &vec![],
                &Values::from([("LeftBits".into(), json!(1))]),
                &mut call,
            )?;
            Ok(call)
        };
        let props = read(&desk, first)?;
        assert_eq!(props.items["Start"]["Text"], "Gotowy");
        assert_eq!(props.items["Start"]["AlternateText"], "Wyłączony");
        assert_eq!(
            props.faceplate_properties["Caption"],
            json!({"en-US":"Title","pl-PL":"Napis"})
        );
        assert_eq!(
            props.faceplate_properties["Exact.Name"],
            json!({"child":{"enabled":true}})
        );
        for key in ["Empty", "Missing", "Array", "TooWide", "TooDeep"] {
            assert!(props.faceplate_properties[key].is_null(), "{key}");
        }
        assert!(!props.faceplate_properties.contains_key("Protected"));
        let two = read(&desk, second)?;
        assert_eq!(two.faceplate_properties["Caption"], "Second");
        assert!(!two.faceplate_properties.contains_key("Undeclared"));
        let target = property(&desk.doc, first, &vec![], "Start").unwrap();
        desk.scripts
            .overlays
            .properties
            .insert(target, json!({"Text":"TextLibrary.literal"}));
        desk.language = "en-US".into();
        assert_eq!(
            read(&desk, first)?.items["Start"]["Text"],
            "TextLibrary.literal"
        );
        assert_eq!(read(&desk, second)?.items["Start"]["Text"], "Ready");
        Ok(())
    }

    #[test]
    fn protected_compiled_groups_hide_descendants_but_keep_siblings_addressable() {
        let mut desk = Desk {
            doc: nested(),
            ..Desk::default()
        };
        let catalog = Catalog::read(&desk.doc);
        let source = send(&catalog, "toggle-left", "5");
        let sibling = send(&catalog, "toggle-left", "7");
        let group = |child: u32| {
            json!({"elementId":99,"type":"HmiGroup","properties":{
                "Authorization":"Protected", "ContainedItems":{"item":[child]}
            }})
        };
        let child = desk.doc.definitions.get_mut(CHILD).unwrap();
        child["screenItems"].as_array_mut().unwrap().push(group(8));
        child["localTags"][0]["readOnly"] = json!(true);
        let mut call = Call::default();
        let tags = Values::from([("LeftBits".into(), json!(1))]);
        snapshot(&desk, source, &vec![], &tags, &mut call).unwrap();
        assert!(!call.tags.contains_key("Signal"));
        assert!(!call.items.contains_key("Stop"));
        assert!(call.items.contains_key("Start"));
        assert!(property(&desk.doc, source, &vec![], "Stop").is_none());
        assert!(property(&desk.doc, source, &vec![], "Start").is_some());
        let outer = desk
            .doc
            .definitions
            .values_mut()
            .find(|def| def["type"] == "BitToggle")
            .unwrap();
        outer["screenItems"].as_array_mut().unwrap().push(group(5));
        assert!(definition(&desk.doc, source).is_none());
        assert!(definition(&desk.doc, sibling).is_some());
    }

    #[test]
    fn nested_replay_accepts_a_private_tag_and_refuses_a_parent_alias() {
        use super::super::scenario::inputs;
        use sha2::{Digest, Sha256};
        let mut doc = nested();
        let catalog = Catalog::read(&doc);
        let route = send(&catalog, "toggle-left", "5").address(&vec![]).route;
        let screen = "screens/Main.json";
        doc.files
            .insert(screen.into(), serde_json::to_vec(&doc.screens[0]).unwrap());
        for (path, def) in &doc.definitions {
            doc.files
                .insert(path.clone(), serde_json::to_vec(def).unwrap());
        }
        let hashes = [screen, &route[0].target_path, CHILD].map(|path| {
            (
                path.to_owned(),
                format!("{:x}", Sha256::digest(&doc.files[path])),
            )
        });
        let mut scenario = json!({"schemaVersion":"0.5","instances":[{
            "rootScreen":doc.screens[0]["sourcePath"],"route":route,
            "contentHashes":BTreeMap::from(hashes),"values":{"Private":29}
        }]});
        let replay = inputs(&doc, &scenario).unwrap();
        assert_eq!(replay[&0][&route]["Private"], 29);
        scenario["instances"][0]["values"] = json!({"Count":2});
        assert!(inputs(&doc, &scenario).is_err());
        scenario["instances"][0]["values"] = json!({"Private":29});
        scenario["instances"][0]["route"][1]["itemId"] = json!("6");
        assert!(inputs(&doc, &scenario).is_err());
    }

    #[test]
    fn scriptless_wrapper_still_owns_approved_child_inputs() {
        let mut doc = nested();
        let path = doc.manifest["contents"]["faceplates"][0]["path"]
            .as_str()
            .unwrap()
            .to_owned();
        let def = doc.definitions.get_mut(&path).unwrap();
        def["scriptModules"] = json!([]);
        for item in def["screenItems"].as_array_mut().unwrap() {
            item.as_object_mut().unwrap().remove("events");
        }
        let catalog = Catalog::read(&doc);
        assert!(!catalog.modules.contains_key(&path));
        let b = send(&catalog, "toggle-left", "5");
        let (owner, key, _, _) = local(&doc, b, "Count").unwrap();
        assert_eq!(owner.last().unwrap().target_path, path);
        assert_eq!(key, "Shared");
        let def = doc.definitions.get_mut(&path).unwrap();
        def["localTags"].as_array_mut().unwrap().last_mut().unwrap()["dataType"] = json!("Byte");
        assert_ne!(catalog.digest, Catalog::read(&doc).digest);
    }

    #[test]
    fn broken_links_never_select_a_sibling_or_a_same_named_device_tag() {
        let mut doc = nested();
        let wrappers = &mut doc.manifest["contents"]["faceplates"][0]["children"];
        wrappers[0]["contentHash"] = json!("b".repeat(64));
        let catalog = Catalog::read(&doc);
        assert_eq!(
            catalog
                .bindings
                .iter()
                .filter(|b| b.function == "Send")
                .count(),
            4
        );
        let wrapper = doc
            .definitions
            .values_mut()
            .find(|d| d["type"] == "BitToggle")
            .unwrap();
        wrapper["screenItems"][2]["properties"][".CustomProperties"][".Count"]["Tag"] =
            json!("LeftBits");
        let catalog = Catalog::read(&doc);
        assert!(!catalog.bindings.iter().any(|b| b.function == "Send"));
    }
}
