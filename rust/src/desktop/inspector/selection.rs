//! Resolve retained source separately from the rendered properties. A nested
//! address without one matching hit must never fall back to editing its host.
use super::*;
use std::borrow::Cow;

pub(super) fn root_address(node: &Value) -> Address {
    Address {
        route: vec![],
        id: text(&node["id"]).to_owned(),
    }
}

pub(super) fn selected_address(desk: &Desk, screen: &Value) -> Address {
    desk.inspected.clone().unwrap_or_else(|| {
        root_address(
            desk.selected
                .and_then(|i| nodes(screen).get(i).copied())
                .unwrap_or(&screen["root"]),
        )
    })
}

pub(super) enum Owner<'a> {
    Screen(usize, &'a Value),
    Definition(&'a str, &'a Value),
}

pub(super) struct Inspection<'a> {
    pub address: Address,
    pub hit: Option<&'a Hit>,
    pub node: &'a Value,
    pub props: Cow<'a, Value>,
    pub owner: Owner<'a>,
}

fn find<'a>(node: &'a Value, id: &str) -> Option<&'a Value> {
    if node["id"] == id {
        return Some(node);
    }
    array(&node["children"])
        .iter()
        .find_map(|child| find(child, id))
}

pub(super) fn layer<'a>(screen: &'a Value, node: &Value) -> Option<&'a Value> {
    array(&screen["root"]["children"]).iter().find(|layer| {
        layer["kind"] == "layer"
            && find(layer, text(&node["id"])).is_some_and(|candidate| std::ptr::eq(candidate, node))
    })
}

fn compiled<'a>(definition: &'a Value, id: &str) -> Option<&'a Value> {
    let matches = |item: &Value, fallback: String| {
        let key = display(&item["elementId"]);
        if key.is_empty() {
            fallback == id
        } else {
            key == id
        }
    };
    let root = &definition["faceplate"];
    if matches(root, "0".into()) {
        return Some(root);
    }
    array(&definition["screenItems"])
        .iter()
        .enumerate()
        .find(|(i, item)| matches(item, format!("item-{i}")))
        .map(|(_, item)| item)
}

impl<'a> Inspection<'a> {
    pub fn from(desk: &'a Desk) -> Option<Self> {
        let screen = desk.doc.screens.get(desk.screen)?;
        let address = selected_address(desk, screen);
        let hit = desk.scene.find(&address);
        let (owner, node) = if let Some(step) = address.route.last() {
            // The scene records validated targets. Never follow a raw reference
            // by filename or search all screens by a non-unique display name.
            hit?;
            // Non-operable windows are deliberately absent from the runtime's
            // screen map. Retain read-only source inspection for those routes.
            let index = desk.scene.screens.get(&address.route).copied().or_else(|| {
                if desk.doc.definitions.contains_key(&step.target_path) {
                    return None;
                }
                let mut matches = desk
                    .doc
                    .screens
                    .iter()
                    .enumerate()
                    .filter(|(_, source)| source["sourcePath"] == step.target_path);
                let (index, _) = matches.next()?;
                matches.next().is_none().then_some(index)
            });
            if let Some(index) = index {
                let source = desk.doc.screens.get(index)?;
                if source["sourcePath"] != step.target_path {
                    return None;
                }
                (
                    Owner::Screen(index, source),
                    find(&source["root"], &address.id)?,
                )
            } else {
                let (path, definition) = desk.doc.definitions.get_key_value(&step.target_path)?;
                (
                    Owner::Definition(path, definition),
                    compiled(definition, &address.id)?,
                )
            }
        } else {
            let node = if desk.inspected.is_some() {
                hit?;
                find(&screen["root"], &address.id)?
            } else if let Some(i) = desk.selected {
                *nodes(screen).get(i)?
            } else {
                &screen["root"]
            };
            (Owner::Screen(desk.screen, screen), node)
        };
        let props = match hit {
            Some(hit) => Cow::Borrowed(&hit.properties),
            None => Cow::Owned(desk.simulation().properties(screen, node)),
        };
        Some(Self {
            address,
            hit,
            node,
            props,
            owner,
        })
    }

    pub fn editable(&self, desk: &Desk) -> bool {
        desk.editing()
            && desk.inspected.is_none()
            && desk.selected.is_some()
            && self.address.route.is_empty()
    }

    pub fn content<'b>(&self, scene: &'b Scene) -> Option<&'b Hit> {
        let mut children = scene.items.iter().filter(|hit| {
            hit.parent.as_ref() == Some(&self.address)
                && hit.address.route.len() == self.address.route.len() + 1
        });
        let hit = children.next()?;
        (children.next().is_none() && scene.find(&hit.address).is_some()).then_some(hit)
    }

    pub fn can_write(&self, key: &str, binding: &Value) -> bool {
        matches!(self.owner, Owner::Screen(..))
            && self.hit.is_some_and(|h| h.operable)
            && self.node["objectType"] == "HmiIOField"
            && self.props["IOFieldType"] == "InputOutput"
            && (self.props["Authorization"].is_null() || self.props["Authorization"] == "None")
            && key == "ProcessValue"
            && matches!(self.owner,Owner::Screen(_,screen) if direct(binding,&screen["root"]["properties"]["ValueConverters"]))
            && self.node["properties"]["Dynamics"]
                .as_object()
                .is_some_and(|entries| {
                    !entries.iter().any(|(k, b)| {
                        k != key
                            && (k.trim_start_matches('.') == key
                                || text(&b["Property"]).trim_start_matches('.') == key)
                    })
                })
    }
}

fn direct(binding: &Value, definitions: &Value) -> bool {
    binding["ObjectType"] == "HmiTagDynamic"
        && binding["Direction"] == "biDirectional"
        && !text(&binding["Tag"]).is_empty()
        && (binding["Property"].is_null()
            || matches!(text(&binding["Property"]), "ProcessValue" | ".ProcessValue"))
        && deifinu::render::identity_converter(&binding["ValueConverter"], definitions)
        && (binding["Indirect"].is_null()
            || binding["Indirect"] == false
            || text(&binding["Indirect"]).eq_ignore_ascii_case("false"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_direct_bidirectional_process_values_can_be_written() {
        let mut binding = json!({"ObjectType":"HmiTagDynamic","Tag":"Speed","Property":"ProcessValue","Direction":"biDirectional","Indirect":"False"});
        assert!(direct(&binding, &Value::Null));
        for (key, value) in [
            ("ObjectType", json!("HmiScriptDynamic")),
            ("Direction", json!("toTag")),
            ("Property", json!("Visible")),
            ("Indirect", json!(true)),
            ("ValueConverter", json!({})),
            ("Tag", json!("")),
        ] {
            let previous = binding[key].take();
            binding[key] = value;
            assert!(!direct(&binding, &Value::Null));
            binding[key] = previous;
        }
    }
}
