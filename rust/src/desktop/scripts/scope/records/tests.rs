use super::*;
use crate::scripts::{
    engine::Engine,
    protocol::Write,
    tests::{demo, drain, run},
};

const TABLE: &str = "source/Simulator/HMI tags/Demo.hmi.yml";

fn structured() -> Desk {
    let mut desk = demo();
    let table = &mut desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"];
    table["StructureTags"] = json!({"Record":{
        "ObjectType":"HmiStructureTag","DataType":"StructRef",
        ".Active":{"DataType":"Bool","StartValue":false},
        ".Nested":{"DataType":"Struct","Members":{"Ready":{"DataType":"Bool","StartValue":false}}},
        ".Bits":{"DataType":"Int","InitialValue":0}
    }});
    table["ArrayTags"] = json!({
        "Array":{"DataType":"IntArray","Members":{"0":{"DataType":"Int","StartValue":8},"1":{"DataType":"Int","StartValue":9}}},
        "Buffer":{"DataType":"RefArray",".3":{"DataType":"Struct",".Code":{"DataType":"Int","InitialValue":2}}}
    });
    let inventory = Inventory::read(&desk.doc, Some("simulator"));
    desk.tags.extend(inventory.start);
    desk
}

fn script(desk: &Desk, source: &str) -> Result<Call> {
    let s = TagScope::read(&desk.doc, &desk.doc.screens[0])?;
    let binding = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .find(|b| b.item == "hold")
        .unwrap();
    let mut call = snapshot_at(desk, binding, &s.types, &vec![])?;
    s.records.expose(&mut call);
    call.source = Some(source.to_owned());
    call.function = "Run".into();
    call.property = true;
    Ok(call)
}

#[test]
fn detached_reads_follow_the_scalar_cache_but_never_write_back_objects() -> Result<()> {
    // Mirrors scriptRuntime.test.ts, including TagSet cache and direct reads.
    let desk = structured();
    let mut call = script(
        &desk,
        r#"
        export function Run(item, samples) {
            const handle = Tags("Record");
            const local = handle.Read();
            local.Nested.Ready = true;
            const another = handle.Read();
            const cached = Tags.CreateTagSet(["Record", "Array[1]"]);
            Tags("Record.Active").Write(true);
            cached.Read();
            const latest = handle.Read(1);
            samples("Record").Value.Nested.Ready = true;
            const refused = handle.Write(latest);
            const array = Tags("Array");
            return [local.Nested.Ready, another.Nested.Ready, cached(0).Value.Active,
                latest.Active, handle.Read().Nested.Ready, cached(1).Value,
                refused, array.Read() === undefined, array.Write({0:12}) !== 0,
                Tags("Buffer[3]").Read().Code].join("/");
        }
    "#,
    )?;
    call.samples
        .insert("Record".into(), json!({"Value":null,"HasChanged":true}));
    let report = Engine::new()?.invoke(call)?;
    assert_eq!(
        report.result,
        Some(json!("true/false/false/true/false/9/2/true/true/2"))
    );
    assert_eq!(report.writes.len(), 1);
    assert_eq!(report.writes[0].name, "Record.Active");
    assert_eq!(report.writes[0].value, true);
    assert_eq!(report.issues.len(), 3);
    assert!(
        !report
            .reads
            .iter()
            .any(|name| name == "Record.Nested.Ready")
    );
    assert_eq!(desk.tags["Record.Active"], false);
    Ok(())
}

#[test]
fn automatic_and_named_parent_observers_receive_updated_values_from_a_placed_alias() {
    for auto in [true, false] {
        let mut desk = structured();
        let children = desk.doc.screens[0]["root"]["children"]
            .as_array_mut()
            .unwrap();
        let left = children
            .iter_mut()
            .find(|o| o["id"] == "toggle-left")
            .unwrap();
        left["properties"][".CustomProperties"][".InputBits"]["Tag"] = json!("Record.Bits");
        let hint = children.iter_mut().find(|o| o["id"] == "hint").unwrap();
        let mut dynamic =
            json!({"ObjectType":"HmiScriptDynamic","Script":"VirtualTriggerModule.CheckRecord"});
        if auto {
            dynamic["TagTriggerMode"] = json!("Automatic");
        } else {
            dynamic["Triggers"] = json!([{"Tag":"Record"}]);
        }
        hint["properties"]["Dynamics"] = json!({"Visible":dynamic});
        let source = desk
            .doc
            .files
            .get_mut("source/Simulator/Screens/Main.screen.VirtualTriggerModule.hmi.js")
            .unwrap();
        source.extend_from_slice(
            br#"
          export function CheckRecord(item, samples) {
            const sample = samples("Record");
            const record = sample ? sample.Value : Tags("Record").Read();
            HMIRuntime.Trace("Record = " + record.Bits);
            return (!sample || sample.HasChanged) && record.Bits === 1;
          }
        "#,
        );
        desk.scripts = Scripts::install(&desk.doc);
        run(&mut desk);
        let trace = |desk: &Desk| {
            desk.scripts
                .trace
                .iter()
                .filter(|t| t.message.contains("Record = "))
                .count()
        };
        assert_eq!(trace(&desk), usize::from(auto));
        desk.fire("toggle-left", "Down", vec![]);
        drain(&mut desk);
        assert!(
            desk.scripts.problems.is_empty(),
            "{:?}",
            desk.scripts.problems
        );
        assert_eq!(desk.tags["Record.Bits"], 1);
        assert_eq!(desk.tags["LeftBits"], 0);
        assert_eq!(trace(&desk), usize::from(auto) + 1);
        let preview = desk.scripts.preview.as_ref().unwrap();
        let hint = nodes(preview)
            .into_iter()
            .find(|item| item["id"] == "hint")
            .unwrap();
        assert_eq!(hint["properties"]["Visible"], true);
    }
}

#[test]
fn notifications_are_limited_to_captured_ancestors_and_the_changed_leaf() -> Result<()> {
    let desk = structured();
    let tags = TagScope::read(&desk.doc, &desk.doc.screens[0])?;
    let mut session = Session {
        records: tags.records,
        ..Default::default()
    };
    session.watched.insert(
        1,
        ["Buffer", "Buffer[3]", "Buffer[3].Code", "Array", "Record"]
            .map(String::from)
            .into(),
    );
    session
        .watched
        .insert(2, ["Buffer[3].Neighbor".to_string()].into());
    session.changed("Buffer[3].Code", 3, None)?;
    let queued = session.queue.pop_front().unwrap();
    assert_eq!(queued.index, 1);
    assert_eq!(
        queued.changes,
        ["Buffer", "Buffer[3]", "Buffer[3].Code"]
            .map(String::from)
            .into()
    );
    assert!(session.queue.is_empty());
    session.changed("Record.NotDeclared", 0, None)?;
    assert!(session.queue.is_empty());
    Ok(())
}

#[test]
fn worker_cannot_write_whole_tags_introduce_fake_leaves_or_supply_objects() -> Result<()> {
    let mut desk = structured();
    let mut session = Session::default();
    session.mount(
        &desk.doc,
        0,
        &desk.scripts.catalog,
        &desk.inputs,
        &desk.scripts.overlays.locals,
        1,
    )?;
    let index = desk
        .scripts
        .catalog
        .bindings
        .iter()
        .position(|b| b.item == "hold")
        .unwrap();
    let call = script(&desk, "")?;
    let pending = || Pending {
        context: 0,
        request: Request {
            timer: None,
            index,
            depth: 1,
            args: vec![],
            changes: Default::default(),
        },
        tags: call.tags.clone(),
        writable: call.writable.clone(),
        changed: BTreeSet::new(),
    };
    for (name, value) in [
        ("Record", json!(false)),
        ("Record.Bits", json!({})),
        ("Record.Bits", json!(65536)),
        ("Record.NotDeclared", json!(false)),
        ("Array", json!([0, 1])),
        ("Array[1]", json!(null)),
    ] {
        let report = Report {
            writes: vec![
                Write {
                    name: "Pressed".into(),
                    previous: json!(false),
                    value: json!(true),
                },
                Write {
                    name: name.into(),
                    previous: call.tags.get(name).cloned().unwrap_or_default(),
                    value,
                },
            ],
            ..Report::default()
        };
        assert!(
            desk.replay(&mut session, pending(), report).is_err(),
            "{name}"
        );
        assert_eq!(desk.tags["Pressed"], false);
    }
    assert!(desk.writes.is_empty());
    Ok(())
}

#[test]
fn ambiguous_protected_partial_and_oversized_shapes_are_never_read_as_records() -> Result<()> {
    let mut desk = structured();
    let full = script(&desk, "")?;
    assert!(full.records.contains_key("Record"));
    assert!(!full.tags.contains_key("Array"));
    assert!(full.tags.contains_key("Array[1]"));
    desk.tags.remove("Record.Active");
    assert!(!script(&desk, "")?.records.contains_key("Record"));
    desk.tags.insert("Record.Active".into(), json!(false));
    desk.doc.libraries.insert(
        "source/Other/HMI tags/Other.hmi.yml".into(),
        json!({"TagTables":{"Other":{"SimpleTags":{"record.bits":{"DataType":"Int"}}}}}),
    );
    let duplicate = script(&desk, "")?;
    assert!(!duplicate.records.contains_key("Record"));
    assert!(!duplicate.tags.contains_key("Record.Bits"));
    desk.doc
        .libraries
        .remove("source/Other/HMI tags/Other.hmi.yml");
    let table = &mut desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"];
    table["StructureTags"]["Record"][".Nested"]["ReadOnly"] = json!("True");
    let hidden = script(&desk, "")?;
    assert!(!hidden.tags.contains_key("Record"));
    assert!(!hidden.tags.contains_key("Record.Nested.Ready"));
    assert_eq!(hidden.tags["Record.Active"], false);
    let table = &mut desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"];
    table["StructureTags"]["Record"]["Members"] = json!({"Active":{"DataType":"Bool"}});
    assert!(!script(&desk, "")?.tags.contains_key("Record.Active"));
    let table = &mut desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"];
    let mut wide = json!({"DataType":"Struct"});
    for i in 0..MAX_NODES {
        wide[format!(".f{i}")] = json!({"DataType":"Int"});
    }
    table["StructureTags"]["Wide"] = wide;
    let s = TagScope::read(&desk.doc, &desk.doc.screens[0])?;
    assert!(!s.records.contains("Wide"));
    assert!(s.types.contains_key("Wide.f0"));
    let inventory = Inventory::read(&desk.doc, None);
    let first = inventory
        .tables
        .iter()
        .flat_map(|t| &t.tags)
        .find(|tag| tag.name == "Buffer")
        .unwrap();
    assert!(
        TagScope::default()
            .include(first, &inventory, &BTreeSet::new(), 0, &mut 1)
            .is_err()
    );
    Ok(())
}

#[test]
fn parent_notifications_skip_siblings_and_blocked_aliases() -> Result<()> {
    let mut desk = structured();
    let mut updated = desk.tags.clone();
    updated.insert("Record.Nested.Ready".into(), json!(true));
    let tags = TagScope::read(&desk.doc, &desk.doc.screens[0])?;
    assert!(tags.records.changed("Record", &desk.tags, &updated));
    assert!(tags.records.changed("Record.Nested", &desk.tags, &updated));
    assert!(!tags.records.changed("Record.Active", &desk.tags, &updated));
    assert!(!tags.records.changed("Buffer[3]", &desk.tags, &updated));
    let left = desk.doc.screens[0]["root"]["children"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|o| o["id"] == "toggle-left")
        .unwrap();
    left["properties"][".CustomProperties"][".InputBits"]["Tag"] = json!("Record.Bits");
    desk.scripts = Scripts::install(&desk.doc);
    let at = |desk: &Desk| -> Result<Call> {
        let binding = desk
            .scripts
            .catalog
            .bindings
            .iter()
            .find(|b| b.item == "toggle-left" && b.faceplate.is_some())
            .unwrap();
        let tags = TagScope::read(&desk.doc, &desk.doc.screens[0])?;
        let mut call = snapshot_at(desk, binding, &tags.types, &vec![])?;
        tags.records.expose(&mut call);
        Ok(call)
    };
    let allowed = at(&desk)?;
    assert_eq!(allowed.tags["Bits"], 0);
    assert!(allowed.records.is_empty() && !allowed.tags.contains_key("Record.Active"));
    desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"]["StructureTags"]["Record"]["Authorization"] =
        json!("Operator");
    let blocked = at(&desk)?;
    assert!(!blocked.tags.contains_key("Bits"));
    let call = script(&desk, "")?;
    assert!(call.tags.keys().all(|key| !key.starts_with("Record")));
    desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"]["ReadOnly"] = json!("1");
    let call = script(&desk, "")?;
    assert!(call.records.is_empty() && call.tags.keys().all(|key| key.starts_with('@')));
    Ok(())
}

#[test]
fn explicit_structure_types_and_record_keys_are_data_only() -> Result<()> {
    let mut desk = structured();
    let table = &mut desk.doc.libraries.get_mut(TABLE).unwrap()["TagTables"]["Demo"];
    table["StructureTags"]["Drive"] = json!({"StructureType":"Motor",".__proto__":{"DataType":"Int"},".constructor":{"DataType":"Int"}});
    desk.tags.insert("Drive.__proto__".into(), json!(7));
    desk.tags.insert("Drive.constructor".into(), json!(2));
    let mut call = script(
        &desk,
        r#"
        export function Run() {
            const record = Tags("Drive").Read();
            const was = record.__proto__;
            record.__proto__ = {other:9};
            const next = Tags("Drive").Read();
            return [Object.getPrototypeOf(record) === null, was, record.constructor,
                typeof next.other, next.__proto__].join("/");
        }
    "#,
    )?;
    let report = Engine::new()?.invoke(call.clone())?;
    assert_eq!(report.result, Some(json!("true/7/2/undefined/7")));
    assert!(report.writes.is_empty());
    call.records
        .get_mut("Drive")
        .unwrap()
        .insert("cycle".into(), "Drive".into());
    assert!(Engine::new()?.invoke(call).is_err());
    Ok(())
}
