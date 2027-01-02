use super::*;
use std::sync::Arc;

const SAVED: &str = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";
const OUTER: &str = "Outer_V_1_0";

#[test]
fn inspection_preserves_decimal_precision_and_compares_json_values() -> Result<()> {
    let old = br#"{
        "source": "prior", "rounded": 1.00000000000000001, "integer": 1,
        "array": [0.010, -0, {"b": 1.0, "a": "\u0041"}], "order": [2, 1],
        "nested": {"value": -12.00000000000000001}, "removed": null
    }"#;
    let new = br#"{
        "source": "next", "rounded": 1, "integer": 1.0,
        "array": [1E-2, 0.000e2, {"a": "A", "b": 100e-2}], "order": [1, 2],
        "nested": {"value": -12}, "added": null
    }"#;
    assert_eq!(
        sections::changed(old, new)?,
        ["added", "nested", "order", "removed", "rounded"]
    );
    Ok(())
}

#[test]
fn desktop_token_binds_ordered_files_catalog_and_evidence() -> Result<()> {
    let saved = crate::rdf::Saved::open_for_review(&Path::new(SAVED).canonicalize()?)?;
    let mut evidence = vec![];
    let (entries, issues) = package::from_saved(&saved, &[], &mut evidence)?;
    let temp = tempfile::tempdir()?;
    let mut registry = Registry::open(&temp.path().join("registry"))?;
    // The managed producer-rdf reference payload with a stable synthetic
    // RegistryDirectory. This field is hashed verbatim, never opened here.
    registry.root = PathBuf::from(r"C:\Lab\Registry");
    let token = desktop::digest(&registry, None, &entries, &issues, &evidence)?;
    assert_eq!(
        crate::hash::hex_lower(&token),
        "b69c7f78cf045ce022128dce133c996a93289f79f8fb1aec6a27bd3954f43125"
    );
    evidence.reverse();
    assert_eq!(
        desktop::digest(&registry, None, &entries, &issues, &evidence)?,
        token
    );
    assert_ne!(
        desktop::digest(&registry, Some(OUTER), &entries, &issues, &evidence)?,
        token
    );
    Ok(())
}

#[test]
fn saved_inspection_supports_reviewed_registration_and_evidence_refresh() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut registry = Registry::open_external(&temp.path().canonicalize()?.join("store"))?;
    let saved = Path::new(SAVED).canonicalize()?;
    let types = [OUTER.to_owned()];
    let review = registry.review_saved(&saved, &types)?;
    let report = review.inspection();
    assert!(review.can_register());
    assert_eq!(report["selectedType"], OUTER);
    let definition = &report["review"]["definitions"][0];
    assert_eq!(definition["containedType"], OUTER);
    assert_eq!(
        definition["candidateHashes"],
        json!([definition["contentHash"]])
    );
    assert_eq!(definition["selectedHash"], Value::Null);
    assert_eq!(definition["requiresSelection"], false);
    assert_eq!(
        report["dependencies"][0]["dependencies"][0]["reference"]["kind"],
        "faceplate"
    );
    assert_eq!(report["differences"][0]["baselineHash"], Value::Null);
    let invalid = BTreeMap::from([(OUTER.to_owned(), "0".repeat(64))]);
    assert!(
        registry
            .add_reviewed_with_choices(&review, &invalid)
            .is_err()
    );
    assert!(!registry.root().exists());
    assert_eq!(registry.add_reviewed(&review)?["added"], 2);
    assert!(registry.add_reviewed(&review).is_err());
    let fresh = registry.review_saved(&saved, &types)?;
    assert_eq!(
        fresh.inspection()["differences"][0]["baselineHash"],
        definition["contentHash"]
    );
    assert_eq!(registry.add_reviewed(&fresh)?["added"], 0);
    Ok(())
}

#[test]
fn cli_accepts_managed_registry_and_relative_paths_without_relaxing_chooser() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("store");
    let mut store = Registry::open_external(&root)?;
    let source = Path::new(SAVED);
    let seed = store.review_saved(&source.canonicalize()?, &["Inner_V_1_1".into()])?;
    store.add_reviewed(&seed)?;
    fs::write(root.join("README.md"), "operator notes")?;
    assert!(Registry::open_external(&root).is_err());
    assert!(store.review_saved(source, &[]).is_err());

    let relative_root = temp.path().join("nested/../store");
    let (mut current, review) =
        Registry::review_saved_cli(&relative_root, source, &[OUTER.into()])?;
    assert_eq!(current.root(), store.root());
    assert_eq!(current.add_reviewed(&review)?["added"], 1);
    assert_eq!(
        fs::read_to_string(root.join("README.md"))?,
        "operator notes"
    );
    assert!(Registry::open_external(&root).is_err());
    Ok(())
}

#[test]
fn saved_review_refuses_overlaps_and_replaced_inputs() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let project = temp.path().canonicalize()?;
    let source = project.join("IM/HMI/I/1/Saved");
    for folder in ["general", "graphics", "faceplates"] {
        fs::create_dir_all(source.join(folder))?;
        for file in fs::read_dir(Path::new(SAVED).join(folder))? {
            let file = file?;
            fs::copy(file.path(), source.join(folder).join(file.file_name()))?;
        }
    }
    let nested = Registry::open_external(&source.join("registry"))?;
    let blocked = nested.review_saved(&source, &[]).err().unwrap();
    assert_eq!(
        blocked.to_string(),
        "Choose a faceplate registry outside the compiled source folder."
    );
    assert!(!nested.root().exists());

    let mut registry = Registry::open_external(&project.join("registry"))?;
    let pending = registry.review_saved(&source, &[])?;
    assert!(pending.can_register());
    fs::write(source.join("faceplates/faceplate_17.rdf"), b"replacement")?;
    assert!(registry.add_reviewed(&pending).is_err());
    assert!(!registry.root().join("catalog.json").exists());
    Ok(())
}

#[test]
fn inspection_reports_selected_baseline_conflicts_and_warning_severity() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut registry = Registry::open(&temp.path().join("registry"))?;
    let saved = Path::new(SAVED).canonicalize()?;
    let prior = registry.review_saved(&saved, &[OUTER.to_owned()])?;
    let mut old = prior.candidates()[0].clone();
    for (id, name) in [("0".repeat(64), "unselected"), ("f".repeat(64), "selected")] {
        old["contentHash"] = json!(id);
        registry.index.entries.push(id.clone());
        registry.entries.insert(
            id,
            Arc::new(Entry {
                metadata: old.clone(),
                files: BTreeMap::from([
                    (
                        "definition.json".into(),
                        serde_json::to_vec(&json!({"source": "other", (name): true}))?,
                    ),
                    ("decoded.xml".into(), vec![]),
                    ("graphics/old.png".into(), vec![1]),
                ]),
                missing: vec![],
            }),
        );
    }
    let choices = BTreeMap::from([(OUTER.into(), "f".repeat(64))]);
    registry.index.choices = choices.clone();
    let mut review = registry.review_saved(&saved, &[OUTER.to_owned()])?;
    let report = review.inspection();
    let definition = &report["review"]["definitions"][0];
    assert_eq!(definition["selectedHash"], "f".repeat(64));
    assert_eq!(definition["requiresSelection"], true);
    assert_eq!(definition["candidateHashes"].as_array().unwrap().len(), 3);
    assert!(review.validate_choices(&BTreeMap::new()).is_err());
    review.validate_choices(&choices)?;
    let diff = &report["differences"][0];
    assert_eq!(diff["baselineHash"], "f".repeat(64));
    assert_eq!(diff["changedGraphics"], 1);
    let sections = diff["changedSections"].as_array().unwrap();
    assert!(sections.contains(&json!("selected")));
    assert!(!sections.contains(&json!("source")));
    review
        .diagnostics
        .push(json!({"code": "rdf-tag-quality", "severity": 1}));
    assert!(review.can_register());
    assert_eq!(
        review.inspection()["review"]["diagnostics"][0]["severity"],
        "warning"
    );
    review
        .diagnostics
        .push(json!({"code": "unknown", "severity": 1}));
    assert!(!review.can_register());
    assert_eq!(
        registry.add_reviewed(&review).unwrap_err().to_string(),
        "Resolve capture diagnostics before registering definitions."
    );
    assert!(!registry.root().exists());
    review.diagnostics[1] = json!({"code": "rdf-tag-quality", "severity": 0});
    assert!(!review.can_register());
    assert_eq!(
        review.inspection()["review"]["diagnostics"][1]["severity"],
        "error"
    );
    Ok(())
}
