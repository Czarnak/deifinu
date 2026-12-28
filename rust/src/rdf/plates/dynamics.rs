//! Tables are private to a definition. Resolve each local ID and bound each
//! expansion of a shared converter before copying its rows into a binding.
use super::*;
use visual::{boolean, name};

struct Converter {
    value: Value,
    cost: usize,
}

fn local(r: &mut Reader<'_>, tags: &HashMap<u32, &str>) -> Result<(u32, Value)> {
    ensure!(
        r.byte()? == 7 && r.word()? == u32::MAX,
        "External faceplate tag reference."
    );
    let id = r.word()?;
    ensure!(
        r.word()? == 1 && tags.contains_key(&id),
        "Missing or structured local faceplate tag."
    );
    Ok((
        id,
        json!({"flags":7,"systemId":u32::MAX,"objectId":id,"elementId":1}),
    ))
}

fn exact(number: u64) -> Value {
    if number > (1 << 53) - 1 {
        json!(number.to_string())
    } else {
        json!(number)
    }
}

impl Capture<'_, '_> {
    fn datum(&mut self, r: &mut Reader<'_>) -> Result<Value> {
        let kind = r.byte()?;
        self.value(r, kind, 0)
    }

    fn row(&mut self, reader: &mut Reader<'_>, table: u8) -> Result<Value> {
        let length = reader
            .word()?
            .checked_sub(4)
            .context("Invalid compiled mapping length.")?;
        let mut r = reader.slice(length as usize)?;
        self.reserve(1024)?;
        let kind = r.byte()?;
        let name = match (table, kind) {
            (1, 2) => "VCS20RangeMappingEntry",
            (5, 3) => "VCS20BitMappingEntry",
            (6, 1) => "VCS20SimpleMappingEntry",
            _ => bail!("Unsupported or mismatched compiled mapping condition."),
        };
        let mut row = json!({"$type":name});
        row["value"] = self.datum(&mut r)?;
        let flashing = boolean(&mut r)?;
        row["flashing"] = json!(flashing);
        row["alternateValue"] = self.datum(&mut r)?;
        let rate = r.byte()?;
        ensure!(
            !flashing || rate == 1,
            "Unsupported compiled mapping flash rate."
        );
        row["rate"] = if rate == 1 {
            json!("Medium")
        } else {
            json!(rate.to_string())
        };
        match kind {
            2 => {
                ensure!(r.byte()? == 1, "Unsupported range mapping mode.");
                row["rangeType"] = json!("Range");
                row["from"] = self.datum(&mut r)?;
                row["to"] = self.datum(&mut r)?;
            }
            3 => {
                let condition = u64::from_le_bytes(r.read(8)?.try_into()?);
                let relevant = u64::from_le_bytes(r.read(8)?.try_into()?);
                ensure!(
                    relevant.is_power_of_two() && (condition == 0 || condition == relevant),
                    "Invalid single-bit mapping."
                );
                row["condition"] = exact(condition);
                row["relevant"] = exact(relevant);
            }
            _ => {
                ensure!(r.byte()? == 14, "Invalid compiled expression row.");
                row["condition"] = json!(r.text()?);
            }
        }
        r.end()?;
        Ok(row)
    }

    fn converters(&mut self, mut r: Reader<'_>) -> Result<HashMap<u32, Converter>> {
        let mut converters = HashMap::new();
        for _ in 0..r.count(65536, 11)? {
            let before = self.remaining;
            self.reserve(768)?;
            let id = r.word()?;
            ensure!(
                id != 0 && !converters.contains_key(&id),
                "Invalid or duplicate converter ID."
            );
            let kind = r.byte()?;
            let condition = match kind {
                1 => "Range",
                5 => "SingleBit",
                6 => "Expression",
                _ => bail!("Unsupported compiled converter type."),
            };
            let mut table = json!({"conditionType":condition});
            table["defaultValue"] = self.datum(&mut r)?;
            let count = r.count(4096, 5)?;
            if count == 1 {
                table["mappingEntry"] = self.row(&mut r, kind)?;
            } else if count > 1 {
                table["mappingEntry"] = Value::Array(
                    (0..count)
                        .map(|_| self.row(&mut r, kind))
                        .collect::<Result<_>>()?,
                );
            }
            let expression = r.text()?;
            let mut value =
                json!({"objectId":id,"expression":(!expression.is_empty()).then_some(expression)});
            value["mappingTable"] = table;
            let cost = (before - self.remaining).max(serde_json::to_vec(&value)?.len());
            converters.insert(id, Converter { value, cost });
        }
        r.end()?;
        Ok(converters)
    }

    fn converter_id(&self, r: &mut Reader<'_>, expression: bool) -> Result<Option<u32>> {
        let id = match r.byte()? {
            0 => 0,
            1 if r.word()? == u32::MAX => 0,
            3 if expression && r.word()? == self.source.identity.system => r.word()?,
            7 if r.word()? == u32::MAX => {
                let id = r.word()?;
                ensure!(r.word()? == 0, "Invalid compiled converter element.");
                id
            }
            _ => bail!("Invalid compiled converter reference."),
        };
        ensure!(id != 0 || !expression, "Missing expression converter.");
        Ok((id != 0).then_some(id))
    }

    pub(super) fn dynamics(
        &mut self,
        entries: &[Record<'_>],
        elements: &mut HashMap<u32, Value>,
        definition: &Value,
    ) -> Result<()> {
        let converters = self.converters(catalog::unique(entries, 293, 0x04000010)?.payload())?;
        let tags = array(&definition["localTags"])
            .iter()
            .filter(|tag| tag.get("member").is_none())
            .filter_map(|t| Some((t["objectId"].as_u64()? as u32, t["name"].as_str()?)))
            .collect::<HashMap<_, _>>();
        let mut r = catalog::unique(entries, 275, 0x0b000010)?.payload();
        for _ in 0..r.count(65536, 11)? {
            self.reserve(2048)?;
            let target = r.word()?;
            let property = r.word()?;
            let optional = name(&mut r)?;
            let key = optional.unwrap_or(names::property(property)?);
            ensure!(
                !matches!(property, 100 | 7049 | 135 | 2)
                    && !matches!(
                        key,
                        "Authorization" | "ContainedType" | "ContainedItems" | "Name"
                    ),
                "Dynamic authorization or identity properties are unsupported."
            );
            ensure!(
                !key.trim().is_empty()
                    && key.len() <= 1024
                    && (property == 0 || key == names::property(property)?),
                "Unsupported dynamic property name."
            );
            let mut binding = json!({"flags":u8::from(optional.is_some()),"valueConverter":null});
            if let Some(name) = optional {
                binding["optionalName"] = json!({"name":name});
            }
            let kind = r.byte()?;
            match kind {
                1 => {
                    ensure!(r.byte()? == 1, "Invalid dynamic tag reference.");
                    let (id, reference) = local(&mut r, &tags)?;
                    ensure!(boolean(&mut r)?, "Indirect compiled tag binding.");
                    let quality = boolean(&mut r)?;
                    let direction = match r.byte()? {
                        0 => "toProperty",
                        1 => {
                            self.warnings.insert("rdf-bidirectional-write","Bidirectional RDF tag writes are unsupported in the offline viewer.");
                            "biDirectional"
                        }
                        _ => bail!("Unsupported compiled tag direction."),
                    };
                    if quality {
                        self.warnings.insert(
                            "rdf-tag-quality",
                            "RDF tag quality propagation is unsupported in the offline viewer.",
                        );
                    }
                    self.reserve(tags[&id].len())?;
                    binding["dynamicType"] = json!("TagDynamic");
                    binding["tagDynamic"] = json!({"tag":{"name":tags[&id],"refType":"ID","idRef":reference},"isDirect":true,"affectsCurrentQuality":quality,"direction":direction,"twoWay":false});
                }
                3 => {
                    ensure!(r.byte()? == 7, "Unsupported list reference.");
                    let (system, owner, element) = (r.word()?, r.id()?, r.id()?);
                    ensure!(
                        system == 1 || system == self.source.identity.system,
                        "Unexpected list system."
                    );
                    let graphic = key.to_ascii_lowercase().ends_with("graphic");
                    let list =
                        json!({"flags":7,"systemId":system,"objectId":owner,"elementId":element});
                    ensure!(
                        self.source.lists.contains(&list, graphic),
                        "Missing or ambiguous compiled resource list."
                    );
                    let (_, tag) = local(&mut r, &tags)?;
                    binding["dynamicType"] = json!("ResourceListDynamic");
                    binding["resourceListDynamic"] = json!({"resourceList":list,"tag":tag});
                }
                4 => {
                    let source = r.word()?;
                    ensure!(
                        elements.contains_key(&source) && r.word()? == 0,
                        "Unsupported compiled property link."
                    );
                    let field = name(&mut r)?.context("Missing compiled property link name.")?;
                    ensure!(
                        !field.trim().is_empty() && field.len() <= 1024,
                        "Invalid compiled property link name."
                    );
                    binding["dynamicType"] = json!("PropertyLinkDynamic");
                    binding["propertyLinkDynamic"] = json!({"sourceScreenItemElemtId":source,"sourcePropertyId":"_NAMED_PROPERTY_","flags":1,"optionalName":{"name":field}});
                }
                7 => {
                    binding["dynamicType"] = json!("ExpressionDynamic");
                    let mut references = Vec::new();
                    for _ in 0..r.count(4096, 13)? {
                        self.reserve(512)?;
                        references.push(local(&mut r, &tags)?.1);
                    }
                    if !references.is_empty() {
                        binding["expressionDynamic"]["tag"] = Value::Array(references);
                    }
                }
                2 => bail!("Compiled script dynamization triggers are unsupported."),
                6 => bail!("Standalone compiled flashing conditions are unsupported."),
                _ => bail!("Unsupported compiled binding kind {kind}."),
            }
            if let Some(id) = self.converter_id(&mut r, kind == 7)? {
                ensure!(kind != 3, "Unsupported conversion on a compiled list.");
                let converter = converters
                    .get(&id)
                    .context("Missing compiled value converter.")?;
                ensure!(
                    kind != 7 || converter.value["mappingTable"]["conditionType"] == "Expression",
                    "Expression converter type mismatch."
                );
                self.reserve(converter.cost)?;
                binding["valueConverter"] = converter.value.clone();
            }
            let item = elements
                .get_mut(&target)
                .context("Unknown dynamic binding target.")?;
            ensure!(
                item["dynamics"][key].is_null(),
                "Duplicate compiled property binding."
            );
            item["dynamics"][key] = binding;
        }
        r.end()
    }
}
