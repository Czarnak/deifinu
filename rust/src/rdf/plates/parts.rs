//! Named interface parts are only replayable for direct, typed parent-to-child
//! links. Validate the owner now and check the receiver against the exact
//! decoded child during graph resolution, before either package is staged.
use super::*;

#[derive(Clone, PartialEq, Eq)]
enum Port {
    Property(String),
    Tag(String),
}

#[derive(Default)]
pub(super) struct Ports(HashMap<String, Port>);
type Locals<'a> = HashMap<&'a str, &'a Value>;
pub(super) struct Interfaces {
    pub ports: Ports,
    targets: HashMap<String, Ports>,
}

fn interface_part(part: &Value) -> bool {
    part["type"] == "HmiDynamicPropertyPart" && part["property"] == 52
}

fn scalar(tag: &Value) -> Option<&str> {
    if tag["$type"] != "VCS20LocalSimpleTag"
        || tag.get("member").is_some()
        || tag["objectId"]
            .as_u64()
            .and_then(|id| i32::try_from(id).ok())
            .is_none()
    {
        return None;
    }
    let kind = tag["dataType"].as_str()?.strip_prefix("ChromDataType_")?;
    matches!(
        kind,
        "Bool" | "Int" | "DInt" | "USInt" | "UInt" | "UDInt" | "Real" | "LReal" | "String"
    )
    .then_some(kind)
}

impl Ports {
    fn add(&mut self, name: &str, port: Port) -> Result<()> {
        ensure!(
            !name.trim().is_empty() && self.0.insert(name.to_owned(), port).is_none(),
            "Duplicate or empty nested interface target."
        );
        Ok(())
    }

    fn from_definition(def: &Value, locals: &Locals<'_>) -> Result<Self> {
        let mut result = Self::default();
        let mut names = HashSet::new();
        for entry in array(&def["interface"]) {
            let name = entry["name"]
                .as_str()
                .context("Missing compiled interface name.")?;
            ensure!(
                !name.trim().is_empty() && names.insert(name),
                "Ambiguous faceplate interface name."
            );
            match entry["$type"].as_str() {
                Some("VCS20FaceplateProperty") if entry["isArray"] == false => {
                    if let Some(kind) = entry["typeSpecifier"].as_str().filter(|ty| {
                        matches!(
                            *ty,
                            "Bool, 0x1"
                                | "Int, 0x3"
                                | "DInt, 0x4"
                                | "USInt, 0x6"
                                | "UInt, 0x7"
                                | "UDInt, 0x8"
                                | "Real, 0xA"
                                | "LReal, 0xB"
                                | "String, 0xE"
                                | "Color, 0x502"
                        )
                    }) {
                        result.add(name, Port::Property(kind.into()))?;
                    }
                }
                Some("VCS20FaceplateTagProperty") if entry["tagPropertyType"] == "SimpleTag" => {
                    let tag = entry["localTagName"]
                        .as_str()
                        .and_then(|n| locals.get(n))
                        .context("Unknown local interface tag.")?;
                    let kind = scalar(tag).context("Unsupported local interface type.")?;
                    ensure!(
                        entry["localTag"] == tag["objectId"] && entry["tagType"] == tag["dataType"],
                        "Mismatched local interface tag."
                    );
                    result.add(name, Port::Tag(kind.into()))?;
                }
                _ => {}
            }
        }
        Ok(result)
    }
}

impl Interfaces {
    pub fn read(def: &Value) -> Result<Self> {
        let mut locals = Locals::new();
        for tag in array(&def["localTags"]) {
            if let Some(name) = tag["name"].as_str().filter(|name| !name.trim().is_empty()) {
                ensure!(
                    locals.insert(name, tag).is_none(),
                    "Ambiguous local tag name."
                );
            }
        }
        let ports = Ports::from_definition(def, &locals)?;
        let mut targets = HashMap::new();
        let mut sources = HashMap::new();
        for part in array(&def["faceplate"]["parts"]) {
            if let Some(id) = part["elementId"]
                .as_u64()
                .filter(|&id| id <= i32::MAX as u64)
            {
                sources
                    .entry(id)
                    .and_modify(|unique| *unique = false)
                    .or_insert(interface_part(part));
            }
        }
        let items = std::iter::once(&def["faceplate"]).chain(array(&def["screenItems"]));
        for owner in items {
            let mut required = Ports::default();
            let custom = &owner["properties"][".CustomProperties"];
            let container = owner["type"] == "HmiFaceplateContainer";
            let mut pending = array(&owner["parts"])
                .iter()
                .map(|p| (p, true))
                .collect::<Vec<_>>();
            while let Some((part, direct)) = pending.pop() {
                ensure!(
                    !part["events"].is_object()
                        && array(&part["events"]).is_empty()
                        && (part["dynamics"].is_null() || part["dynamics"].is_object())
                        && part["type"] != "HmiFaceplateContainer",
                    "A named faceplate part uses behavior that the viewer cannot replay."
                );
                let target = direct && container && interface_part(part);
                for (key, binding) in part["dynamics"].as_object().into_iter().flatten() {
                    let link = &binding["propertyLinkDynamic"];
                    ensure!(
                        target
                            && custom.get(format!(".{key}")).is_none()
                            && binding["dynamicType"] == "PropertyLinkDynamic"
                            && binding["flags"] == 1
                            && binding["optionalName"]["name"] == *key
                            && binding["valueConverter"].is_null()
                            && link["flags"] == 1
                            && link["sourcePropertyId"] == "_NAMED_PROPERTY_"
                            && link["sourceScreenItemElemtId"]
                                .as_u64()
                                .is_some_and(|id| sources.get(&id) == Some(&true)),
                        "Unsupported compiled part binding."
                    );
                    let Some(port @ Port::Property(_)) = link["optionalName"]["name"]
                        .as_str()
                        .and_then(|n| ports.0.get(n))
                    else {
                        bail!("Missing or unsupported parent interface property.")
                    };
                    required.add(key, port.clone())?;
                }
                for nested in array(&part["parts"]) {
                    pending.push((nested, false));
                    if nested["type"] != "HmiTagInterfacePart" {
                        continue;
                    }
                    let key = nested["propertyName"]
                        .as_str()
                        .context("Missing nested input name.")?;
                    let reference = &nested["properties"]["Tag"];
                    let tag = custom[format!(".{key}")]["Tag"]
                        .as_str()
                        .and_then(|n| locals.get(n))
                        .context("Unknown nested tag alias.")?;
                    ensure!(
                        target
                            && nested["property"] == 0
                            && reference["$type"] == "ChromID"
                            && reference["flags"] == 7
                            && reference["systemId"] == u32::MAX
                            && reference["elementId"] == 1
                            && reference["objectId"] == tag["objectId"]
                            && reference.get("detailId").is_none(),
                        "Invalid nested tag alias."
                    );
                    required.add(
                        key,
                        Port::Tag(
                            scalar(tag)
                                .context("Unsupported nested tag alias type.")?
                                .into(),
                        ),
                    )?;
                }
            }
            if !required.0.is_empty() {
                let id = item_id(owner).context("Missing nested container ID.")?;
                ensure!(
                    targets.insert(id, required).is_none(),
                    "Ambiguous nested container."
                );
            }
        }
        Ok(Self { ports, targets })
    }

    pub fn check(&self, id: &str, child: &Ports) -> Result<()> {
        if let Some(targets) = self.targets.get(id) {
            ensure!(
                targets
                    .0
                    .iter()
                    .all(|(name, expected)| child.0.get(name) == Some(expected)),
                "Nested faceplate interface kind, type or name mismatch."
            );
        }
        Ok(())
    }
}
