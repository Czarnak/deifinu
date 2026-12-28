use super::*;
use visual::boolean;

fn unique<'a>(r: &mut Reader<'a>, names: &mut HashSet<&'a str>) -> Result<&'a str> {
    let name = r.text()?;
    ensure!(
        !name.trim().is_empty() && name.len() <= 1024 && names.insert(name),
        "Invalid or duplicate faceplate interface name."
    );
    Ok(name)
}

fn scalar(id: u32) -> Result<&'static str> {
    Ok(match id {
        1 => "Bool",
        3 => "Int",
        4 => "DInt",
        6 => "USInt",
        7 => "UInt",
        8 => "UDInt",
        10 => "Real",
        11 => "LReal",
        14 => "String",
        _ => bail!("Unsupported faceplate scalar type {id}."),
    })
}

fn signature(r: &mut Reader<'_>, name: &str) -> Result<Value> {
    let id = r.word()?;
    let kind = match id {
        26 => "Ref",
        27 => "SRef",
        0x502 => "Color",
        _ => scalar(id)?,
    };
    let descriptor = r.word()?;
    let label = r.text()?;
    Ok(
        json!({"name":name,"typeSpecifier":format!("{kind}, 0x{id:X}"),"typeDescriptorId":descriptor,"typeDescriptorName":(!label.is_empty()).then_some(label)}),
    )
}

// Type IDs for local members have a wider vocabulary than the signature
// types. Keep structured locals as metadata, never as writable scalar aliases.
fn data_type(id: u8) -> Result<&'static str> {
    match id {
        12 => Ok("LTime"),
        30 => Ok("Struct"),
        65 => Ok("BoolArray"),
        67 => Ok("IntArray"),
        76 => Ok("LTimeArray"),
        _ => scalar(u32::from(id)),
    }
}

fn array_index(name: &str) -> Result<u32> {
    let name = name.strip_prefix('.').unwrap_or(name);
    let digits = name
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(name);
    ensure!(
        !digits.is_empty() && digits.bytes().all(|c| c.is_ascii_digit()),
        "Unsupported compiled array index."
    );
    Ok(digits.parse()?)
}

impl Capture<'_, '_> {
    fn members(
        &mut self,
        r: &mut Reader<'_>,
        parent: u8,
        depth: usize,
        ids: &mut HashSet<u32>,
        remaining: &mut usize,
    ) -> Result<Value> {
        ensure!(depth <= 8, "Compiled local tag nesting exceeds the limit.");
        let count = r.count(*remaining, 12)?;
        // Empty or malformed member lists could otherwise turn a structure
        // into a scalar for consumers that distinguish them by their children.
        ensure!(
            count > 0,
            "A structured local tag must declare its members."
        );
        *remaining -= count;
        let mut rows = Vec::new();
        let mut names = HashSet::new();
        let mut labels = HashSet::new();
        let mut indices = HashSet::new();
        for _ in 0..count {
            self.reserve(1024)?;
            ensure!(r.word()? == 0, "Unsupported local member framing.");
            let kind = r.byte()?;
            let id = r.word()?;
            ensure!(ids.insert(id), "Ambiguous local member ID.");
            let name = unique(r, &mut names)?;
            let code = r.byte()?;
            let data = data_type(code)?;
            let mut row =
                json!({"name":name,"elementId":id,"dataType":format!("ChromDataType_{data}")});
            if parent != 30 {
                // The reviewed array encoding omits $type on its scalar leaves.
                ensure!(
                    kind == 0
                        && matches!((parent, code), (65, 1) | (67, 3) | (76, 12))
                        && indices.insert(array_index(name)?),
                    "Unsupported or duplicate compiled array element."
                );
            } else {
                let label = name.strip_prefix('.').unwrap_or(name);
                ensure!(
                    !label.trim().is_empty()
                        && !label.contains(['.', '[', ']'])
                        && labels.insert(label.to_lowercase()),
                    "Ambiguous local member name."
                );
                row["$type"] = json!(match (kind, code) {
                    (0, 1 | 3 | 4 | 6 | 7 | 8 | 10 | 11 | 12 | 14) => "VCS20LocalSimpleTagMember",
                    (1, 30) => "VCS20LocalStructureTagMember",
                    (2, 65 | 67 | 76) => "VCS20LocalArrayTagMember",
                    _ => bail!("Unsupported local tag member kind or data type."),
                });
            }
            if kind == 0 {
                ensure!(r.byte()? == 0, "Unsupported local tag member flags.");
                row["flags"] = json!(0);
            } else {
                row["member"] = self.members(r, code, depth + 1, ids, remaining)?;
                if kind == 1 {
                    row["alarming"] = Value::Null;
                }
            }
            rows.push(row);
        }
        Ok(Value::Array(rows))
    }
}

impl Capture<'_, '_> {
    pub(super) fn interface(
        &mut self,
        mut r: Reader<'_>,
        entries: &[Record<'_>],
        definition: &mut Value,
    ) -> Result<()> {
        let mut locals = HashMap::new();
        let mut tags = Vec::new();
        if entries.iter().any(|e| e.kind == 336) {
            let mut reader = catalog::unique(entries, 336, 0x02000010)?.payload();
            let mut names = HashSet::new();
            let mut remaining = 65536;
            for _ in 0..reader.count(65536, 12)? {
                self.reserve(1024)?;
                ensure!(reader.word()? == 0, "Unsupported local tag framing.");
                let kind = reader.byte()?;
                let id = reader.word()?;
                let name = unique(&mut reader, &mut names)?;
                let code = reader.byte()?;
                let public = boolean(&mut reader)?;
                let data = match (kind, code) {
                    (0, code) => scalar(u32::from(code))?,
                    (1, 30) => "Struct",
                    _ => bail!("Unsupported compiled local tag kind."),
                };
                ensure!(
                    locals.insert(id, (name, data)).is_none(),
                    "Duplicate local tag ID."
                );
                let mut tag = json!({"name":name,"objectId":id,"dataType":format!("ChromDataType_{data}"),"isPublic":public});
                if kind == 0 {
                    ensure!(reader.byte()? == 0, "Unsupported local tag flags.");
                    tag["$type"] = json!("VCS20LocalSimpleTag");
                    tag["flags"] = json!(0);
                } else {
                    // Local element 1 denotes the object itself.
                    tag["$type"] = json!("VCS20LocalStructureTag");
                    tag["member"] = self.members(
                        &mut reader,
                        code,
                        1,
                        &mut HashSet::from([1]),
                        &mut remaining,
                    )?;
                    self.warnings.insert(
                        "rdf-structured-local",
                        "Structured tags and their arrays are retained for inspection only.",
                    );
                }
                tags.push(tag);
            }
            reader.end()?;
        }
        definition["localTags"] = Value::Array(tags);
        let mut names = HashSet::new();
        let mut properties = Vec::new();
        for _ in 0..r.count(65536, 8)? {
            self.reserve(1536)?;
            ensure!(r.word()? == 0, "Unsupported faceplate interface framing.");
            let kind = r.byte()?;
            let name = unique(&mut r, &mut names)?;
            let entry = match kind {
                1 => {
                    let mut entry = signature(&mut r, name)?;
                    entry["$type"] = json!("VCS20FaceplateProperty");
                    entry["range"] = Value::Null;
                    for key in ["defaultValue", "range"] {
                        let kind = r.byte()?;
                        if kind != 0 {
                            entry[key] = self.value(&mut r, kind, 0)?;
                        }
                    }
                    entry["isArray"] = json!(boolean(&mut r)?);
                    entry
                }
                2 => {
                    let code = r.byte()?;
                    let (data, kind, support) = match (r.byte()?, r.byte()?) {
                        (1, 0) => (scalar(u32::from(code))?, "SimpleTag", json!({"flags":0})),
                        // Preserve the exact opaque type object. It provides
                        // no authority to assign a device tag by name.
                        (2, 2) if code == 30 => (
                            "Struct",
                            "ComplexTag",
                            json!({"flags":2,"objectId":r.word()?}),
                        ),
                        _ => bail!("Unsupported faceplate interface tag."),
                    };
                    let id = r.word()?;
                    let &(local, expected) = locals
                        .get(&id)
                        .context("Unknown faceplate interface tag.")?;
                    ensure!(data == expected, "Faceplate interface tag type mismatch.");
                    self.reserve(local.len())?;
                    json!({"$type":"VCS20FaceplateTagProperty","name":name,"tagType":format!("ChromDataType_{data}"),"tagPropertyType":kind,"supportedStructerdTagType":support,"localTag":id,"localTagName":local})
                }
                _ => bail!("Unsupported faceplate interface kind."),
            };
            properties.push(entry);
        }
        definition["interface"] = Value::Array(properties);
        let mut events = Vec::new();
        names.clear();
        for _ in 0..r.count(65536, 6)? {
            self.reserve(512)?;
            let name = unique(&mut r, &mut names)?;
            let description = r.text()?;
            let mut params = Vec::new();
            let mut param_names = HashSet::new();
            for _ in 0..r.count(65536, 11)? {
                self.reserve(768)?;
                let name = unique(&mut r, &mut param_names)?;
                let mut param = signature(&mut r, name)?;
                param["isArray"] = json!(boolean(&mut r)?);
                params.push(param);
            }
            let mut event = json!({"name":name,"description":description});
            event["params"] = Value::Array(params);
            events.push(event);
        }
        if !events.is_empty() {
            definition["interfaceEvents"] = Value::Array(events);
        }
        r.end()
    }
}
