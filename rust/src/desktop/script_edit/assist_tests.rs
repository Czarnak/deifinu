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
    let conflict =
        json!([{"module":"Unknown","alias":"helpers"},{"module":"Shared","alias":"helpers"}]);
    let scope = Scope::handler(Some(&doc.screens[0]), "Box", "item", &conflict);
    let ctx = Context {
        facts: &Facts::read(&doc, &scope),
        scope: &scope,
        analysis: &Analysis::read(source, scope.params),
    };
    assert!(ctx.module("helpers", 0).is_none());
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
            input.events.push(egui::Event::ModifiersChanged(modifiers));
            for pressed in [true, false] {
                input.events.push(egui::Event::Key {
                    key,
                    modifiers,
                    physical_key: None,
                    pressed,
                    repeat: false,
                });
            }
            input
                .events
                .push(egui::Event::ModifiersChanged(Modifiers::NONE));
        } else {
            input
                .events
                .push(egui::Event::ModifiersChanged(Modifiers::NONE));
        }
        ctx.run_ui(input, |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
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
        })
        .drop_without_applying_deltas();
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
    for source in [
        "export default function motor() {}",
        "export function motor() {",
        "export function motor() {} export function motor() {}",
    ] {
        assert!(syntax::preview(source, "motor").is_none());
    }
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
    ctx.run_ui(Default::default(), |ui| {
        egui::CentralPanel::default().show(ui, |ui| {
            let id = ui.make_persistent_id("test");
            let tag = switch_action(ui, id, &script, "setTag");
            assert!(tag.get("script").is_none());
            assert_eq!(switch_action(ui, id, &tag, "script"), script);
            assert_eq!(
                switch_action(ui, id.with("other"), &tag, "script")["script"],
                ""
            );
        });
    })
    .drop_without_applying_deltas();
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
            input.events.push(egui::Event::ModifiersChanged(modifiers));
            for pressed in [true, false] {
                input.events.push(egui::Event::Key {
                    key,
                    modifiers,
                    physical_key: None,
                    pressed,
                    repeat: false,
                });
            }
            input
                .events
                .push(egui::Event::ModifiersChanged(Modifiers::NONE));
        } else {
            input
                .events
                .push(egui::Event::ModifiersChanged(Modifiers::NONE));
        }
        let mut result = None;
        ctx.run_ui(input, |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                let id = ui.make_persistent_id("javascript editor");
                ui.memory_mut(|m| m.request_focus(id));
                code(
                    ui,
                    &doc,
                    &mut draft,
                    "Demo",
                    Scope::module("source/Line/Scripts/Demo.hmi.yml"),
                );
                result = egui::TextEdit::load_state(ui.ctx(), id)
                    .unwrap()
                    .cursor
                    .char_range()
                    .map(|r| r.as_sorted_char_range())
                    .map(|r| r.start.0..r.end.0);
            });
        })
        .drop_without_applying_deltas();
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

#[test]
fn lexical_shadows_are_limited_to_their_block_or_function() {
    let source = r#"
Tags("Run").Read();
function nested(Tags, item) {
    Tags("Missing").Read;
    item.Name = "unrelated";
}
{const {Tags} = other; Tags("NotUnified").Read;}
function hoist(){Tags("Local").Read; if(ok){var Tags;}}
try { work(); } catch (Tags) { Tags("Caught"); }
Tags("Speed").Write("wrong");
item.Name = "blocked";
"#;
    let a = reviewed(source, None);
    assert_eq!(
        a.references.iter().map(|r| &*r.name).collect::<Vec<_>>(),
        ["Run", "Speed"]
    );
    assert_eq!(
        a.review.findings.iter().map(|f| f.rule).collect::<Vec<_>>(),
        ["api.call", "api.readonly"]
    );
    let outer = source.find("Tags(").unwrap();
    let inner = source.find("Tags(\"Missing").unwrap();
    assert!(a.bindings.get("Tags", outer).is_none());
    let local = a
        .bindings
        .get("Tags", inner)
        .unwrap()
        .declaration
        .clone()
        .unwrap();
    assert_eq!(&source[local], "Tags");
}

#[test]
fn inferred_reads_and_immutable_aliases_feed_type_checks_and_return_fix() {
    let source = "const lookup=HMIRuntime.Tags; let sensor=lookup('Run'); const active=sensor.Read(); active;";
    let a = reviewed(source, Some("Visible"));
    assert_eq!(a.references.len(), 1);
    let issue = &a.review.findings[0];
    assert_eq!(issue.rule, "property.return");
    assert_eq!(issue.replacement.as_deref(), Some("return "));
    let mut fixed = source.to_owned();
    fixed.replace_range(issue.range.clone(), issue.replacement.as_ref().unwrap());
    assert!(fixed.ends_with("return active;"));
    assert!(reviewed(&fixed, Some("Visible")).review.findings.is_empty());
    assert!(
        reviewed(&fixed, Some("Text"))
            .review
            .findings
            .iter()
            .any(|f| f.rule == "property.type")
    );
    for body in [
        "Tags('Run').Write(true);",
        "Tags('Speed').Read();",
        "const x=true;",
        "const x=Tags('Run'); x.Read;",
    ] {
        assert!(
            reviewed(body, Some("Visible"))
                .review
                .findings
                .iter()
                .filter(|f| f.rule == "property.return")
                .all(|f| f.replacement.is_none()),
            "{body}"
        );
    }
    let a = reviewed("const r=Tags('Run').Read(); Tags('Speed').Write(r);", None);
    assert!(a.review.findings.iter().any(|f| f.rule == "api.call"));
    let a = reviewed(
        "let handle=Tags('Run'); handle=other; handle.Write('yes');",
        None,
    );
    assert!(a.review.findings.is_empty());
    let a = reviewed(
        "const label='now:'+new Date(); label.getFullYear(); new Date().getFullYear();",
        None,
    );
    assert_eq!(
        a.review
            .findings
            .iter()
            .filter(|f| f.rule == "js.member")
            .count(),
        1
    );
}

#[test]
fn parameter_help_counts_outer_separators_and_respects_nested_import_shadows() {
    let doc = fixture();
    let scope = Scope::module("source/Line/Scripts/Test.hmi.yml");
    let facts = Facts::read(&doc, &scope);
    let source = format!(
        "import * as h from 'Shared'; function outer(a,b,c){{}} outer('{}', Math.max(1,2), h.calc(1, 2)); function local(h){{h.clac(3);}}",
        "x".repeat(1500)
    );
    let analysis = Analysis::check(&source, &scope, &facts);
    let ctx = Context {
        facts: &facts,
        analysis: &analysis,
        scope: &scope,
    };
    let after = source.find("h.calc").unwrap();
    assert_eq!(
        ctx.signature(&source, after).as_deref(),
        Some("outer(a,b,c)")
    );
    assert_eq!(ctx.argument(after), Some(3));
    let inner = after + "h.calc(1, ".len();
    assert_eq!(
        ctx.signature(&source, inner).as_deref(),
        Some("h.calc(count, value)")
    );
    assert_eq!(ctx.argument(inner), Some(2));
    assert!(analysis.review.findings.is_empty());
    assert!(ctx.signature(&source, source.len()).is_none());
    let hidden = source.find("clac").unwrap();
    assert!(ctx.choices(&source, hidden..hidden).is_empty());
}

#[test]
fn local_alias_members_are_contextual_and_reassignment_disables_inference() {
    let mut doc = fixture();
    doc.libraries.insert("source/Line/HMI tags/Test2.hmi.yml".into(),json!({"TagTables":{"Table":{"SimpleTags":{"Run":{"DataType":"Bool"},"Speed":{"DataType":"Int"}}}}}));
    let scope = Scope::handler(Some(&doc.screens[0]), "Box", "item", &Value::Null);
    let facts = Facts::read(&doc, &scope);
    for (source, expected) in [
        ("let t=Tags('Run'); t.Re", Some("Read")),
        ("let t=Tags('Run'); t=other; t.Re", None),
        (
            "const speed=Tags('Speed').Read(); speed.toF",
            Some("toFixed"),
        ),
        (
            "const enabled=Tags('Run').Value; enabled.va",
            Some("valueOf"),
        ),
        ("const set=Tags.CreateTagSet(); set.Add(\"S", Some("Speed")),
        ("function local(Tags){} Tags(\"S", Some("Speed")),
        (
            "const t=Tags('Run'); { const t=42; t.toF }",
            Some("toFixed"),
        ),
        ("{ const onlyInside=42; } onlyIn", None),
    ] {
        let analysis = Analysis::check(source, &scope, &facts);
        let ctx = Context {
            facts: &facts,
            analysis: &analysis,
            scope: &scope,
        };
        let pos = source.trim_end_matches(" }").len();
        let options = ctx.choices(source, pos..pos);
        assert_eq!(
            options.first().map(|c| c.label.as_str()),
            expected,
            "{source}"
        );
    }
}

#[test]
fn resource_ranking_preserves_project_spelling_and_the_current_quote() {
    let mut doc = fixture();
    doc.libraries.insert("source/Line/HMI tags/Test2.hmi.yml".into(),json!({"TagTables":{"Table":{"SimpleTags":{"alarm":{},"AuxRelay":{},"line_ar":{},"Armed":{},"AR":{},"Pump's run":{}}}}}));
    let scope = Scope::handler(Some(&doc.screens[0]), "Box", "item", &Value::Null);
    let facts = Facts::read(&doc, &scope);
    let options = |source: &str, pos: usize| {
        let analysis = Analysis::check(source, &scope, &facts);
        Context {
            facts: &facts,
            scope: &scope,
            analysis: &analysis,
        }
        .choices(source, pos..pos)
    };
    let source = "Tags('aR');";
    let items = options(source, source.find("R").unwrap() + 1);
    assert_eq!(
        items.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(),
        ["AR", "Armed", "line_ar", "AuxRelay", "alarm"]
    );
    let mut source = "/* 🚥 */ Tags('pumpbad').Read();".to_owned();
    let at = source.find("bad").unwrap();
    let choice = options(&source, at).remove(0);
    choice.apply(&mut source);
    assert_eq!(source, r#"/* 🚥 */ Tags('Pump\'s run').Read();"#);
    let analysis = Analysis::check(&source, &scope, &facts);
    assert!(analysis.review.findings.is_empty());
}

#[test]
fn incomplete_nested_call_signature_and_popup_screen_position() {
    let doc = fixture();
    let scope = Scope::handler(Some(&doc.screens[0]), "Box", "item", &Value::Null);
    let facts = Facts::read(&doc, &scope);
    for source in [
        "UI.SysFct.OpenScreenInPopup('a, b', 'Ho",
        "HMIRuntime.UI.SysFct.OpenScreenInPopup(get(1,2), ",
    ] {
        let analysis = Analysis::check(source, &scope, &facts);
        let ctx = Context {
            facts: &facts,
            scope: &scope,
            analysis: &analysis,
        };
        let pos = source.len();
        assert_eq!(ctx.argument(pos), Some(2), "{source}");
        assert!(
            ctx.signature(source, pos)
                .unwrap()
                .contains("OpenScreenInPopup"),
            "{source}"
        );
        assert_eq!(ctx.choices(source, pos..pos).first().unwrap().label, "Home");
    }
}
#[test]
fn advisory_profiles_distinguish_concrete_calls_from_unknown_names() {
    for (body, rule) in [
        ("const n = 5; n();", "js.call"),
        ("const n = 5; n.toFixd();", "js.member"),
        (
            "const t = Tags('Run'); t.Write(true); t.Read();",
            "tags.timing",
        ),
        ("Tags('Run').Read(); Tags('Run').Read();", "tags.repeated"),
        ("Tags(item.Name).Read();", "project.dynamic"),
        ("window.alert(123);", "compatibility.host"),
        ("return; item.Visible = false;", "quality.unreachable"),
        ("Promise.resolve(false);", "quality.promise"),
        ("HMIRuntime.UnknownService();", "api.unknown"),
    ] {
        let analysis = reviewed(body, None);
        assert!(
            analysis.review.advisories.iter().any(|f| f.rule == rule),
            "{rule} for {body}"
        );
    }
    for body in [
        "const Tags = alias; Tags(item.Name).Read();",
        "function local(window){return window.test}",
        "Tags('Run').Write(true,1); Tags('Run').Read();",
        "Tags('Run').Write(true); Tags('Speed').Read();",
        "Tags('Run').Read(); reset(); Tags('Run').Read();",
        "Tags('Missing').Read(); Tags('Missing').Read();",
        "void Promise.resolve(1);",
        "const Promise = local; Promise.resolve(1);",
        "const warning = 'fetch(url)'; // Tags(item.Name)",
    ] {
        let analysis = reviewed(body, None);
        for f in &analysis.review.advisories {
            assert!(
                !matches!(
                    f.rule,
                    "tags.timing"
                        | "tags.repeated"
                        | "project.dynamic"
                        | "compatibility.host"
                        | "quality.promise"
                ),
                "{body} {}",
                f.rule
            );
        }
    }
}

#[test]
fn screen_context_is_advisory_in_global_modules_only() {
    let source = "export function show() { return Screen.Name; }";
    let scope = Scope::module("source/Line/Scripts/F.hmi.yml");
    let analysis = Analysis::check(source, &scope, &Facts::read(&fixture(), &scope));
    assert!(
        analysis
            .review
            .advisories
            .iter()
            .any(|a| a.rule == "api.context")
    );
    assert!(
        !reviewed("return Screen.Name;", None)
            .review
            .advisories
            .iter()
            .any(|a| a.rule == "api.context")
    );
}

#[test]
fn pending_dependencies_are_transitive_and_cannot_supply_draft_symbols() {
    let mut doc = fixture();
    let path = "source/Line/Scripts/Util.hmi.yml";
    doc.libraries.insert(
        path.into(),
        json!({"ScriptModules":{"Util":{"ScriptFile":"Util.hmi.js"}}}),
    );
    doc.manifest["contents"]["resources"]
        .as_array_mut()
        .unwrap()
        .push(json!(path));
    doc.files.insert(
        "source/Line/Scripts/Util.hmi.js".into(),
        b"import * as other from 'Shared'; export function calc(){ return other.calc(1,2); }"
            .to_vec(),
    );
    let imports = json!([{"module":"Util","alias":"helpers"}]);
    let scope = Scope::handler(Some(&doc.screens[0]), "Box", "item", &imports)
        .with_drafts(["source/Line/Scripts/F.hmi.yml"].into_iter());
    let facts = Facts::read(&doc, &scope);
    assert!(facts.find(Kind::Module, "Util").unwrap().pending);
    let code = Analysis::check("helpers.onlyInDraft();", &scope, &facts);
    assert!(
        code.review
            .advisories
            .iter()
            .any(|a| a.rule == "project.draft")
    );
    assert!(
        code.review
            .findings
            .iter()
            .any(|a| a.rule == "project.export")
    );
    let pending = Scope::module("source/Line/Scripts/Third.hmi.yml")
        .with_drafts(["source/Line/Scripts/F.hmi.yml"].into_iter());
    let code = Analysis::check(
        "import * as helper from 'Util';",
        &pending,
        &Facts::read(&doc, &pending),
    );
    assert!(
        code.review
            .advisories
            .iter()
            .any(|a| a.rule == "project.draft")
    );
    let code = Analysis::check("function test(helpers) {helpers.calc();}", &scope, &facts);
    assert!(
        !code
            .review
            .advisories
            .iter()
            .any(|a| a.rule == "project.draft")
    );
    let scope = Scope::module("source/Line/Scripts/Third.hmi.yml")
        .with_drafts(["source/Other/Scripts/F.hmi.yml"].into_iter());
    let code = Analysis::check(
        "import * as helper from 'Util';",
        &scope,
        &Facts::read(&doc, &scope),
    );
    assert!(
        !code
            .review
            .advisories
            .iter()
            .any(|a| a.rule == "project.draft")
    );
}

#[test]
fn trigger_feedback_requires_two_operations_on_one_captured_trigger() {
    let mut doc = fixture();
    doc.libraries.insert("source/Line/HMI tags/Test2.hmi.yml".into(),json!({"TagTables":{"Table":{"SimpleTags":{"Run":{"DataType":"Bool"},"Other":{"DataType":"Bool"}}}}}));
    for (binding, expected) in [
        (json!({"TagTriggerMode":"Automatic"}), true),
        (json!({"Triggers":[{"Tag":"Run"}]}), true),
        (json!({"Triggers":[{"TagName":"Other"}]}), false),
        (json!({"Triggers":[{"Cycle":"T1s"}]}), false),
    ] {
        doc.screens[0]["root"]["children"][0]["properties"]["Dynamics"]["Visible"] = binding;
        let scope = Scope::property_script(Some(&doc.screens[0]), "Box", "Visible");
        let facts = Facts::read(&doc, &scope);
        let feedback = |body| {
            Analysis::check(body, &scope, &facts)
                .review
                .advisories
                .iter()
                .any(|a| a.rule == "tags.feedback")
        };
        assert_eq!(
            feedback("const t=Tags('Run'); t.Write(!t.Read()); return true;"),
            expected
        );
        assert!(!feedback(
            "Tags('Other').Write(!Tags('Run').Read()); return true;"
        ));
        assert!(!feedback(
            "function nested(){Tags('Run').Write(false);} return Tags('Run').Read();"
        ));
        assert!(!feedback(
            "const t = Tags('Dual'); t.Write(!t.Read()); return false;"
        ));
    }
}

#[test]
fn conditional_scalar_results_flow_through_members_without_guessing_mixed_types() {
    for (body, expected) in [
        (
            "const n = item.Visible ? Tags('Speed').Read() : 0; return n.toFixed(1);",
            "string",
        ),
        (
            "const name = item.Name || 'none'; return name.trim().length;",
            "number",
        ),
        (
            "const ok = Tags('Run').Read() && item.Visible; return ok;",
            "boolean",
        ),
        ("return 'ready'.toUpperCase().startsWith('R');", "boolean"),
        ("return (false) ? 'old' : Tags('Speed').Read();", "number"),
    ] {
        for (property, kind) in [
            ("Text", "string"),
            ("Visible", "boolean"),
            ("Width", "number"),
        ] {
            let analysis = reviewed(body, Some(property));
            assert_eq!(
                analysis
                    .review
                    .findings
                    .iter()
                    .any(|f| f.rule == "property.type"),
                kind != expected,
                "{body} as {property}"
            );
        }
    }
    for body in [
        "const mixed = item.Visible ? 0 : '0'; return mixed;",
        "let n = 2; n = hidden; return n.toFixed(1);",
        "const n = unknown ? external : 2; return n.toFixed(1);",
        "const s = external.trim(); return s.length;",
        "return { toFixed: () => 'ok' }.toFixed();",
        "return 1n.toFixed();",
        "return (item.Visible ? Tags('Speed') : Tags('Run')).Read();",
    ] {
        assert!(
            !reviewed(body, Some("Visible"))
                .review
                .findings
                .iter()
                .any(|f| f.rule == "property.type"),
            "{body}"
        );
    }
}

#[test]
fn conditional_property_checks_point_to_each_reachable_mismatched_arm() {
    let source =
        "// 🚦\nreturn (item.Visible ? true : (item.Enabled ? '押' : Promise.resolve(false)));";
    let analysis = reviewed(source, Some("Visible"));
    assert_eq!(
        analysis
            .review
            .findings
            .iter()
            .map(|f| (f.rule, &source[f.range.clone()]))
            .collect::<Vec<_>>(),
        [
            ("property.type", "'押'"),
            ("property.async", "Promise.resolve(false)")
        ]
    );
    for body in [
        "return true ? true : 'bad';",
        "const Promise = local; return item.Enabled ? Promise.resolve(true) : false;",
        "return (false) ? Promise.resolve(true) : false;",
        "function local() { return item.Visible ? false : 'bad'; } return true;",
    ] {
        assert!(
            reviewed(body, Some("Visible")).review.findings.is_empty(),
            "{body}"
        );
    }
}
