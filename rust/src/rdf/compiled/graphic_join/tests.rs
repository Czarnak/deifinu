use super::*;
use crate::rdf::compiled::graphic_screen;
use crate::rdf::{IDENTIFICATION, Saved};
use crate::vci::Workspace;
use std::fs;
use std::path::Path;

#[test]
fn static_graphic_without_compiled_name_resolves_in_the_reopened_bundle() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let saved = root.join("I/1/Saved");
    let source = Path::new("../tests/fixtures/producer-rdf/graphic-identity");
    for subdir in ["general", "graphics", "screens"] {
        fs::create_dir_all(saved.join(subdir))?;
    }
    let images = "graphics/imageLibrary_127.rdf";
    fs::copy(source.join("available.rdf"), saved.join(images))?;
    fs::copy(
        source.join("ChromIdentification.rdf"),
        saved.join(IDENTIFICATION),
    )?;
    let device = Saved::open_compiled(&saved)?;
    assert!(device.images.contains_key(&8));
    assert!(!device.identity.names.contains_key(&8));
    let (&id, _) = device
        .identity
        .screen
        .iter()
        .find(|(_, name)| *name == "Overview")
        .unwrap();
    let file = saved.join(format!("screens/screen_{id}.rdf"));
    let bytes = graphic_screen::static_fixture(device.identity.collection.unwrap(), 8, "Logo");
    fs::write(&file, bytes)?;
    let workspace = root.join("workspace");
    fs::create_dir_all(workspace.join("Panel/Screens"))?;
    fs::write(
        workspace.join("Panel/Screens/Overview.screen.hmi.yml"),
        "#Version: 2.0
Screens:
  Overview:
    ObjectType: HmiScreen
    Width: 240
    Height: 120
    Layers:
      Main:
        ObjectType: HmiLayerPart
        Items:
          Logo: {ObjectType: HmiGraphicView, Graphic: GraphicCollection.Pump}
",
    )?;
    let ws = Workspace::read(&workspace)?;
    let device = Saved::open_compiled(&saved)?;
    let (bundle, report) = device.pair(&ws, ws.build(&[], &[])?, true)?;
    assert_eq!(report["named"], 2);
    assert_eq!(report["unnamed"], 1);
    assert_eq!(report["diagnostics"], 1);
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(doc.graphics["Pump"], "graphics/Pump.png");
    assert_eq!(doc.graphics["graphic-7"], "graphics/graphic-7.svg");
    assert_eq!(doc.graphics["graphic-11"], "graphics/graphic-11.svg");

    // Both the screen and list fit separately. Reading the matching screen
    // during the join leaves exactly one byte too few for the list.
    let text = "general/textListLibrary.rdf";
    let list_bytes = fs::copy(
        Path::new("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved").join(text),
        saved.join(text),
    )?;
    let budget = saved.join(IDENTIFICATION).metadata()?.len()
        + saved.join(images).metadata()?.len()
        + file.metadata()?.len()
        + list_bytes;
    let limited = crate::rdf::read_with_budget(
        &saved,
        crate::rdf::ReadMode::Bundle,
        std::time::Instant::now(),
        budget - 1,
    )?;
    let error = limited.pair(&ws, ws.build(&[], &[])?, true).err().unwrap();
    assert_eq!(
        error.to_string(),
        "RDF input exceeds the 128 MiB cumulative read limit."
    );
    fs::remove_file(saved.join(text))?;

    fs::write(file, b"changed")?;
    assert!(device.pair(&ws, ws.build(&[], &[])?, true).is_err());
    Ok(())
}

#[test]
fn a_blank_compiled_label_still_reserves_its_id() -> Result<()> {
    let screen = json!({"Items":{"Logo":{"Graphic":"GraphicCollection.Pump"}}});
    for label in ["", "      "] {
        let joined = join(
            &[("Overview", &screen)],
            &HashMap::from([(1, "Overview".into())]),
            &HashMap::from([(7, label.into())]),
            &HashSet::from([7]),
            |_| {
                Ok(Some(Compiled {
                    statics: HashMap::from([(("Logo".into(), "Graphic"), 7)]),
                    ..Compiled::default()
                }))
            },
        )?;
        assert_eq!(joined.names[&7], label);
        assert_eq!(joined.diagnostics.len(), 1);
        assert_eq!(joined.diagnostics[0]["code"], "graphic-name-conflict");
        assert_eq!(joined.diagnostics[0]["id"], 7);
        assert_eq!(joined.diagnostics[0]["name"], "Pump");
    }
    Ok(())
}

fn converter(kind: u8, default: u32, entries: &[Option<u32>]) -> graphic_screen::Converter {
    graphic_screen::Converter {
        kind,
        default: Some(default),
        entries: entries.into(),
    }
}

#[test]
fn ambiguous_screens_are_not_opened_and_misaligned_converters_only_keep_valid_defaults()
-> Result<()> {
    let screen = json!({"Items":{
        "Lamp":{"Dynamics":{"Graphic":{"ObjectType":"HmiTagDynamic","ValueConverter":{
            "Default AS Ref":"GraphicCollection.Off",
            "Entries":{"one":{"Value AS Ref":"GraphicCollection.Green"}}
        }}}}
    }});
    let ids = HashMap::from([(1, "Overview".into())]);
    let images = HashSet::from([5, 6]);
    let duplicate = join(
        &[("Overview", &screen), ("Overview", &screen)],
        &ids,
        &HashMap::new(),
        &images,
        |_| panic!("ambiguous screen was read"),
    )?;
    assert!(duplicate.names.is_empty());
    assert_eq!(duplicate.diagnostics.len(), 4);
    for (kind, expected) in [(1, 1), (7, 0)] {
        let joined = join(
            &[("Overview", &screen)],
            &ids,
            &HashMap::new(),
            &images,
            |_| {
                Ok(Some(Compiled {
                    converters: HashMap::from([(
                        ("Lamp".into(), "Graphic"),
                        converter(kind, 5, &[Some(6), None]),
                    )]),
                    ..Compiled::default()
                }))
            },
        )?;
        assert_eq!(joined.names.len(), expected);
        assert_eq!(joined.diagnostics.len(), 2 - expected);
        assert!(!joined.names.contains_key(&6));
    }
    Ok(())
}

#[test]
fn converters_align_tag_and_expression_defaults_and_preserve_missing_slots() -> Result<()> {
    let screen = json!({
        "ValueConverters":{"State":{"Default AS Ref":"GraphicCollection.Off","Entries":{
            "zero":{"Value AS Ref":""},
            "one":{"Value AS Ref":"GraphicCollection.Green"},
            "two":{"Value AS Ref":"GraphicCollection.Red"}
        }}},
        "Layers":{"Base":{"Items":{
            "Lamp":{"Dynamics":{"Graphic":{"ObjectType":"HmiTagDynamic","ValueConverter":"State"}}},
            "Group":{"Items":{"Light":{"Dynamics":{"Expression":{
                "ObjectType":"HmiExpressionDynamic", "Property":".AlternateGraphic",
                "ValueConverter":{"Default AS Ref":"GraphicCollection.Flash","Entries":{
                    "zero":{"Value AS Ref":"GraphicCollection.Undefined"},
                    "one":{"Value AS Ref":"GraphicCollection.Bright"}
                }}
            }}}}}
        }}}
    });
    let compiled = Compiled {
        statics: HashMap::new(),
        ambiguous: HashSet::new(),
        converters: HashMap::from([
            (
                ("Lamp".into(), "Graphic"),
                converter(1, 50, &[None, Some(51), Some(52)]),
            ),
            (
                ("Light".into(), "AlternateGraphic"),
                converter(7, 60, &[None, Some(61)]),
            ),
        ]),
    };
    let mut compiled = Some(compiled);
    let result = join(
        &[("Overview", &screen)],
        &HashMap::from([(1, "Overview".into())]),
        &HashMap::new(),
        &HashSet::from([50, 51, 52, 60, 61]),
        |_| Ok(compiled.take()),
    )?;
    for (id, name) in [
        (50, "Off"),
        (51, "Green"),
        (52, "Red"),
        (60, "Flash"),
        (61, "Bright"),
    ] {
        assert_eq!(result.names[&id], name);
    }
    assert_eq!(result.diagnostics.len(), 1);
    assert_eq!(result.diagnostics[0]["name"], "Undefined");
    Ok(())
}

#[test]
fn authoritative_names_survive_conflicts_and_missing_or_ambiguous_references_are_not_guesses()
-> Result<()> {
    let screen = json!({"Items":{
        "Logo":{"Graphic":"GraphicCollection.Alternative"},
        "Duplicate":{"Graphic":"GraphicCollection.Conflicting"},
        "Missing":{"Graphic":"GraphicCollection.Absent"},
        "Ambiguous":{"Graphic":"GraphicCollection.Repeated"}
    }});
    let result = join(
        &[("Overview", &screen)],
        &HashMap::from([(1, "Overview".into())]),
        &HashMap::from([(20, "Original".into())]),
        &HashSet::from([20, 21, 22]),
        |_| {
            Ok(Some(Compiled {
                statics: HashMap::from([
                    (("Logo".into(), "Graphic"), 20),
                    (("Duplicate".into(), "Graphic"), 20),
                    (("Missing".into(), "Graphic"), 23),
                    (("Ambiguous".into(), "Graphic"), 22),
                ]),
                converters: HashMap::new(),
                ambiguous: HashSet::from(["Ambiguous".into()]),
            }))
        },
    )?;
    assert_eq!(result.names, HashMap::from([(20, "Original".to_string())]));
    assert_eq!(result.diagnostics.len(), 4);
    for (code, name) in [
        ("graphic-reference-unjoined", "Repeated"),
        ("graphic-reference-unreadable", "Absent"),
        ("graphic-name-conflict", "Alternative"),
        ("graphic-name-conflict", "Conflicting"),
    ] {
        assert!(
            result
                .diagnostics
                .iter()
                .any(|issue| issue["code"] == code && issue["name"] == name)
        );
    }
    Ok(())
}
