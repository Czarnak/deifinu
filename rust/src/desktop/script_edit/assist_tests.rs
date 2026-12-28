use super::{
    completion::Context,
    facts::{Facts, Kind},
    syntax::{Analysis, Style},
    *,
};
fn fixture() -> Document {
    let mut doc = Document::default();
    doc.screens.push(json!({"name":"Home","sourcePath":"Line/Screens/Home.screen.hmi.yml","root":{"children":[{"name":"Box","geometry":{},"objectType":"HmiRectangle"}]}}));
    doc.screens
        .push(json!({"name":"Foreign","sourcePath":"Other/Screens/Foreign.screen.hmi.yml"}));
    doc.libraries.insert("source/LINE/HMI tags/Test.hmi.yml".into(),json!({"TagTables":{"Table":{"SimpleTags":{"欠\"量":{"DataType":"Int"},"Dual":{}}},"Second":{"SimpleTags":{"Dual":{}}}}}));
    doc.libraries.insert(
        "source/Other/HMI tags/Test.hmi.yml".into(),
        json!({"TagTables":{"Table":{"SimpleTags":{"Other":{}}}}}),
    );
    let path = "source/Line/Scripts/F.hmi.yml";
    doc.libraries.insert(
        path.into(),
        json!({"ScriptModules":{"Shared":{"ScriptFile":"F.hmi.js"}}}),
    );
    doc.manifest = json!({"contents":{"resources":[path]}});
    doc.files.insert(
        "source/Line/Scripts/F.hmi.js".into(),
        b"export function calc(count, value) {return count*value;}".to_vec(),
    );
    doc
}

#[test]
fn hints_are_scoped_to_the_owner_and_ambiguous_names_are_never_completed() {
    let doc = fixture();
    let imports = json!([{"module":"Shared","alias":"helpers"}]);
    let scope = Scope::handler(Some(&doc.screens[0]), "Box", "item, x, y", &imports);
    let facts = Facts::read(&doc, &scope);
    assert!(facts.find(Kind::Tag, "Dual").unwrap().ambiguous);
    assert!(facts.find(Kind::Tag, "Other").is_none());
    assert!(facts.find(Kind::Screen, "Foreign").is_none());
    for (before, expected) in [
        ("Tags(", "欠\"量"),
        ("Tags('Unknown').Re", "Read"),
        ("Tags(\"欠", "欠\"量"),
        ("Screen.Items('", "Box"),
        ("item.Vis", "Visible"),
        ("helpers.", "calc"),
        ("HMIRuntime.UI.SysFct.ChangeScreen(\"", "Home"),
        ("HMIRuntime.Tr", "Trace"),
    ] {
        let ctx = Context {
            facts: &facts,
            scope: &scope,
            analysis: &Analysis::read(before, scope.params),
        };
        let labels = ctx
            .choices(before, before.len()..before.len())
            .into_iter()
            .map(|c| c.label)
            .collect::<Vec<_>>();
        assert_eq!(labels, vec![expected], "{before}");
    }
    let source = "helpers.calc(1, ";
    let ctx = Context {
        facts: &facts,
        scope: &scope,
        analysis: &Analysis::read(source, scope.params),
    };
    assert_eq!(
        ctx.signature(source, source.len()).as_deref(),
        Some("helpers.calc(count, value)")
    );
}

#[test]
fn namespaces_and_import_declarations_use_declared_module_names() {
    let doc = fixture();
    let scope = Scope::module("source/Line/Scripts/Main.hmi.yml");
    let facts = Facts::read(&doc, &scope);
    let source = "import * as helpers from 'Shared';\nhelpers.ca";
    let analysis = Analysis::read(source, None);
    assert_eq!(analysis.references[0].kind, Kind::Module);
    assert_eq!(analysis.aliases["helpers"], "Shared");
    let ctx = Context {
        facts: &facts,
        scope: &scope,
        analysis: &analysis,
    };
    assert_eq!(
        ctx.choices(source, source.len()..source.len())[0].label,
        "calc"
    );
    let at = source.find("Shared").unwrap() + 1;
    assert_eq!(ctx.choices(source, at..at)[0].label, "Shared");
    assert!(
        Facts::read(&doc, &Scope::module("Scripts/Unknown.hmi.yml"))
            .find(Kind::Module, "Shared")
            .is_none()
    );
}

#[test]
fn literal_references_handle_unicode_escapes_and_shadowing() {
    let source = r#"// Tags("comment") 🐠
const value = Tags("\u6B20\"量").Read();
Tags.CreateTagSet(["B", "C"]);
Screen.Items("box");
UI.SysFct.OpenScreenInPopup("instance", "Home", 0);
return value;"#;
    let a = Analysis::read(source, Some("item"));
    assert!(a.issues.is_empty());
    assert_eq!(
        a.references
            .iter()
            .map(|r| r.name.as_str())
            .collect::<Vec<_>>(),
        ["欠\"量", "B", "C", "box", "Home"]
    );
    assert_eq!(&source[a.references[0].range.clone()], r#""\u6B20\"量""#);
    assert!(
        a.spans
            .iter()
            .any(|(s, t)| *t == Style::Keyword && &source[s.clone()] == "return")
    );
    assert!(
        Analysis::read("const Tags = () => null; Tags('fake')", None)
            .references
            .is_empty()
    );
    let broken = "/* ό */ return );";
    let invalid = Analysis::read(broken, Some("item, triggerDataSet"));
    assert!(!invalid.issues.is_empty());
    assert!(
        invalid
            .issues
            .iter()
            .all(|(r, _)| broken.get(r.clone()).is_some())
    );
    assert!(Analysis::read(&" ".repeat(128 * 1024 + 1), None).limited);
}

#[test]
fn property_snippet_and_escaped_completion_edit_only_visible_bytes() {
    let doc = fixture();
    let scope = Scope::handler(
        Some(&doc.screens[0]),
        "Box",
        "item, triggerDataSet",
        &Value::Null,
    );
    let facts = Facts::read(&doc, &scope);
    let mut source = "/* 世界 */ return ".to_owned();
    let ctx = Context {
        facts: &facts,
        scope: &scope,
        analysis: &Analysis::read(&source, scope.params),
    };
    let items = ctx.snippets(source.len()..source.len());
    assert!(
        items
            .iter()
            .all(|c| c.label != "Write tag" && c.label != "Change screen")
    );
    let selected = items
        .into_iter()
        .find(|c| c.label == "Read tag")
        .unwrap()
        .apply(&mut source);
    assert_eq!(&source[selected.clone()], "tag");
    let ctx = Context {
        facts: &facts,
        scope: &scope,
        analysis: &Analysis::read(&source, scope.params),
    };
    ctx.choices(&source, selected).remove(0).apply(&mut source);
    assert_eq!(source, r#"/* 世界 */ return Tags("欠\"量").Read()"#);
}

#[test]
fn keyboard_completion_preserves_non_ascii_and_does_not_insert_control_keys() {
    use egui::{Key, Modifiers};
    let ctx = egui::Context::default();
    let doc = fixture();
    let mut draft = json!("// μ🙂\nHMIRuntime.Tr");
    let mut frame = |key: Option<(Modifiers, Key)>| {
        let mut input = egui::RawInput::default();
        if let Some((modifiers, key)) = key {
            input.modifiers = modifiers;
            for pressed in [true, false] {
                input.events.push(egui::Event::Key {
                    key,
                    modifiers,
                    physical_key: None,
                    pressed,
                    repeat: false,
                });
            }
        }
        let _ = ctx.run(input, |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                let id = ui.make_persistent_id("javascript editor");
                ui.memory_mut(|m| m.request_focus(id));
                code(
                    ui,
                    &doc,
                    &mut draft,
                    "Demo",
                    Scope::module("source/Line/Scripts/Demo.hmi.yml"),
                );
            });
        });
    };
    frame(None);
    frame(Some((Modifiers::CTRL, Key::Space)));
    frame(Some((Modifiers::NONE, Key::Enter)));
    frame(None);
    assert_eq!(draft, "// μ🙂\nHMIRuntime.Trace");
}
