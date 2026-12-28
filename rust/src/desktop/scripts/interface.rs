//! Faceplate interface calls have no script-selected destination. Match the
//! owning container's exact captured declaration and preserve parameter order.
use super::{catalog::Binding, plate, protocol::Raised, scope};
use anyhow::{Context, Result, ensure};
use deifinu::bundle::{Document, array};
use deifinu::edits::interface_parameters;
use serde_json::Value;

pub(super) fn capture<'a>(doc: &'a Document, node: &Value) -> Option<&'a Value> {
    resolved(doc, node, false)
}

/// A saved scenario verifies the exact projection and definition bytes in
/// addition to these placement checks. Legacy projections can lack a pin.
pub(super) fn scenario_capture<'a>(doc: &'a Document, node: &Value) -> Option<&'a Value> {
    resolved(doc, node, true)
}

fn resolved<'a>(doc: &'a Document, node: &Value, replay: bool) -> Option<&'a Value> {
    let pin = &node["faceplate"];
    if node["objectType"] != "HmiFaceplateContainer" || pin["status"] != "resolved" {
        return None;
    }
    let path = pin["path"].as_str()?;
    let advertised = node["faceplateType"]
        .as_str()
        .or_else(|| node["properties"]["ContainedType"].as_str())?;
    let definition = doc.definitions.get(path)?;
    let token = definition["compiledName"].as_str()?;
    // Older unpinned projections can carry the short type here. The exact
    // definition path and the manifest's compiled token must still agree.
    if advertised != token
        && !(replay && pin["contentHash"].is_null() && definition["type"] == advertised)
    {
        return None;
    }
    let mut entries = array(&doc.manifest["contents"]["faceplates"])
        .iter()
        .filter(|fp| fp["containedType"] == token || fp["path"] == path);
    let entry = entries.next()?;
    if entries.next().is_some()
        || entry["path"] != path
        || entry["containedType"] != token
        || node["properties"]
            .get("ContainedType")
            .is_some_and(|t| t != token)
        || definition["version"] != entry["version"]
        || definition["type"] != entry["type"]
    {
        return None;
    }
    // Older portable bundles can have no hash on either side, but must
    // still identify exactly one embedded definition through the path.
    match (&pin["contentHash"], &entry["contentHash"]) {
        (Value::Null, Value::Null) => {}
        (Value::Null, Value::String(b))
            if replay && b.len() == 64 && b.bytes().all(|c| c.is_ascii_hexdigit()) => {}
        (Value::String(a), Value::String(b))
            if a.len() == 64
                && a.bytes().all(|c| c.is_ascii_hexdigit())
                && a.eq_ignore_ascii_case(b) => {}
        _ => return None,
    }
    Some(definition)
}

pub(super) fn signature(doc: &Document, node: &Value, event: &str) -> Option<String> {
    if event.len() > 1024 {
        return None;
    }
    interface_parameters(&capture(doc, node)?["interfaceEvents"], event)
}

pub(super) fn resolve(doc: &Document, b: &Binding, event: &Raised) -> Result<Vec<Value>> {
    ensure!(
        b.faceplate.is_some() && event.name.len() <= 1024,
        "Invalid faceplate event source"
    );
    let def = plate::definition(doc, b).context("Unresolved faceplate interface")?;
    let events = &def["interfaceEvents"];
    interface_parameters(events, &event.name).context("Unknown or ambiguous faceplate event")?;
    let params = array(events)
        .iter()
        .find(|e| e["name"] == event.name)
        .and_then(|e| e["params"].as_array())
        .context("Invalid event declaration")?;
    let payload = event
        .payload
        .as_object()
        .context("Expected an event parameter map")?;
    ensure!(
        params.len() == payload.len(),
        "Unexpected number of faceplate event parameters"
    );
    let mut args = Vec::with_capacity(params.len());
    for parameter in params {
        let name = parameter["name"]
            .as_str()
            .context("Missing parameter name")?;
        let value = payload
            .get(name)
            .context("Missing faceplate event parameter")?;
        ensure!(
            parameter["isArray"] == value.is_array(),
            "Wrong faceplate parameter shape"
        );
        let kind = parameter["typeSpecifier"]
            .as_str()
            .context("Missing parameter type")?;
        let kind = kind.split_once(',').map_or(kind, |p| p.0);
        let kind = if kind == "Color" { "UDInt" } else { kind };
        let values = value
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(value));
        for v in values {
            // Validate against the same numeric bounds as tags. Interface
            // parameters must already have the declared type, without coercion.
            ensure!(
                scope::coerce(kind, v).is_some_and(|converted| converted == *v
                    || converted.is_number() && v.is_number() && converted.as_f64() == v.as_f64()),
                "Invalid value for faceplate parameter {name}"
            );
        }
        args.push(value.clone());
    }
    Ok(args)
}

#[cfg(test)]
mod tests {
    use super::super::catalog::Catalog;
    use super::*;
    use serde_json::json;
    use std::path::Path;

    fn package(signature: &str) -> Document {
        let mut doc = Document::open(Path::new("../examples/script-demo.deifinu")).unwrap();
        let def = doc.definitions.values_mut().next().unwrap();
        def["interfaceEvents"] = json!([{"name":"Pulse","params":[
            {"name":"Code","typeSpecifier":"Int, 0x3","isArray":false},
            {"name":"Colors","typeSpecifier":"Color, 0x502","isArray":true}
        ]}]);
        let left = doc.screens[0]["root"]["children"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|node| node["id"] == "toggle-left")
            .unwrap();
        left["properties"]["EventHandlers"] = json!({
            "Pulse":{"ObjectType":"HmiScriptEventHandler","Type":"Script","Script":"VirtualEventModule.onPulse"}
        });
        doc.files
            .get_mut("source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js")
            .unwrap()
            .extend_from_slice(
                format!("\nexport async function onPulse({signature}) {{}}\n").as_bytes(),
            );
        doc
    }

    #[test]
    fn exact_signature_and_capture_are_required_for_a_receiver() {
        let mut doc = package("item, Code, Colors");
        let catalog = Catalog::read(&doc);
        let receivers = catalog
            .bindings
            .iter()
            .filter(|b| b.interface_event())
            .collect::<Vec<_>>();
        assert_eq!(receivers.len(), 1);
        assert_eq!(receivers[0].item, "toggle-left");
        for params in [
            "item, Colors, Code",
            "Item, Code, Colors",
            "item, Code, Colors = []",
            "item, Code",
        ] {
            let catalog = Catalog::read(&package(params));
            assert!(
                !catalog.bindings.iter().any(Binding::interface_event),
                "{params}"
            );
        }
        let events = &mut doc.definitions.values_mut().next().unwrap()["interfaceEvents"];
        events[0]["params"][0]["typeSpecifier"] = json!("DInt");
        assert_ne!(catalog.digest, Catalog::read(&doc).digest);
        let events = &mut doc.definitions.values_mut().next().unwrap()["interfaceEvents"];
        events
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"pulse","params":[]}));
        assert!(
            !Catalog::read(&doc)
                .bindings
                .iter()
                .any(Binding::interface_event)
        );
    }

    #[test]
    fn event_values_keep_declared_order_and_never_coerce_or_select_a_target() {
        let mut doc = package("item, Code, Colors");
        let catalog = Catalog::read(&doc);
        let emitter = catalog
            .bindings
            .iter()
            .find(|b| b.item == "toggle-left" && b.faceplate.is_some())
            .unwrap();
        let event = Raised {
            name: "Pulse".into(),
            payload: json!({"Colors":[0,4294967295u32],"Code":-32768}),
        };
        assert_eq!(
            resolve(&doc, emitter, &event).unwrap(),
            [json!(-32768), json!([0, 4294967295u32])]
        );
        for invalid in [
            json!({"Colors":[0],"Code":"1"}),
            json!({"Colors":[0],"Code":32768}),
            json!({"Colors":[-1],"Code":2}),
            json!({"Colors":0,"Code":2}),
            json!({"Colors":[[0]],"Code":2}),
            json!({"Colors":[],"Code":2,"target":"toggle-right"}),
            json!({"Colors":[],"code":3}),
        ] {
            assert!(
                resolve(
                    &doc,
                    emitter,
                    &Raised {
                        name: "Pulse".into(),
                        payload: invalid
                    }
                )
                .is_err()
            );
        }
        let receiver = catalog
            .bindings
            .iter()
            .find(|b| b.interface_event())
            .unwrap();
        assert!(resolve(&doc, receiver, &event).is_err());
        doc.manifest["contents"]["faceplates"][0]["contentHash"] = json!("a".repeat(64));
        assert!(resolve(&doc, emitter, &event).is_err());
    }
}
