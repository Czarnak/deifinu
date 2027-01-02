use super::*;
use tempfile::tempdir;

const DEVICE: &str = "Demo/Panel";
const MAIN: &str = "Demo/Panel/Screens/Main.screen.hmi.yml";
const MODULE: &str = "Demo/Panel/Screens/Main.screen.VirtualEventModule.hmi.js";
const DETAIL: &str = "Demo/Panel/Screens/Area/Detail.screen.hmi.yml";
const TAGS: &str = "Demo/Panel/HMI tags/Test.hmi.yml";

fn screen(name: &str, target: &str) -> Vec<u8> {
    format!(
        "\u{feff}#Version: 2.0\r\nScreens:\r\n  {name}:\r\n    ObjectType: HmiScreen\r\n    Layers:\r\n      Front:\r\n        Items:\r\n          Window: {{ ObjectType: HmiScreenWindow, Screen: '{target}' }}\r\n"
    ).into_bytes()
}

#[test]
fn accepts_only_confirmed_roots_their_companions_and_non_screen_resources() {
    let mut capture = Capture::default();
    let files = BTreeMap::from([
        (MAIN.into(), screen("Main", "Detail")),
        (MODULE.into(), b"// preserved".to_vec()),
        (DETAIL.into(), screen("Detail", "Main")),
        (TAGS.into(), b"#Version: 2.0\nTagTables: {}".to_vec()),
        ("Demo/Panel/Screens/Other.hmi.js".into(), vec![]),
        (
            "Demo/Panel/Screens/Area/Detail.screen.TextLibrary.hmi.yml".into(),
            vec![],
        ),
        (
            "Demo/Panel/Extra/Other.screen.hmi.yml".into(),
            screen("Other", "Main"),
        ),
        (
            "Demo/Panel/Extra/Other.screen.VirtualEventModule.hmi.js".into(),
            vec![],
        ),
        ("Demo/Panel/Image.bin".into(), vec![255]),
    ]);
    let confirmed = capture
        .accept(
            files,
            DEVICE,
            &["Main".into(), "Main".into()],
            &[
                ("Main".into(), MAIN.to_uppercase().replace('/', "\\")),
                ("Detail".into(), DETAIL.into()),
            ],
        )
        .unwrap();
    assert_eq!(confirmed, ["Main"]);
    assert_eq!(capture.files().len(), 4);
    assert_eq!(capture.files()[MAIN], screen("Main", "Detail"));
    assert_eq!(capture.files()[MODULE], b"// preserved");
    assert_eq!(capture.files()[TAGS], b"#Version: 2.0\nTagTables: {}");
    assert_eq!(capture.files()["Demo/Panel/Image.bin"], [255]);
    assert_eq!(capture.missing(), ["Detail"]);
}

#[test]
fn ambiguous_claims_wrong_paths_and_invalid_or_mismatched_roots_are_not_confirmed() {
    let reported = ("Main".to_owned(), MAIN.to_owned());
    for (bytes, claims) in [
        (
            screen("Main", "X"),
            vec![reported.clone(), reported.clone()],
        ),
        (screen("Main", "X"), vec![("Main".into(), DETAIL.into())]),
        (screen("Main", "X"), vec![("main".into(), MAIN.into())]),
        (screen("main", "X"), vec![reported.clone()]),
        (b"Screens: { Main: {} }".to_vec(), vec![reported.clone()]),
        (
            b"#Version: 2.0\nScreens: { Main: {}, Other: {} }".to_vec(),
            vec![reported],
        ),
    ] {
        let mut capture = Capture::default();
        let confirmed = capture
            .accept(
                BTreeMap::from([(MAIN.into(), bytes), (MODULE.into(), vec![])]),
                DEVICE,
                &["Main".into()],
                &claims,
            )
            .unwrap();
        assert!(confirmed.is_empty());
        assert!(capture.files().is_empty());
        assert!(capture.missing().is_empty());
    }
}

#[test]
fn window_references_preserve_plain_scalar_names_without_changing_projection_types() {
    let stage = tempdir().unwrap();
    for (target, property) in [
        ("123", json!(123)),
        ("00123", json!("00123")),
        ("True", json!(true)),
        ("FALSE", json!(false)),
        ("Null", Value::Null),
        ("~", Value::Null),
    ] {
        let main = String::from_utf8(screen("Main", "Target"))
            .unwrap()
            .replace("Screen: 'Target'", &format!("Screen: {target}"));
        let mut capture = Capture::default();
        capture
            .accept(
                BTreeMap::from([(MAIN.into(), main.into_bytes())]),
                DEVICE,
                &["Main".into()],
                &[("Main".into(), MAIN.into())],
            )
            .unwrap();
        assert_eq!(capture.missing(), [target]);
        capture
            .accept(
                BTreeMap::from([(DETAIL.into(), screen(&format!("'{target}'"), "Main"))]),
                DEVICE,
                &[target.into()],
                &[(target.into(), DETAIL.into())],
            )
            .unwrap();
        assert!(capture.missing().is_empty());
        let ws = capture
            .finish(stage.path(), &stage.path().join("Demo.ap21_1"), None, false)
            .unwrap();
        let plan = ws.plan(&["Main".into()], &[]).unwrap();
        assert_eq!(plan["screens"].as_array().unwrap().len(), 2, "{target}");
        let root = &ws.sources[MAIN].document["Screens"]["Main"];
        assert_eq!(
            root["Layers"]["Front"]["Items"]["Window"]["Screen"],
            property
        );
    }
}

#[test]
fn only_resolves_literals_in_their_scope_across_batches_in_ordinal_order() {
    let mut capture = Capture::default();
    let module = "UI.SysFct.ChangeScreen('detail', ''); UI.SysFct.ChangeScreen('𐀀', ''); UI.SysFct.ChangeScreen('\u{e000}', ''); UI.SysFct.ChangeScreen(variable, '');";
    capture
        .accept(
            BTreeMap::from([
                (MAIN.into(), screen("Main", "Detail")),
                (MODULE.into(), module.as_bytes().to_vec()),
            ]),
            DEVICE,
            &["Main".into()],
            &[("Main".into(), MAIN.into())],
        )
        .unwrap();
    assert_eq!(capture.missing(), ["Detail", "detail", "𐀀", "\u{e000}"]);
    let nested = "Demo/Panel/Screens/Area/Screens/Other.screen.hmi.yml";
    let confirmed = capture
        .accept(
            BTreeMap::from([
                (DETAIL.into(), screen("Detail", "MAIN")),
                (nested.into(), screen("Other", "Main")),
            ]),
            DEVICE,
            &["Other".into(), "Detail".into()],
            &[
                ("Detail".into(), DETAIL.into()),
                ("Other".into(), nested.into()),
            ],
        )
        .unwrap();
    assert_eq!(confirmed, ["Other", "Detail"]);
    assert_eq!(capture.missing(), ["Main", "𐀀", "\u{e000}"]);
}

#[test]
fn rejects_aliases_escapes_and_batch_overwrites_without_partial_merge() {
    let mut capture = Capture::default();
    capture
        .accept(
            BTreeMap::from([
                (MAIN.into(), screen("Main", "Detail")),
                (TAGS.into(), vec![1]),
            ]),
            DEVICE,
            &["Main".into()],
            &[("Main".into(), MAIN.into())],
        )
        .unwrap();
    for invalid in [
        TAGS.to_lowercase(),
        DETAIL.to_uppercase(),
        "Demo/Panel/../secret".into(),
        "Demo/Panel2/extra.hmi.yml".into(),
    ] {
        let files = BTreeMap::from([(DETAIL.into(), screen("Detail", "Main")), (invalid, vec![])]);
        assert!(
            capture
                .accept(
                    files,
                    DEVICE,
                    &["Detail".into()],
                    &[("Detail".into(), DETAIL.into())]
                )
                .is_err()
        );
        assert_eq!(capture.files().len(), 2);
        assert_eq!(capture.files()[TAGS], [1]);
        assert_eq!(capture.missing(), ["Detail"]);
    }
}

#[test]
fn accepted_files_share_one_limit_across_worker_batches() {
    let mut capture = Capture {
        bytes: 64 * MIB - 1,
        ..Capture::default()
    };
    capture
        .accept(BTreeMap::from([(TAGS.into(), vec![1])]), DEVICE, &[], &[])
        .unwrap();
    let result = capture.accept(
        BTreeMap::from([("Demo/Panel/Test.bin".into(), vec![2])]),
        DEVICE,
        &[],
        &[],
    );
    assert!(result.unwrap_err().to_string().contains("64 MiB"));
    assert_eq!(capture.files().len(), 1);
    assert!(
        capture
            .accept(BTreeMap::new(), "Demo/Other", &[], &[])
            .is_err()
    );
}

#[test]
fn final_workspace_uses_only_captured_bytes_and_explicit_live_metadata() {
    let temp = tempdir().unwrap();
    let stage = temp.path().join("workspace");
    std::fs::create_dir(&stage).unwrap();
    let project = temp.path().join("missing/Demo.ap21_1");
    let mut capture = Capture::default();
    capture
        .accept(
            BTreeMap::from([(MAIN.into(), screen("Main", "Detail"))]),
            DEVICE,
            &["Main".into()],
            &[("Main".into(), MAIN.into())],
        )
        .unwrap();
    let ws = capture
        .finish(&stage, &project, Some("Synthetic panel"), true)
        .unwrap();
    assert!(!ws.from_folder());
    assert_eq!(
        ws.requested_root,
        Some(std::path::absolute(&stage).unwrap())
    );
    assert_eq!(ws.root, stage.canonicalize().unwrap());
    assert_eq!(
        ws.live_project,
        Some(temp.path().canonicalize().unwrap().join("missing"))
    );
    assert_eq!(ws.live_device_type.as_deref(), Some("Synthetic panel"));
    assert!(ws.live_compiled);
    assert!(ws.live_saved.is_none());
    assert_eq!(ws.sources[MAIN].bytes, screen("Main", "Detail"));
}
