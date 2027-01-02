//! Binary examples mirror RdfFaceplateInterfaceReaderTests. The two tables
//! have independent IDs. Matching object names cannot repair a broken join.
use super::*;

fn header(bytes: &mut Vec<u8>, kind: u8, id: u32, name: &str, data: u8) {
    bytes.extend([0, 0, 0, 0, kind]);
    bytes.extend(id.to_le_bytes());
    bytes.push(name.len() as u8);
    bytes.extend(name.as_bytes());
    bytes.push(data);
}

fn structure() -> (Vec<u8>, Vec<u8>) {
    let mut local = vec![1, 0, 0, 0];
    header(&mut local, 1, 80, "State", 30);
    local.extend([1, 2, 0, 0, 0]);
    header(&mut local, 0, 81, "Ready", 1);
    local.push(0);
    header(&mut local, 2, 82, "Limits", 67);
    local.extend([1, 0, 0, 0]);
    header(&mut local, 0, 83, "[0]", 3);
    local.push(0);
    let mut interface = vec![1, 0, 0, 0, 0, 0, 0, 0, 2, 4];
    interface.extend(b"Data");
    interface.extend([30, 2, 2, 105, 0, 0, 0, 80, 0, 0, 0, 0, 0, 0, 0]);
    (local, interface)
}

fn mapped(source: &Source<'_>, local: &[u8], interface: &[u8]) -> Result<Value> {
    let file = rdf(&[(336, 0x02000010, local), (321, 0x02000010, interface)]);
    let records = catalog::roots(&file, false, source.start)?;
    let mut capture = empty(source);
    let mut result = json!({"type":"Demo","version":"1.0","compiledName":"Demo_V_1_0"});
    capture.interface(records[1].payload(), &records, &mut result)?;
    crate::bundle::validate_faceplate(&result)?;
    Ok(result)
}

#[test]
fn structured_local_array_retains_ids_without_becoming_a_scalar() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let source = source(&saved);
    let (local, interface) = structure();
    let result = mapped(&source, &local, &interface)?;
    let port = &result["interface"][0];
    assert_eq!(port["localTagName"], "State");
    assert_eq!(port["tagPropertyType"], "ComplexTag");
    assert_eq!(
        port["supportedStructerdTagType"],
        json!({"flags":2,"objectId":105})
    );
    let tag = &result["localTags"][0];
    assert_eq!(tag["objectId"], 80);
    assert_eq!(tag["$type"], "VCS20LocalStructureTag");
    assert_eq!(tag["member"][0]["$type"], "VCS20LocalSimpleTagMember");
    let array = &tag["member"][1];
    assert_eq!(array["dataType"], "ChromDataType_IntArray");
    assert_eq!(
        array["member"][0],
        json!({"name":"[0]","elementId":83,"dataType":"ChromDataType_Int","flags":0})
    );
    assert_eq!(tag["dataType"], "ChromDataType_Struct");
    assert!(
        crate::editor::StructureTags::default()
            .options(&result, "Data")
            .is_none()
    );
    let mut binding = vec![1, 0, 0, 0, 14, 0, 0, 0, 12, 0, 0, 0, 0, 1, 1];
    reference(&mut binding, u32::MAX, 80, 1);
    binding.extend([1, 0, 0, 0]);
    let file = rdf(&[(275, 0x0b000010, &binding), (293, 0x04000010, &[0; 4])]);
    let entries = catalog::roots(&file, false, source.start)?;
    let mut elements = HashMap::from([(14, json!({}))]);
    assert!(
        empty(&source)
            .dynamics(&entries, &mut elements, &result)
            .is_err()
    );
    Ok(())
}

#[test]
fn ambiguous_ids_unknown_flags_mismatched_arrays_and_excessive_depth_are_rejected() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let source = source(&saved);
    let (local, interface) = structure();
    let bad = |bytes: &[u8]| assert!(mapped(&source, bytes, &interface).is_err());
    for end in 0..local.len() {
        bad(&local[..end]);
    }
    let mut duplicate = local.clone();
    let id = duplicate.len() - 10;
    assert_eq!(duplicate[id], 83);
    duplicate[id] = 81;
    bad(&duplicate);
    let mut mismatch = local.clone();
    let last = mismatch.len() - 1;
    mismatch[last - 1] = 1;
    bad(&mismatch);
    mismatch[last - 1] = 3;
    mismatch[last] = 255;
    bad(&mismatch);
    let mut broken = interface.clone();
    broken[21] = 81;
    assert!(mapped(&source, &local, &broken).is_err());
    let mut deep = vec![1, 0, 0, 0];
    header(&mut deep, 1, 80, "State", 30);
    deep.push(1);
    for id in 2..10 {
        deep.extend([1, 0, 0, 0]);
        header(&mut deep, 1, id, "Nested", 30);
    }
    deep.extend([1, 0, 0, 0]);
    header(&mut deep, 0, 10, "Leaf", 1);
    deep.push(0);
    bad(&deep);
    Ok(())
}

#[test]
fn false_empty_and_absent_defaults_are_distinct() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let mut interface = vec![3, 0, 0, 0];
    for (name, kind, value) in [
        ("Enabled", 1u32, &[1u8, 0][..]),
        ("Count", 3, &[0][..]),
        ("Caption", 14, &[14, 0][..]),
    ] {
        interface.extend([0, 0, 0, 0, 1, name.len() as u8]);
        interface.extend(name.as_bytes());
        interface.extend(kind.to_le_bytes());
        interface.extend([0; 5]);
        interface.extend(value);
        interface.extend([0, 0]);
    }
    interface.extend([0; 4]);
    let result = mapped(&source(&saved), &[0; 4], &interface)?;
    let ports = &result["interface"];
    assert_eq!(ports[0]["defaultValue"], false);
    assert!(ports[1].get("defaultValue").is_none());
    assert_eq!(ports[2]["defaultValue"], "");
    Ok(())
}

// Named property and tag links from NativeRdfDependenciesTests.CheckNestedInterfaces.
#[test]
fn nested_part_links_require_both_verified_declarations_and_direct_local_ownership() -> Result<()> {
    let parent = json!({
        "interface":[{"$type":"VCS20FaceplateProperty","name":"PanelColor","typeSpecifier":"Color, 0x502","isArray":false}],
        "localTags":[{"$type":"VCS20LocalSimpleTag","name":"Running","objectId":7,"dataType":"ChromDataType_Bool"}],
        "faceplate":{"parts":[{"type":"HmiDynamicPropertyPart","property":52,"elementId":11}]},
        "screenItems":[{
            "type":"HmiFaceplateContainer","elementId":12,
            "properties":{"ContainedType":"Inner_V_1_0",".CustomProperties":{".State":{"Tag":"Running"}}},
            "parts":[{
                "type":"HmiDynamicPropertyPart","property":52,"elementId":13,
                "dynamics":{"Fill":{
                    "dynamicType":"PropertyLinkDynamic","flags":1,"optionalName":{"name":"Fill"},
                    "propertyLinkDynamic":{"sourceScreenItemElemtId":11,"sourcePropertyId":"_NAMED_PROPERTY_",
                        "flags":1,"optionalName":{"name":"PanelColor"}},
                    "valueConverter":null
                }},
                "parts":[{"type":"HmiTagInterfacePart","property":0,"propertyName":"State",
                    "properties":{"Tag":{"$type":"ChromID","flags":7,"systemId":4294967295u32,"objectId":7,"elementId":1}}}]
            }]
        }]
    });
    let child = json!({
        "interface":[
            {"$type":"VCS20FaceplateProperty","name":"Fill","typeSpecifier":"Color, 0x502","isArray":false},
            {"$type":"VCS20FaceplateTagProperty","name":"State","tagPropertyType":"SimpleTag","tagType":"ChromDataType_Bool","localTagName":"Enabled","localTag":1}
        ],
        "localTags":[{"$type":"VCS20LocalSimpleTag","name":"Enabled","objectId":1,"dataType":"ChromDataType_Bool"}]
    });
    let check = |outer: &Value, inner: &Value| {
        parts::Interfaces::read(outer)?.check("12", &parts::Interfaces::read(inner)?.ports)
    };
    check(&parent, &child)?;
    for defect in [
        "wrong-source-owner",
        "missing-source",
        "missing-target",
        "duplicate-target",
        "wrong-scalar-type",
        "converted",
        "other-part",
        "nested-event",
        "missing-tag",
        "wrong-tag-type",
        "external-tag",
        "array-tag",
        "malformed-dynamics",
        "container-part",
        "ambiguous-owner",
        "ambiguous-local",
        "missing-local-id",
        "negative-local-id",
    ] {
        let mut outer = parent.clone();
        let mut inner = child.clone();
        let part = &mut outer["screenItems"][0]["parts"][0];
        let ports = inner["interface"].as_array_mut().unwrap();
        match defect {
            "wrong-source-owner" => {
                part["dynamics"]["Fill"]["propertyLinkDynamic"]["sourceScreenItemElemtId"] =
                    json!(12)
            }
            "missing-source" => outer["interface"] = json!([]),
            "malformed-dynamics" => part["dynamics"] = json!([]),
            "container-part" => part["parts"][0]["type"] = json!("HmiFaceplateContainer"),
            "ambiguous-owner" => {
                let owners = outer["faceplate"]["parts"].as_array_mut().unwrap();
                owners.push(json!({"type":"HmiOtherPart","elementId":11}));
            }
            "ambiguous-local" => {
                let locals = outer["localTags"].as_array_mut().unwrap();
                locals.push(locals[0].clone());
            }
            "missing-local-id" => {
                ports[1].as_object_mut().unwrap().remove("localTag");
                inner["localTags"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("objectId");
            }
            "negative-local-id" => {
                ports[1]["localTag"] = json!(-1);
                inner["localTags"][0]["objectId"] = json!(-1);
            }
            "missing-target" => {
                ports.remove(0);
            }
            "duplicate-target" => ports.push(ports[0].clone()),
            "wrong-scalar-type" => ports[0]["typeSpecifier"] = json!("DInt, 0x4"),
            "converted" => part["dynamics"]["Fill"]["valueConverter"] = json!({}),
            "other-part" => part["property"] = json!(53),
            "nested-event" => part["parts"][0]["events"] = json!({}),
            "missing-tag" => {
                ports.remove(1);
            }
            "wrong-tag-type" => ports[1]["tagType"] = json!("ChromDataType_Int"),
            "external-tag" => part["parts"][0]["properties"]["Tag"]["systemId"] = json!(1),
            "array-tag" => {
                ports[1]["tagType"] = json!("ChromDataType_BoolArray");
                outer["localTags"][0]["dataType"] = json!("ChromDataType_BoolArray");
                inner["localTags"][0]["dataType"] = json!("ChromDataType_BoolArray");
            }
            _ => unreachable!(),
        }
        assert!(check(&outer, &inner).is_err(), "defect {defect}");
    }
    Ok(())
}
