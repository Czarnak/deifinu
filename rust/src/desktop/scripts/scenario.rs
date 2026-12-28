//! Validate every placement against the original bundle before exposing any
//! instance values. Routes can include dormant targets of dynamic windows.
use super::{catalog::device, interface, plate, protocol::Values, scope};
use anyhow::{Context, Result, ensure};
use deifinu::bundle::{Document, array};
use deifinu::render::{
    Route, Step, child_definition, plate_restricted, plate_start, resolve_screen,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

type Instances = BTreeMap<usize, BTreeMap<Route, Values>>;

fn screen_index(doc: &Document, path: &str) -> Result<usize> {
    let mut screens = doc
        .screens
        .iter()
        .enumerate()
        .filter(|(_, s)| s["sourcePath"] == path);
    let (index, _) = screens.next().context("Missing scenario screen")?;
    ensure!(screens.next().is_none(), "Ambiguous scenario screen");
    Ok(index)
}

fn projection(doc: &Document, index: usize) -> Result<&str> {
    doc.manifest["contents"]["screens"][index]
        .as_str()
        .context("Missing original screen projection")
}

fn dynamic_window(item: &Value) -> bool {
    item["properties"]["Dynamics"]
        .as_object()
        .into_iter()
        .flatten()
        .any(|(key, binding)| {
            binding.is_object()
                && binding["Property"]
                    .as_str()
                    .unwrap_or(key)
                    .trim_start_matches('.')
                    == "Screen"
        })
}

struct Resolved {
    root: usize,
    owner: String,
    hashes: BTreeMap<String, String>,
    kinds: BTreeMap<String, String>,
}

/// Check the same route and private tag declarations when saving and opening.
/// A replay can share file hashes across many instances, even dormant ones.
fn resolve(
    doc: &Document,
    path: &str,
    route: &Route,
    cache: &mut BTreeMap<String, String>,
) -> Result<Resolved> {
    let root = screen_index(doc, path)?;
    let owner = device(path, "screens").context("Unknown scenario device")?;
    ensure!(
        (1..=8).contains(&route.len()),
        "Invalid scenario route depth"
    );
    let mut current = root;
    let mut seen = BTreeSet::from([path]);
    let mut paths = BTreeSet::from([projection(doc, root)?]);
    let mut parent: Option<(&str, &Value, plate::Links)> = None;
    for (i, step) in route.iter().enumerate() {
        let item_id = step.item_id.as_str();
        let target = step.target_path.as_str();
        ensure!(
            !item_id.is_empty() && !target.is_empty(),
            "Missing placement ID or path"
        );
        ensure!(seen.insert(target), "Cyclic scenario placement");
        let (item, def) = if let Some((source, def, _)) = &parent {
            let item = array(&def["screenItems"])
                .iter()
                .find(|item| plate::element(item).as_deref() == Some(item_id))
                .context("Missing nested placement")?;
            ensure!(
                !plate_restricted(def, item) && child_definition(doc, source, item) == Some(target),
                "Stale or protected nested placement"
            );
            (
                item,
                doc.definitions
                    .get(target)
                    .context("Missing child definition")?,
            )
        } else {
            let item = plate::owner(&doc.screens[current], item_id)
                .context("Missing or protected scenario item")?;
            if item["objectType"] == "HmiScreenWindow" {
                let child = screen_index(doc, target)?;
                ensure!(
                    device(target, "screens").as_ref() == Some(&owner),
                    "Scenario window targets another device"
                );
                let configured = item["properties"]["Screen"].as_str().unwrap_or_default();
                ensure!(
                    resolve_screen(doc, current, configured) == Some(child) || dynamic_window(item),
                    "Scenario window target changed"
                );
                current = child;
                paths.insert(projection(doc, child)?);
                continue;
            }
            ensure!(
                item["faceplate"]["path"] == target,
                "Scenario faceplate target changed"
            );
            (
                item,
                interface::scenario_capture(doc, item)
                    .context("Invalid scenario faceplate capture")?,
            )
        };
        ensure!(
            !scope::restricted(&def["faceplate"]),
            "Protected scenario faceplate"
        );
        let links =
            plate::Links::read(def, item, parent.as_ref().map(|(_, _, links)| links), i + 1)
                .context("Unknown or ambiguous faceplate tag alias")?;
        parent = Some((target, def, links));
        paths.insert(target);
    }
    let (_, def, links) = parent.context("Scenario route must end at a faceplate")?;

    let kinds = links
        .locals
        .into_iter()
        .filter_map(|(name, (depth, index))| {
            if depth != route.len() {
                return None;
            }
            let tag = &def["localTags"][index];
            let kind = plate::scalar_type(tag)?;
            // Match what plate::local can actually expose to the simulator.
            scope::coerce(kind, &plate_start(tag))?;
            Some((name, kind.to_owned()))
        })
        .collect();
    // Hash original bytes including BOM and whitespace. The capture identity
    // in the registry is independent of the file hash used by scenarios.
    let mut hashes = BTreeMap::new();
    for path in paths {
        let bytes = doc
            .files
            .get(path)
            .context("Missing original scenario content")?;
        let hash = cache
            .entry(path.to_owned())
            .or_insert_with(|| format!("{:x}", Sha256::digest(bytes)));
        hashes.insert(path.to_owned(), hash.clone());
    }
    Ok(Resolved {
        root,
        owner,
        hashes,
        kinds,
    })
}

/// Build a blank instance and list the scalar inputs editable at this exact
/// placement. Call only when opening or submitting the editor.
pub(super) fn placement(
    doc: &Document,
    root: usize,
    route: &Route,
) -> Result<(Value, BTreeMap<String, String>)> {
    let path = doc
        .screens
        .get(root)
        .and_then(|s| s["sourcePath"].as_str())
        .context("Missing scenario root screen")?;
    let resolved = resolve(doc, path, route, &mut BTreeMap::new())?;
    let instance = json!({
        "rootScreen":path,
        "route":route,
        "contentHashes":resolved.hashes,
        "values":{}
    });
    Ok((instance, resolved.kinds))
}

fn read_route(value: &Value) -> Result<Route> {
    let steps = value.as_array().context("Missing scenario route")?;
    ensure!(steps.len() <= 8, "Invalid scenario route depth");
    steps
        .iter()
        .map(|step| {
            Ok(Step {
                item_id: step["itemId"]
                    .as_str()
                    .context("Missing placement ID")?
                    .into(),
                target_path: step["targetPath"]
                    .as_str()
                    .context("Missing placement path")?
                    .into(),
            })
        })
        .collect()
}

pub(super) fn inputs(doc: &Document, scenario: &Value) -> Result<Instances> {
    let mut staged = Instances::new();
    let Some(instances) = scenario.get("instances") else {
        return Ok(staged);
    };
    let instances = instances.as_array().context("Invalid scenario instances")?;
    ensure!(
        matches!(scenario["schemaVersion"].as_str(), Some("0.5" | "0.6")) && !instances.is_empty(),
        "Invalid instance scenario version or empty placements"
    );
    let mut cache = BTreeMap::new();
    let mut device_scope = None;
    for instance in instances {
        let path = instance["rootScreen"]
            .as_str()
            .context("Missing scenario root screen")?;
        let route = read_route(&instance["route"])?;
        let Resolved {
            root,
            owner,
            hashes,
            kinds,
        } = resolve(doc, path, &route, &mut cache)?;
        ensure!(
            device_scope.get_or_insert_with(|| owner.clone()) == &owner,
            "Scenario spans multiple devices"
        );
        let expected = instance["contentHashes"]
            .as_object()
            .context("Missing scenario hashes")?;
        ensure!(
            expected.len() == hashes.len()
                && hashes
                    .iter()
                    .all(|(path, hash)| expected.get(path).and_then(Value::as_str)
                        == Some(hash.as_str())),
            "Scenario screen or faceplate content has changed"
        );
        let mut values = Values::new();
        for (name, raw) in instance["values"]
            .as_object()
            .context("Missing local scenario values")?
        {
            let kind = kinds
                .get(name)
                .context("Unknown, aliased or unsupported faceplate-local tag")?;
            let value = scope::coerce(kind, raw).context("Invalid local scenario value")?;
            values.insert(name.clone(), value);
        }
        ensure!(
            staged
                .entry(root)
                .or_default()
                .insert(route, values)
                .is_none(),
            "Repeated scenario placement"
        );
    }
    Ok(staged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    const PLATE: &str = "faceplates/BitToggle/1.0/definition.json";
    const TARGET: &str = "Simulator/Screens/Main.screen.hmi.yml";

    fn package() -> (Document, Value) {
        let mut doc = Document::open(Path::new("../examples/script-demo.deifinu")).unwrap();
        let def = doc.definitions.get_mut(PLATE).unwrap();
        def["localTags"].as_array_mut().unwrap().extend([
            json!({"name":"Count","dataType":"ChromDataType_ULInt"}),
            json!({"name":"Alias","dataType":"Bool"}),
        ]);
        def["interface"].as_array_mut().unwrap().push(json!({
            "name":"Ready","localTagName":"Alias","defaultValue":{"tag":"GuardedAllowed"}
        }));
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend(serde_json::to_vec_pretty(def).unwrap());
        doc.files.insert(PLATE.into(), bytes);
        let window = &mut doc.screens[1];
        window["root"]["children"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id":"view","objectType":"HmiScreenWindow","properties":{"Screen":"DisplayStart",
                    "Dynamics":{"Screen":{"ObjectType":"HmiTagDynamic","Tag":"WindowTarget"}}}
            }));
        doc.files.insert(
            "screens/Next.json".into(),
            serde_json::to_vec(window).unwrap(),
        );
        let hashes = [PLATE, "screens/Main.json", "screens/Next.json"]
            .into_iter()
            .map(|path| {
                (
                    path.to_owned(),
                    format!("{:x}", Sha256::digest(&doc.files[path])),
                )
            })
            .collect::<BTreeMap<_, _>>();
        let instances = ["toggle-left", "toggle-right"].map(|id| {
            json!({
                "rootScreen":window["sourcePath"],
                "route":[{"itemId":"view","targetPath":TARGET},{"itemId":id,"targetPath":PLATE}],
                "contentHashes":hashes,"values":{"Count":"18446744073709551615"}
            })
        });
        (
            doc,
            json!({"schemaVersion":"0.5","name":"Dormant","values":{},"instances":instances}),
        )
    }

    #[test]
    fn authoring_through_nested_windows_pins_all_original_bytes_and_round_trips() {
        let (mut doc, scenario) = package();
        let details = "screens/Details.json";
        let target = doc.screens[1]["sourcePath"].as_str().unwrap().to_owned();
        let outer = &mut doc.screens[2];
        outer["root"]["children"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id":"outer","objectType":"HmiScreenWindow","properties":{"Screen":target}
            }));
        let bytes = serde_json::to_vec_pretty(outer).unwrap();
        let mut expected = scenario["instances"][0]["contentHashes"].clone();
        expected[details] = json!(format!("{:x}", Sha256::digest(&bytes)));
        doc.files.insert(details.into(), bytes);
        let mut route = read_route(&scenario["instances"][0]["route"]).unwrap();
        route.insert(
            0,
            Step {
                item_id: "outer".into(),
                target_path: target,
            },
        );
        let (mut instance, kinds) = placement(&doc, 2, &route).unwrap();
        assert_eq!(instance["rootScreen"], doc.screens[2]["sourcePath"]);
        assert_eq!(instance["values"], json!({}));
        assert_eq!(instance["contentHashes"], expected);
        assert_eq!(
            kinds,
            BTreeMap::from([("Count".into(), "ChromDataType_ULInt".into())])
        );
        instance["values"]["Count"] = json!("18446744073709551615");
        let saved = json!({"schemaVersion":"0.5","instances":[instance]});
        assert_eq!(
            inputs(&doc, &saved).unwrap()[&2][&route]["Count"],
            "18446744073709551615"
        );
        doc.screens[2]["sourcePath"] = json!("Other/Screens/Details.screen.hmi.yml");
        assert!(placement(&doc, 2, &route).is_err());
    }

    #[test]
    fn authoring_excludes_aliases_protected_and_unsupported_tags_and_rejects_stale_items() {
        let (mut doc, _) = package();
        let def = doc.definitions.get_mut(PLATE).unwrap();
        def["localTags"].as_array_mut().unwrap().extend([
            json!({"name":"Locked","dataType":"Int","readOnly":true}),
            json!({"name":"Authorized","dataType":"Bool","authorization":"Operate"}),
            json!({"name":"Array","dataType":"Int","isArray":true}),
            json!({"name":"Unknown","dataType":"UserDefinedType"}),
            json!({"name":"Label","dataType":"WString[8]"}),
        ]);
        doc.files
            .insert(PLATE.into(), serde_json::to_vec(def).unwrap());
        let mut route = vec![Step {
            item_id: "toggle-left".into(),
            target_path: PLATE.into(),
        }];
        let (mut instance, kinds) = placement(&doc, 0, &route).unwrap();
        assert_eq!(
            kinds,
            BTreeMap::from([
                ("Count".into(), "ChromDataType_ULInt".into()),
                ("Label".into(), "WString[8]".into())
            ])
        );
        instance["values"]["Bits"] = json!(21);
        assert!(inputs(&doc, &json!({"schemaVersion":"0.5","instances":[instance]})).is_err());
        assert!(placement(&doc, usize::MAX, &route).is_err());
        route[0].item_id = "unknown".into();
        assert!(placement(&doc, 0, &route).is_err());
    }

    #[test]
    fn exact_original_bytes_pin_every_screen_and_definition_even_for_dormant_windows() {
        let (mut doc, mut scenario) = package();
        let replay = inputs(&doc, &scenario).unwrap();
        assert_eq!(replay[&1].len(), 2);
        for (route, values) in &replay[&1] {
            assert_eq!(route[0].target_path, TARGET);
            assert_eq!(values["Count"], "18446744073709551615");
        }
        for file in [PLATE, "screens/Main.json", "screens/Next.json"] {
            doc.files.get_mut(file).unwrap().push(b' ');
            assert!(inputs(&doc, &scenario).is_err());
            doc.files.get_mut(file).unwrap().pop();
        }
        scenario["instances"][0]["contentHashes"]["screens/Extra.json"] = json!("0".repeat(64));
        assert!(inputs(&doc, &scenario).is_err());
    }

    #[test]
    fn legacy_unpinned_placements_require_the_saved_byte_hashes() {
        let (mut doc, mut scenario) = package();
        doc.manifest["contents"]["faceplates"][0]["contentHash"] = json!("c".repeat(64));
        for node in doc.screens[0]["root"]["children"].as_array_mut().unwrap() {
            if node["faceplate"]["path"] == PLATE {
                node["faceplate"]["contentHash"] = Value::Null;
                node["faceplateType"] = json!("BitToggle");
            }
        }
        let node = plate::owner(&doc.screens[0], "toggle-left").unwrap();
        assert!(interface::capture(&doc, node).is_none());
        let path = "screens/Main.json";
        let bytes = serde_json::to_vec(&doc.screens[0]).unwrap();
        let hash = format!("{:x}", Sha256::digest(&bytes));
        doc.files.insert(path.into(), bytes);
        assert!(inputs(&doc, &scenario).is_err());
        for instance in scenario["instances"].as_array_mut().unwrap() {
            instance["contentHashes"][path] = json!(hash);
        }
        assert!(inputs(&doc, &scenario).is_ok());
    }

    #[test]
    fn repeated_instances_aliases_and_invalid_scalar_values_reject_entire_replay() {
        let (doc, original) = package();
        for values in [
            json!({"Alias":true}),
            json!({"Bits":2}),
            json!({"Count":-1}),
            json!({"Count":"18446744073709551616"}),
            json!({"Count":[1]}),
            json!({"Missing":1}),
        ] {
            let mut scenario = original.clone();
            scenario["instances"][1]["values"] = values;
            assert!(inputs(&doc, &scenario).is_err());
        }
        let mut repeated = original;
        repeated["instances"][1] = repeated["instances"][0].clone();
        assert!(inputs(&doc, &repeated).is_err());
    }

    #[test]
    fn only_a_declared_window_can_target_another_screen_on_the_same_device() {
        let (mut doc, mut scenario) = package();
        let window = &mut doc.screens[1]["root"]["children"][1]["properties"];
        window.as_object_mut().unwrap().remove("Dynamics");
        assert!(inputs(&doc, &scenario).is_err());
        doc.screens[1]["root"]["children"][1]["properties"]["Screen"] = json!("Main");
        assert!(inputs(&doc, &scenario).is_ok());
        let other = "Other/Screens/Main.screen.hmi.yml";
        doc.screens[0]["sourcePath"] = json!(other);
        for i in [0, 1] {
            scenario["instances"][i]["route"][0]["targetPath"] = json!(other);
        }
        assert!(inputs(&doc, &scenario).is_err());
    }
}
