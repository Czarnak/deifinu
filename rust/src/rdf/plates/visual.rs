use super::*;

pub(super) fn boolean(r: &mut Reader<'_>) -> Result<bool> {
    match r.byte()? {
        0 => Ok(false),
        1 => Ok(true),
        _ => bail!("Invalid compiled Boolean or optional name."),
    }
}

pub(super) fn name<'a>(r: &mut Reader<'a>) -> Result<Option<&'a str>> {
    boolean(r)?.then(|| r.text()).transpose()
}

impl Capture<'_, '_> {
    fn reference(&mut self, r: &mut Reader<'_>, property: u32) -> Result<Value> {
        let flags = r.byte()?;
        if flags == 0 && property != 7049 {
            return Ok(Value::Null);
        }
        if property == 7049 {
            ensure!(
                flags == 3 && r.word()? == 1,
                "Invalid child faceplate reference."
            );
            let token = self
                .source
                .identity
                .faceplates
                .get(&r.id()?)
                .context("Unknown child faceplate identity.")?;
            ensure!(
                token.len() <= 1024,
                "Child faceplate name exceeds the limit."
            );
            self.reserve(1024 + 4 * token.len())?;
            return Ok(json!(token));
        }
        ensure!(flags == 7, "Unsupported compiled reference flags.");
        let (system, owner, element) = (r.word()?, r.id()?, r.id()?);
        ensure!(
            system == self.source.identity.system,
            "Unexpected resource system."
        );
        // Never reinterpret permission identifiers as text or graphic IDs.
        if property == 100 {
            self.warnings.insert(
                "rdf-authorization-restricted",
                "Compiled authorization is retained. Protected interactions are disabled offline.",
            );
            return Ok(
                json!({"$type":"ChromID","flags":7,"systemId":system,"objectId":owner,"elementId":element}),
            );
        }
        if Some(owner) == self.source.identity.collection {
            let &(format, bytes) = self
                .source
                .graphics
                .get(&element)
                .context("Missing compiled faceplate graphic.")?;
            let path = format!("graphics/graphic_{element}.{format}");
            // Some converter rows are never bound. Keep a borrowed reference
            // until the capture knows which graphics it will write.
            self.assets.entry(path.clone()).or_insert(bytes);
            return Ok(json!({"graphic":path}));
        }
        let text = self
            .source
            .texts
            .as_ref()
            .and_then(|texts| texts.get(owner, element))
            .context("Incomplete or missing faceplate translations.")?;
        let cost = text
            .as_object()
            .context("Unsupported translation map.")?
            .iter()
            .map(|(locale, v)| locale.len() + v.as_str().map_or(0, str::len) + 128)
            .sum();
        self.reserve(cost)?;
        Ok(json!({"text":text}))
    }

    pub(super) fn value(&mut self, r: &mut Reader<'_>, kind: u8, property: u32) -> Result<Value> {
        self.reserve(256)?;
        ensure!(
            !matches!(property, 100 | 7049) || kind == 26,
            "Unsupported authorization or child property."
        );
        Ok(match kind {
            1 => json!(boolean(r)?),
            3 => json!(r.u16()? as i16),
            4 => json!(r.word()? as i32),
            6 => json!(r.byte()?),
            7 => json!(r.u16()?),
            8 => json!(r.word()?),
            10 => {
                let value = f32::from_bits(r.word()?);
                ensure!(value.is_finite(), "Invalid compiled number.");
                json!(value)
            }
            11 => {
                let value = f64::from_le_bytes(r.read(8)?.try_into()?);
                ensure!(value.is_finite(), "Invalid compiled number.");
                json!(value)
            }
            14 => json!(r.text()?),
            26 => self.reference(r, property)?,
            36 | 40 | 59 => {
                let mut values = Vec::new();
                for _ in 0..r.count(65536, if kind == 59 { 2 } else { 4 })? {
                    self.reserve(64)?;
                    values.push(match kind {
                        36 => json!(r.word()? as i32),
                        40 => json!(r.word()?),
                        _ => {
                            ensure!(r.byte()? == 1, "Unsupported compiled array reference.");
                            self.reference(r, property)?
                        }
                    })
                }
                let mut projection = json!({"$type":"ArrayOfAny"});
                projection["item"] = Value::Array(values);
                projection
            }
            _ => bail!("Unsupported compiled value type {kind}."),
        })
    }

    fn item(&mut self, r: &mut Reader<'_>, root: bool, part: bool) -> Result<(u32, Value)> {
        self.reserve(768)?;
        let kind = names::kind(r.word()?)?;
        ensure!(r.byte()? == 0, "Unsupported compiled element flags.");
        let id = r.word()?;
        ensure!(
            (id == 0) == root && (kind == "HmiScreen") == root && kind.ends_with("Part") == part,
            "Invalid compiled element hierarchy."
        );
        let count = r.count(4096, 6)?;
        if kind == "HmiTagInterfacePart" {
            ensure!(
                count == 1
                    && r.word()? == 76
                    && r.byte()? == 26
                    && r.byte()? == 7
                    && r.word()? == u32::MAX,
                "Unsupported nested tag interface."
            );
            let local = r.word()?;
            ensure!(
                r.word()? == 1 && name(r)?.is_none(),
                "Invalid nested tag interface reference."
            );
            return Ok((
                id,
                json!({"elementId":id,"type":kind,"properties":{"Tag":{"$type":"ChromID","flags":7,"systemId":u32::MAX,"objectId":local,"elementId":1}}}),
            ));
        }
        let mut properties = serde_json::Map::new();
        for _ in 0..count {
            let key = r.word()?;
            let label = if key == 4294900693 && root {
                "unnamedProperty_4294900693"
            } else {
                names::property(key)?
            };
            let format = r.byte()?;
            ensure!(
                key != 135 || (kind == "HmiGroup" && format == 40),
                "Invalid compiled group."
            );
            let value = self.value(r, format, key)?;
            let optional = name(r)?;
            ensure!(
                optional.is_none() || (optional == Some(label) && key != 2),
                "Unsupported compiled property name."
            );
            ensure!(
                properties.insert(label.into(), value).is_none(),
                "Duplicate compiled property."
            );
        }
        if let Some(child) = properties.get("ContainedType") {
            ensure!(kind == "HmiFaceplateContainer", "Invalid child container.");
            self.children.push((
                id,
                child
                    .as_str()
                    .context("Missing child faceplate name.")?
                    .to_owned(),
            ));
        } else {
            ensure!(
                kind != "HmiFaceplateContainer",
                "Missing child faceplate reference."
            );
        }
        let mut item = json!({"elementId":id,"type":kind});
        item["properties"] = Value::Object(properties);
        Ok((id, item))
    }

    // A named tag interface part belongs to a child's dynamic property part.
    // Preserve its local ID while also supplying the VCI-compatible alias.
    pub(super) fn aliases(
        &mut self,
        elements: &mut HashMap<u32, Value>,
        owners: &HashMap<u32, u32>,
        definition: &Value,
    ) -> Result<()> {
        let locals = array(&definition["localTags"])
            .iter()
            .filter(|tag| tag.get("member").is_none())
            .filter_map(|t| Some((t["objectId"].as_u64()?, t["name"].as_str()?)))
            .collect::<HashMap<_, _>>();
        let mut aliases = Vec::new();
        for (&id, element) in elements.iter() {
            if element["type"] != "HmiTagInterfacePart" {
                continue;
            }
            let key = element["propertyName"]
                .as_str()
                .context("Missing nested input name.")?;
            let parent = *owners.get(&id).context("Missing nested input owner.")?;
            let part = elements
                .get(&parent)
                .context("Missing dynamic interface part.")?;
            ensure!(
                element["property"] == 0
                    && !key.trim().is_empty()
                    && key.len() <= 1024
                    && part["type"] == "HmiDynamicPropertyPart"
                    && part["property"] == 52
                    && part["propertyName"].is_null()
                    && part["dynamics"][key].is_null(),
                "Ambiguous nested interface input."
            );
            let target = *owners
                .get(&parent)
                .context("Missing nested input container.")?;
            let local = element["properties"]["Tag"]["objectId"]
                .as_u64()
                .context("Invalid nested tag.")?;
            let name = *locals
                .get(&local)
                .context("Missing local tag for nested input.")?;
            self.reserve(512 + key.len() + name.len())?;
            aliases.push((target, format!(".{key}"), name));
        }
        aliases.sort_unstable();
        for (target, key, name) in aliases {
            let container = elements
                .get_mut(&target)
                .context("Missing nested input container.")?;
            ensure!(
                container["type"] == "HmiFaceplateContainer",
                "Invalid nested input container."
            );
            let alias = &mut container["properties"][".CustomProperties"][&key];
            ensure!(alias.is_null(), "Duplicate nested input binding.");
            *alias = json!({"Tag":name});
        }
        Ok(())
    }

    pub(super) fn visual(&mut self, entries: &[Record<'_>], definition: &mut Value) -> Result<()> {
        let mut items = catalog::unique(entries, 274, 0x06000010)?.payload();
        let mut elements = HashMap::new();
        let mut order = Vec::new();
        let mut groups = HashMap::new();
        for index in 0..items.count(65536, 13)? {
            let (id, element) = self.item(&mut items, index == 0, false)?;
            for child in array(&element["properties"]["ContainedItems"]["item"]) {
                let child = child.as_u64().context("Invalid group member.")? as u32;
                ensure!(
                    child != 0 && groups.insert(child, id).is_none(),
                    "Ambiguous group member."
                );
            }
            ensure!(
                elements.insert(id, element).is_none(),
                "Duplicate compiled element ID."
            );
            order.push(id);
        }
        items.end()?;
        ensure!(!order.is_empty(), "Missing compiled root.");
        for &id in groups.keys() {
            ensure!(elements.contains_key(&id), "Missing group member.");
            let mut current = id;
            let mut depth = 0;
            while let Some(parent) = groups.get(&current) {
                depth += 1;
                ensure!(depth <= 16, "Cyclic or too deeply nested compiled group.");
                current = *parent;
            }
        }
        let mut parts = catalog::unique(entries, 288, 0x06000010)?.payload();
        let mut children = HashMap::<u32, Vec<u32>>::new();
        let mut owners = HashMap::new();
        for _ in 0..parts.count(65536, 22)? {
            let owner = parts.word()?;
            let property = parts.word()?;
            let label = name(&mut parts)?;
            let (id, mut element) = self.item(&mut parts, false, true)?;
            element["property"] = json!(property);
            if let Some(label) = label {
                element["propertyName"] = json!(label);
            }
            ensure!(
                elements.insert(id, element).is_none(),
                "Duplicate compiled part ID."
            );
            children.entry(owner).or_default().push(id);
            owners.insert(id, owner);
        }
        parts.end()?;
        // The managed mapper attaches parts before dynamics and event handlers.
        // Keep their position while assembly below moves each part exactly once.
        for owner in children.keys() {
            elements
                .get_mut(owner)
                .context("Missing faceplate element.")?["parts"] = json!([]);
        }
        self.dynamics(entries, &mut elements, definition)?;
        self.aliases(&mut elements, &owners, definition)?;
        self.scripts(entries, &mut elements, definition)?;
        let mut screen_items = Vec::new();
        for id in order {
            let node = assemble(id, 0, &mut elements, &children)?;
            if id == 0 {
                definition["faceplate"] = node
            } else {
                screen_items.push(node);
            }
        }
        ensure!(elements.is_empty(), "Detached or cyclic faceplate parts.");
        definition["screenItems"] = Value::Array(screen_items);
        Ok(())
    }
}

fn assemble(
    id: u32,
    depth: usize,
    elements: &mut HashMap<u32, Value>,
    children: &HashMap<u32, Vec<u32>>,
) -> Result<Value> {
    ensure!(depth <= 16, "Faceplate parts too deeply nested.");
    let mut node = elements.remove(&id).context("Missing faceplate element.")?;
    if let Some(parts) = children.get(&id) {
        node["parts"] = Value::Array(
            parts
                .iter()
                .map(|&child| assemble(child, depth + 1, elements, children))
                .collect::<Result<_>>()?,
        );
    }
    Ok(node)
}
