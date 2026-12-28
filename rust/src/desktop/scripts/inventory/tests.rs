use super::*;
use Class::*;

fn analyze(source: &str, kind: Kind) -> Vec<scan::Function> {
    scan::analyze(source, kind, &mut 1_000_000).unwrap()
}

fn counts(expected: &[(&str, Class, usize)]) -> Counts {
    expected
        .iter()
        .map(|(api, class, n)| ((api.to_string(), *class), *n))
        .collect()
}

#[test]
fn chains_writes_optional_calls_and_discarded_javascript_members() {
    let source = r#"
        export function Down(item) {
            const runtime = HMIRuntime;
            const tag = runtime.Tags("PrivateTag");
            tag.Read();
            tag.Value++;
            item.Visible = true;
            this.Items.Item("PrivateButton").Text = "Private caption";
            UI?.SysFct?.ChangeScreen("Private screen");
            const name = item.Name;
            HMIRuntime.Trace(name.slice(2));
            return item["Name"].slice(0, 1);
        }
        export function Broken(item) { return item.UnknownProperty.slice(2); }
    "#;
    let f = analyze(source, Kind::Screen);
    assert_eq!(f.len(), 2);
    assert!(!f[0].stops);
    assert_eq!(
        f[0].uses,
        counts(&[
            ("Tags", Tier1, 1),
            ("Tags().Read", Tier1, 1),
            ("Tags().Value", Tier1, 1),
            ("Item.Visible", Tier1, 1),
            ("Screen.Items.Item", Tier1, 1),
            ("Screen.Items().Text", Tier1, 1),
            ("HMIRuntime.UI.SysFct.ChangeScreen", Tier1, 1),
            ("HMIRuntime.Trace", Tier1, 1),
            ("Item.Name", Tier1, 2)
        ])
    );
    assert_eq!(f[1].uses, counts(&[("Item.*", Unknown, 1)]));
    assert!(f[1].stops);
}

#[test]
fn handler_receivers_and_parameter_block_import_and_hoist_shadowing() {
    let source = r#"
        import * as UI from "LocalUI";
        export function Down(item, HMIRuntime) {
            HMIRuntime.Trace("shadowed parameter");
            UI.SysFct.ChangeScreen("shadowed import");
            {
                Screen.Items("shadowed block");
                const Screen = {};
                const { item } = {};
                item.Visible = false;
            }
            { var Tags; }
            Tags("shadowed var").Read();
            item.Visible = true;
            (()=> this.Items("One").Text = "First")();
            (function(){this.Items("Hidden").Visible = false;})();
        }
        export function Receive(triggerDataSet) { return triggerDataSet.Item(0).Value; }
    "#;
    let f = analyze(source, Kind::Screen);
    assert_eq!(
        f[0].uses,
        counts(&[
            ("Item.Visible", Tier1, 1),
            ("Screen.Items", Tier1, 1),
            ("Screen.Items().Text", Tier1, 1)
        ])
    );
    assert_eq!(
        f[1].uses,
        counts(&[
            ("TriggerDataSet.Item", Tier1, 1),
            ("TriggerDataSet.Item().Value", Tier1, 1)
        ])
    );
    assert_eq!(
        analyze(source, Kind::Faceplate)[0].uses,
        counts(&[("Item.Visible", Tier1, 1)])
    );
    assert!(
        analyze(source, Kind::Global)
            .iter()
            .all(|f| f.uses.is_empty())
    );
}

#[test]
fn methods_and_destructured_handles_follow_only_stable_lexical_aliases() {
    let source = r#"
        export function Down() {
            const { UI: { SysFct: { ChangeScreen: change } } } = HMIRuntime;
            const { Read: read } = Tags("PrivateTag");
            const trace = HMIRuntime.Trace;
            read(); change("Private screen"); trace("Private message");
            let unchanged = Tags.CreateTagSet(["PrivateTag"]);
            { let unchanged; unchanged = {}; }
            let reassigned = Tags.CreateTagSet(["PrivateOtherTag"]);
            [reassigned] = [{}];
            unchanged.Read();
            reassigned.Read();
        }
    "#;
    let f = analyze(source, Kind::Screen);
    assert_eq!(f.len(), 1);
    assert!(!f[0].stops);
    assert_eq!(
        f[0].uses,
        counts(&[
            ("Tags", Tier1, 1),
            ("Tags().Read", Tier1, 1),
            ("HMIRuntime.Trace", Tier1, 1),
            ("HMIRuntime.UI.SysFct.ChangeScreen", Tier1, 1),
            ("Tags.CreateTagSet", Tier1, 2),
            ("Tags.CreateTagSet().Read", Tier1, 1),
        ])
    );
}

#[test]
fn helper_gaps_propagate_without_inflating_counts_and_initialization_applies_to_all() {
    let source = r#"
        function stopHere() { HMIRuntime.UI.SysFct.ChangeScreenAsync("Private screen"); }
        export function Down() { const helper = stopHere; const alias = helper; alias(); }
        export function Up() { HMIRuntime.Trace("Private message"); }
    "#;
    let f = analyze(source, Kind::Screen);
    assert_eq!(f.len(), 3);
    assert_eq!(
        f[0].uses,
        counts(&[("HMIRuntime.UI.SysFct.ChangeScreenAsync", Gap, 1)])
    );
    assert!(f[0].stops && f[1].stops && !f[2].stops);
    assert!(f[1].uses.is_empty());
    let f = analyze(&format!("{source} stopHere();"), Kind::Screen);
    assert!(f[0].name.is_none() && f.iter().all(|f| f.stops));
}

#[test]
fn faceplate_yields_and_context_sensitive_calls() {
    let source = r#"
        export async function Generated(item) { return item.Name; }
        export async function Direct() { await Promise.resolve(); }
        async function walk(items) { for await (const item of items) return item; }
        export function Walk(items) { return walk(items); }
        export function CallsLocal() {
            const later = async () => await Promise.resolve();
            return later();
        }
        export function LeavesLocalUnused() {
            const later = async () => await Promise.resolve();
            return true;
        }
        export function Focus() {
            UI.SysFct.SetFocusOnElement("Private");
            Faceplate.RaiseEvent("Private");
            Faceplate.Items("Two").Text = "Test";
            UI.SysFct.ChangeScreen("Private");
            HMIRuntime.UserManagement.HasUserRole("Private");
        }
    "#;
    let f = analyze(source, Kind::Faceplate);
    assert!(!f[0].stops && f[1].stops && f[3].stops && f[4].stops && !f[5].stops);
    assert_eq!(f[1].uses, counts(&[("await", Gap, 1)]));
    assert_eq!(f[2].uses, counts(&[("for await", Gap, 1)]));
    assert_eq!(
        f[6].uses,
        counts(&[
            ("HMIRuntime.UI.SysFct.SetFocusOnElement", Tier1, 1),
            ("Faceplate.RaiseEvent", Tier1, 1),
            ("Faceplate.Items", Tier1, 1),
            ("Faceplate.Items().Text", Tier1, 1),
            ("HMIRuntime.UI.SysFct.ChangeScreen", Gap, 1),
            ("HMIRuntime.UserManagement.HasUserRole", User, 1)
        ])
    );
    assert!(!analyze(source, Kind::Screen)[1].stops);
}

#[test]
fn unknown_computed_members_and_private_strings_never_reach_download() -> Result<()> {
    let source = r#"
        export function PrivateHandler() {
            HMIRuntime["Trace"]("Private message");
            HMIRuntime.FileSystem.ReadFile("private/path").then(() => true);
            HMIRuntime.UI.SysFct["PrivateComputedKey"]();
            HMIRuntime["UI.SysFct.ChangeScreen"]("Private destination");
            HMIRuntime.PrivateUnknownPath.PrivateCall();
            Faceplate.Properties.PrivateInterfaceName = "hello";
            return Faceplate.Properties.PrivateInterfaceName;
        }
    "#;
    let owner = Arc::new(());
    let inv = Inventory::scan(
        BTreeMap::from([("faceplates/Private/definition.json".into(), source.into())]),
        Arc::downgrade(&owner),
    );
    assert!(inv.problems.is_empty());
    assert_eq!(
        inv.totals,
        counts(&[
            ("HMIRuntime.Trace", Tier1, 1),
            ("HMIRuntime.FileSystem.ReadFile", Unavailable, 1),
            ("HMIRuntime.UI.SysFct.*", Gap, 1),
            ("HMIRuntime.*", Unknown, 2),
            ("Faceplate.Properties.*", Tier1, 1),
            ("Faceplate.Properties.*", Gap, 1),
        ])
    );
    let bytes = inv.serialize()?;
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes)?,
        json!({"scripts":[[
            {"api":"Faceplate.Properties.*","count":2},
            {"api":"HMIRuntime.*","count":2},
            {"api":"HMIRuntime.FileSystem.ReadFile","count":1},
            {"api":"HMIRuntime.Trace","count":1},
            {"api":"HMIRuntime.UI.SysFct.*","count":1}
        ]]})
    );
    Ok(())
}

#[test]
fn export_is_new_json_only_outside_the_open_project() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let project = root.join("project");
    let nested = project.join("source");
    std::fs::create_dir_all(&nested)?;
    let inv = Inventory::default();
    let path = root.join("inventory.json");
    inv.save(&path, Some(&project))?;
    assert!(inv.save(&path, Some(&project)).is_err());
    assert_eq!(std::fs::read(path)?, inv.serialize()?);
    assert!(inv.save(&root.join("inventory.js"), None).is_err());
    assert!(
        inv.save(&nested.join("inventory.json"), Some(&project))
            .is_err()
    );
    assert!(!nested.join("inventory.json").exists());
    Ok(())
}

#[test]
fn demo_inventory_links_visible_targets_and_leaves_scripts_off() {
    let mut desk = super::super::tests::demo();
    let original = desk.tags.clone();
    let original_digest = desk.scripts.catalog.digest.clone();
    desk.scripts.review = true;
    desk.scripts.inventory.active = true;
    let ctx = egui::Context::default();
    let until = Instant::now() + Duration::from_secs(8);
    loop {
        ctx.run_ui(egui::RawInput::default(), |ui| {
            desk.script_dialogs(ui.ctx())
        })
        .drop_without_applying_deltas();
        if desk.scripts.inventory.report.is_some() {
            break;
        }
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(10));
    }
    let report = desk.scripts.inventory.report.as_ref().unwrap();
    assert!(report.problems.is_empty());
    assert!(report.totals.contains_key(&("Tags".into(), Tier1)));
    assert!(
        report
            .rows
            .iter()
            .flat_map(|row| &row.targets)
            .any(|&i| desk.scripts.catalog.bindings[i].item == "hold")
    );
    assert_eq!(desk.scripts.catalog.digest, original_digest);
    assert!(!desk.scripts.operating());
    assert_eq!(desk.tags, original);
}
