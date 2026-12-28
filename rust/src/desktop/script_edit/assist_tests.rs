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

fn reviewed(source: &str, property: Option<&str>) -> Analysis {
    let mut doc = fixture();
    doc.libraries.insert("source/Line/HMI tags/Test2.hmi.yml".into(),json!({"TagTables":{"Table":{"SimpleTags":{"Run":{"DataType":"Bool"},"Speed":{"DataType":"Int"},"Wide":{"DataType":"ULInt"}}}}}));
    let screen = Some(&doc.screens[0]);
    let scope = match property {
        Some(p) => Scope::property_script(screen, "Box", p),
        None => Scope::handler(screen, "Box", "item", &Value::Null),
    };
    Analysis::check(source, &scope, &Facts::read(&doc, &scope))
}

#[test]
fn advisory_findings_and_fixes_use_exact_draft_offsets() {
    let draft = "// 🐠\nconst running = Tags('Run');\nif (item.Visible) return running.Read;";
    let analysis = reviewed(draft, Some("Visible"));
    let fixes = &analysis.review.findings;
    assert_eq!(
        fixes.iter().map(|f| f.rule).collect::<Vec<_>>(),
        ["quality.method", "property.return"]
    );
    let mut fixed = draft.to_owned();
    fixed.replace_range(
        fixes[0].range.clone(),
        fixes[0].replacement.as_ref().unwrap(),
    );
    assert!(fixed.ends_with("return running.Read();"));
    fixed.push_str("\nreturn false;");
    assert!(reviewed(&fixed, Some("Visible")).review.findings.is_empty());
    assert!(
        reviewed(
            "if (item.Enabled) {return true;} else {throw new Error('test');}",
            Some("Visible")
        )
        .review
        .findings
        .is_empty()
    );
    for (body, rule) in [
        ("function nested(){return true;}", "property.return"),
        ("return 'false';", "property.type"),
        ("return Promise.resolve(true);", "property.async"),
        ("return;", "property.return"),
        (
            "if (item.Visible = false) return true; return false;",
            "quality.assignment",
        ),
    ] {
        assert!(
            reviewed(body, Some("Visible"))
                .review
                .findings
                .iter()
                .any(|f| f.rule == rule),
            "{body}"
        );
    }
}

#[test]
fn type_and_range_findings_are_advisory_and_ignore_comments_or_shadowed_apis() {
    for (body, rule) in [
        ("const h = Tags('Speed'); h.Write(32768);", "project.range"),
        ("Tags('Wide').Write(9007199254740993);", "project.precision"),
        ("Tags('Run').Write('yes');", "api.call"),
        ("item.Name = 'Renamed';", "api.readonly"),
        ("HMIRuntime.Trace();", "api.call"),
        ("if (false);", "quality.empty"),
        (
            "HMIRuntime.FileSystem.ReadFile('file','UTF-8');",
            "simulation.gap",
        ),
    ] {
        let checked = reviewed(body, None);
        assert!(
            checked.review.findings.iter().any(|f| f.rule == rule),
            "{body}"
        );
    }
    for body in [
        "// Tags('Gone').Read\nHMIRuntime.Trace('Tags(unknown)');",
        "const Tags = () => ({}); Tags('Gone').Read;",
        "Tags('Speed').Write(-32768);",
        "await Promise.resolve(1);",
    ] {
        assert!(reviewed(body, None).review.findings.is_empty(), "{body}");
    }
}

#[test]
fn spelling_corrections_never_guess_ambiguous_or_indexed_targets() {
    let a = reviewed(
        "Tags('Rnu').Reed(); Tags('Dual').Read(); Tags('Speed[5]').Read();",
        None,
    );
    let fixes = a
        .review
        .findings
        .iter()
        .filter_map(|f| f.replacement.as_deref())
        .collect::<Vec<_>>();
    assert_eq!(fixes, ["\"Run\"", "Read"]);
    assert_eq!(
        a.review
            .findings
            .iter()
            .filter(|f| f.rule == "project.uncertain")
            .count(),
        2
    );
}

#[test]
fn handles_offer_scoped_members_and_help_and_namespace_calls_can_be_checked() {
    let doc = fixture();
    let scope = Scope::module("source/Line/Scripts/Second.hmi.yml");
    let facts = Facts::read(&doc, &scope);
    let draft = "import * as h from 'Shared'; h.clac(1); const tags = Tags.CreateTagSet(); tags.Re";
    let analysis = Analysis::check(draft, &scope, &facts);
    let ctx = Context {
        facts: &facts,
        scope: &scope,
        analysis: &analysis,
    };
    assert_eq!(
        ctx.choices(draft, draft.len()..draft.len())
            .iter()
            .map(|c| c.label.as_str())
            .collect::<Vec<_>>(),
        ["Read", "ReadAsync", "Remove"]
    );
    let finding = analysis
        .review
        .findings
        .iter()
        .find(|f| f.rule == "project.export")
        .unwrap();
    assert_eq!(finding.replacement.as_deref(), Some("calc"));
    assert!(
        analysis
            .review
            .help
            .iter()
            .any(|(_, e)| e.path == "Tags.CreateTagSet")
    );
    let src =
        "/** Explanation */\nexport function motor() {return true;}\nexport function next() {}";
    let preview = syntax::preview(src, "motor").unwrap();
    assert!(preview.contains("Explanation") && !preview.contains("next"));
}

#[test]
fn navigation_preserves_unicode_line_endings_and_comments() {
    let text = "  const β = 7;\r\n  return β;\r\n";
    let second = navigation::line(text, 2).unwrap();
    assert!(text[second.start..].starts_with("  return"));
    assert!(navigation::line(text, 0).is_none());
    let last = navigation::find(text, "β", &second, false).unwrap();
    let first = navigation::find(text, "β", &last, false).unwrap();
    assert_eq!(navigation::find(text, "β", &first, true), Some(last));
    let mut draft = text.to_owned();
    let changed = navigation::comment(&draft, &(0..text.len())).apply(&mut draft);
    assert_eq!(draft, "  // const β = 7;\r\n  // return β;\r\n");
    navigation::comment(&draft, &changed).apply(&mut draft);
    assert_eq!(draft, text);
}

#[test]
fn action_switch_retains_only_draft_state_and_exports_require_matching_parameters() {
    let mut doc = fixture();
    doc.files.insert("source/Line/Screens/Home.screen.VirtualEventModule.hmi.js".into(),
        b"export async function Tap(item,x,y, modifiers, trigger) {}\nexport function Wrong(item,value) {}\nfunction Private(item,x,y,modifiers,trigger){}".to_vec());
    let params = event_params(&doc, Some(&doc.screens[0]), "Box", "Tapped");
    assert_eq!(event_exports(&doc, &doc.screens[0], &params), ["Tap"]);
    let script = json!({"kind":"script","script":"helpers.calc();","imports":[{"module":"Shared","alias":"helpers"}]});
    let ctx = egui::Context::default();
    let _ = ctx.run(Default::default(), |ctx| {
        egui::CentralPanel::default().show(ctx, |ui| {
            let id = ui.make_persistent_id("test");
            let tag = switch_action(ui, id, &script, "setTag");
            assert!(tag.get("script").is_none());
            assert_eq!(switch_action(ui, id, &tag, "script"), script);
            assert_eq!(
                switch_action(ui, id.with("other"), &tag, "script")["script"],
                ""
            );
        });
    });
}

#[test]
fn keyboard_definition_back_and_comment_work_with_a_multibyte_prefix() {
    use egui::{Key, Modifiers};
    let ctx = egui::Context::default();
    let doc = fixture();
    let code_text = "// 世界\nconst motor = 1;\nmotor";
    let mut draft = json!(code_text);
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
        let mut result = None;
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
                result = egui::TextEdit::load_state(ctx, id)
                    .unwrap()
                    .cursor
                    .char_range()
                    .map(|r| r.as_sorted_char_range());
            });
        });
        result.unwrap()
    };
    let start = frame(None);
    let found = frame(Some((Modifiers::NONE, Key::F12)));
    assert_eq!(
        found,
        "// 世界\nconst ".chars().count().."// 世界\nconst motor".chars().count()
    );
    assert_eq!(frame(Some((Modifiers::ALT, Key::ArrowLeft))), start);
    frame(Some((Modifiers::COMMAND, Key::Slash)));
    assert_eq!(draft, "// 世界\nconst motor = 1;\n// motor");
}
