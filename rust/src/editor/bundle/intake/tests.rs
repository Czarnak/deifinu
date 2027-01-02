use super::*;

const SCREEN: &str = "Demo/Runtime/Screens/Desk.screen.hmi.yml";
const SOURCE: &str = "#Version: 2.0
Screens:
  Desk:
    ObjectType: HmiScreen
    Width: 900
    Height: 600
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Preview:
            ObjectType: HmiButton
            Left: 2000
            Top: 10
            Width: 300
            Height: 480
";

fn workspace(root: &Path, source: &str) -> Result<PathBuf> {
    let input = root.join("export");
    let file = input.join(SCREEN);
    fs::create_dir_all(file.parent().unwrap())?;
    fs::write(file, source)?;
    Ok(input)
}

#[test]
fn adjusts_vci_and_bundle_in_staging_without_undo_or_baseline_edits() -> Result<()> {
    for from_bundle in [false, true] {
        let dir = tempfile::tempdir()?;
        let original = if from_bundle {
            format!("\u{feff}{}", SOURCE.replace('\n', "\r\n"))
        } else {
            SOURCE.to_owned()
        };
        let input = workspace(dir.path(), &original)?;
        let bundle = dir.path().join("input.deifinu");
        let origin = if from_bundle {
            crate::vci::Workspace::read(&input)?
                .build(&[], &[])?
                .publish(&bundle, false)?;
            &bundle
        } else {
            &input
        };
        let path = dir.path().join("Test.deifinu");
        let report = create_report(&path, Some(origin))?;
        assert_eq!(report["screens"], 1);
        let entries = report["workspaceAdjustments"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["sourcePath"], SCREEN);
        assert_eq!(entries[0]["after"]["x"].as_f64(), Some(1500.0));
        let source = format!("source/{SCREEN}");
        assert_eq!(fs::read(input.join(SCREEN))?, original.as_bytes());
        if from_bundle {
            assert_eq!(fs::read(origin.join(&source))?, original.as_bytes());
        }
        assert_eq!(
            fs::read(path.join(BASELINE).join(&source))?,
            original.as_bytes()
        );
        assert_eq!(
            fs::read(path.join(&source))?,
            original.replace("Left: 2000", "Left: 1500").as_bytes()
        );
        assert!(!path.join(HISTORY).exists());
        assert!(path.join(".editor/write.lock").is_file());
        assert!(!path.join(".editor/transaction").exists());
        let view = decode_json(&fs::read(path.join("screens/0001.json"))?, "view")?;
        assert_eq!(
            view["root"]["children"][0]["children"][0]["geometry"]["x"].as_f64(),
            Some(1500.0)
        );
    }
    Ok(())
}

#[test]
fn intake_failure_after_adjustment_leaves_no_project() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let input = workspace(dir.path(), SOURCE)?;
    fs::write(
        input.join(SCREEN.replace("Desk", "Wide")),
        SOURCE
            .replace("Desk", "Wide")
            .replace("Width: 300", "Width: 2800"),
    )?;
    let path = dir.path().join("Test.deifinu");
    let err = create_report(&path, Some(&input)).unwrap_err();
    assert_eq!(error_code(&err), "workspace_intake_failed");
    assert!(err.to_string().contains("Wide"));
    assert!(!path.exists());
    assert_eq!(fs::read_dir(dir.path())?.count(), 1);
    Ok(())
}

#[test]
fn private_intake_never_replays_an_injected_transaction() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("Test.deifinu");
    create(&path, None)?;
    let transaction = path.join(".editor/transaction");
    fs::create_dir(&transaction)?;
    let foreign = transaction.join("preparing.json");
    fs::write(&foreign, b"[]")?;
    let error = lock_stage(&path).unwrap_err();
    assert_eq!(error_code(&error), "project_changed");
    assert_eq!(fs::read(foreign)?, b"[]");
    Ok(())
}

#[test]
fn unadjusted_intake_has_manifest_ordered_baselines_and_no_lock() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    for origin in [None, Some(input.as_path())] {
        let path = dir.path().join(if origin.is_some() {
            "Copy.deifinu"
        } else {
            "Empty.deifinu"
        });
        let report = create_report(&path, origin)?;
        assert!(report.get("workspaceAdjustments").is_none());
        assert!(!path.join(".editor/write.lock").exists());
        assert!(!path.join(HISTORY).exists());
        let metadata = decode_json(&fs::read(path.join(METADATA))?, METADATA)?;
        let manifest = decode_json(&fs::read(path.join(MANIFEST))?, MANIFEST)?;
        assert_eq!(report["name"], manifest["name"]);
        let sources = metadata["baseline"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["path"].clone())
            .collect::<Vec<_>>();
        let contents = &manifest["contents"];
        let mut expected = contents["sources"].as_array().unwrap().clone();
        if let Some(resources) = contents["resources"].as_array() {
            expected.extend(
                resources
                    .iter()
                    .filter(|v| v.as_str().unwrap().starts_with("source/"))
                    .cloned(),
            );
        }
        assert_eq!(sources, expected);
    }
    Ok(())
}
