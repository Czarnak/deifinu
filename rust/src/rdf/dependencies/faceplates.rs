use super::{Walker, array, list_id, proof::Reference, target, text};
use serde_json::Value;

impl Walker<'_> {
    pub(super) fn require(&mut self, package: &Value, reference: Reference) {
        let references = self
            .requirements
            .entry(text(&package["containedType"]).into())
            .or_default();
        let index = references.len();
        references.entry(reference).or_insert(index);
    }

    pub(super) fn faceplate(&mut self, token: &str, location: &str) {
        let Some(&entry) = self.entries.get(token) else {
            self.gap(
                "required-faceplate",
                location,
                format!("Faceplate '{token}' is missing or ambiguous."),
            );
            return;
        };
        if !self.visited.insert(token.into()) {
            return;
        }
        let location = if location.is_empty() {
            token.to_owned()
        } else {
            format!("{location}/{token}")
        };
        let Some(root) = self.doc.definitions.get(text(&entry["path"])) else {
            self.gap(
                "required-faceplate",
                &location,
                "The faceplate definition is missing.".into(),
            );
            return;
        };
        for element in std::iter::once(&root["faceplate"]).chain(array(&root["screenItems"])) {
            self.element(element, entry, &location);
        }
        for module in array(&root["scriptModules"]) {
            self.script(&module["globalSection"], &location);
            let scripts = &module["scripts"];
            self.script(&scripts["code"], &location);
            for item in array(scripts) {
                self.script(&item["code"], &location);
            }
        }
        for child in array(&entry["children"]) {
            let name = text(&child["containedType"]);
            self.require(entry, Reference::child(name));
            self.faceplate(name, &format!("{location}/{}", text(&child["itemId"])));
        }
    }

    fn script(&mut self, value: &Value, location: &str) {
        if let Some(script) = value.as_str() {
            for (name, reason) in crate::projection::script_targets(script) {
                if let Some(name) = name {
                    self.candidate("Screen", &Value::String(name), location, None);
                } else {
                    self.unknown(location, reason);
                }
            }
        }
    }

    fn element(&mut self, element: &Value, package: &Value, location: &str) {
        let props = &element["properties"];
        let kind = text(&element["type"]);
        for key in ["Graphic", "AlternateGraphic"] {
            self.candidate(key, &props[key], location, Some(package));
        }
        if kind == "HmiScreenWindow" {
            self.candidate("Screen", &props["Screen"], location, Some(package));
        }
        if kind == "HmiSymbolicIOField"
            && !props["ResourceList"].is_null()
            && props["ResourceList"] != ""
        {
            self.external_list(&props["ResourceList"], "Text", package, location);
        }
        let events = &element["events"];
        self.script(&events["script"], location);
        for event in array(events) {
            self.script(&event["script"], location);
        }
        let Some(bindings) = element["dynamics"].as_object() else {
            return;
        };
        for (key, binding) in bindings {
            let mode = text(&binding["dynamicType"]);
            if matches!(mode, "ResourceListDynamic" | "HmiResourceListDynamic") {
                self.external_list(
                    &binding["resourceListDynamic"]["resourceList"],
                    key,
                    package,
                    location,
                );
            } else if target(kind, key) {
                let table = &binding["valueConverter"]["mappingTable"];
                let mut inspect = |v: &Value| self.candidate(key, v, location, Some(package));
                if matches!(mode, "FlashingDynamic" | "HmiFlashingDynamic") {
                    let flash = &binding["flashingDynamic"];
                    inspect(&flash["value"]);
                    inspect(&flash["alternateValue"]);
                } else if table.is_object() {
                    inspect(&table["defaultValue"]);
                    let rows = &table["mappingEntry"];
                    for row in array(rows).iter().chain(rows.is_object().then_some(rows)) {
                        inspect(&row["value"]);
                        inspect(&row["alternateValue"]);
                    }
                } else {
                    self.unknown(location, key);
                }
            }
        }
    }

    fn external_list(&mut self, value: &Value, property: &str, package: &Value, location: &str) {
        let kind = u8::from(property.to_ascii_lowercase().ends_with("graphic"));
        let reference = if let Some(name) = value.as_str().filter(|s| !s.is_empty()) {
            Reference {
                kind,
                name: Some(name.into()),
                object_id: None,
                element_id: None,
            }
        } else if value.is_number()
            && let Some(id) = list_id(value)
        {
            Reference {
                kind,
                name: None,
                object_id: None,
                element_id: Some(id),
            }
        } else if value.get("detailId").is_none()
            && value.get("flags").is_none_or(|v| v == 7)
            && value.get("systemId").is_none_or(|v| v == self.system_id)
            && value["objectId"].is_number()
            && value["elementId"].is_number()
            && let (Some(owner), Some(id)) =
                (list_id(&value["objectId"]), list_id(&value["elementId"]))
        {
            Reference {
                kind,
                name: None,
                object_id: Some(owner),
                element_id: Some(id),
            }
        } else {
            return self.unknown(location, property);
        };
        self.require(package, reference);
    }
}
