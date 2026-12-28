use super::*;
use serde_json::json;

fn messages(report: &Report) -> Vec<&str> {
    report.trace.iter().map(|t| t.message.as_str()).collect()
}

fn call(source: &str) -> Call {
    Call {
        source: Some(source.into()),
        function: "Run".into(),
        screen: "Main".into(),
        item: "Button".into(),
        tags: BTreeMap::from([("Count".into(), json!(2)), ("Enabled".into(), json!(true))]),
        items: BTreeMap::from([("Button".into(), json!({"Width":42}))]),
        writable: BTreeMap::from([(
            "Button".into(),
            super::super::scope::writable_fields("HmiButton"),
        )]),
        ..Call::default()
    }
}

#[test]
fn isolated_modules_retain_state_but_read_the_latest_snapshot() -> Result<()> {
    let mut engine = Engine::new()?;
    let mut first = call(
        r#"
        import {next} from "Counter";
        const handle = Tags("Count");
        export async function Run(item) {
            await Promise.reject("handled").catch(() => undefined);
            await Promise.resolve();
            handle.Write(handle.Read() + next());
            Promise.resolve().then(() => HMIRuntime.Trace(item.Name));
        }
    "#,
    );
    first.globals.insert(
        "Counter".into(),
        "let count=0; export function next(){ return ++count; }".into(),
    );
    let mut update = first.clone();
    update.source = None;
    update.globals.clear();
    update.tags.insert("Count".into(), json!(10));
    let report = engine.invoke(first.clone())?;
    assert_eq!(report.writes[0].value, 3);
    assert_eq!(messages(&report), ["Button"]);
    assert_eq!(engine.invoke(update)?.writes[0].value, 12);
    first.context = 1;
    assert_eq!(engine.invoke(first)?.writes[0].value, 3);
    Ok(())
}

#[test]
fn tags_cache_direct_modes_sets_and_triggers() -> Result<()> {
    let mut input = call(
        r#"
        export function Run(item, samples) {
            const set = Tags.CreateTagSet(["Count","Enabled"]);
            set.Read();
            set(0).Value++;
            set.Item("Count").Write();
            const cached = Tags("Count").Read();
            const direct = Tags("Count").Read(Tags.Enums.hmiReadType.hmiReadDirect);
            Tags.SysFct.InvertBitInTag(set(1),0);
            Tags.SysFct.IncreaseTag("Count", 4);
            if (samples.Count === 1 && samples(0).HasChanged) {
                return [cached, direct, samples.Item("Count").Value, Tags("Enabled").Read()].join("/");
            }
        }
    "#,
    );
    input.property = true;
    input
        .samples
        .insert("Count".into(), json!({"Value":2, "HasChanged":true}));
    let report = Engine::new()?.invoke(input)?;
    assert_eq!(report.result, Some(json!("2/3/2/false")));
    assert_eq!(report.writes[1].value, false);
    assert_eq!(report.writes[2].previous, 3);
    assert_eq!(report.writes[2].value, 7);
    Ok(())
}

#[test]
fn navigation_roles_and_item_effects() -> Result<()> {
    let mut input = call(
        r#"
        export function Run(item, value) {
            if (item.Name === Item.Name && HMIRuntime.UserManagement.HasUserRole("Operator")) {
                Screen.Items("Button").Text = Screen.Name + value;
                item.Width += 5;
                Item.ForeColor = HMIRuntime.Math.RGB(255,0,0);
                UI.SysFct.ChangeScreen("Next", "~");
                HMIRuntime.UI.SysFct.SetFocusOnElement("./Back");
            }
        }
    "#,
    );
    input.args.push(json!(12));
    input.roles.push("Operator".into());
    let report = Engine::new()?.invoke(input)?;
    assert!(
        matches!(&report.navigation[..], [super::super::protocol::Navigation::Change{screen,window}] if screen=="Next" && window=="~")
    );
    assert_eq!(report.focus.as_deref(), Some("./Back"));
    assert_eq!(report.properties[0].value, "Main12");
    assert_eq!(report.properties[1].value, 47);
    assert_eq!(report.properties[2].value, 0xffff0000u32);
    Ok(())
}

#[test]
fn no_compilation_or_platform_capabilities() -> Result<()> {
    let input = call(
        r#"
        export function Run() {
            const functions = [function(){}, async function(){}, function*(){}, async function*(){}];
            for (const f of functions) if (f.constructor !== undefined) throw "constructor";
            for (const key of ["eval","Function","require","process","fetch","Worker","std","os","WebAssembly","Atomics"]) {
                if (typeof globalThis[key] !== "undefined") throw key;
            }
            HMIRuntime.FileSystem.ReadFile("sample").then(() => HMIRuntime.Trace("unexpected"));
            HMIRuntime.Trace("continued");
        }
    "#,
    );
    let report = Engine::new()?.invoke(input)?;
    assert_eq!(messages(&report), ["continued"]);
    assert_eq!(report.issues.len(), 1);
    Ok(())
}

#[test]
fn rejects_external_imports_gaps_oversized_reports_and_unsettled_promises() {
    for source in [
        "import 'node:fs'; export function Run() {}",
        "import './Counter'; export function Run() {}",
        "import 'https://example.invalid'; export function Run() {}",
        "export function Run(){ return import('node:fs'); }",
        "export function Run(){ UI.SysFct.ChangeScreenNext(); }",
        "export function Run(){ return new Promise(() => {}); }",
        "export function Run(){ Promise.resolve().then(() => { throw 'unhandled'; }); }",
        "export function Run(){ HMIRuntime.Trace('a'.repeat(2049)); }",
        "export function Run(){ for(let i=0;i<1025;i++) Tags('Count').Write(i); }",
    ] {
        let mut input = call(source);
        input
            .globals
            .insert("Counter".into(), "export const x=1;".into());
        assert!(Engine::new().unwrap().invoke(input).is_err(), "{source}");
    }
}

#[test]
fn signed_bits_and_wide_tag_values_are_exact() -> Result<()> {
    let mut input = call(
        r#"
        export function Run() {
            Tags.SysFct.SetBitInTag("Count", 15);
            Tags.SysFct.IncreaseTag("Big", 1);
            const tag = Tags("Count");
            tag.Write(123456, Tags.Enums.hmiWriteType.hmiWriteWait);
            HMIRuntime.Trace(tag.ErrorDescription);
            Tags("Count").Write("INT#16#2A");
        }
    "#,
    );
    input.types.insert("Count".into(), "Int".into());
    input
        .types
        .insert("Big".into(), "ChromDataType_ULInt".into());
    input
        .tags
        .insert("Big".into(), json!("18446744073709551614"));
    let report = Engine::new()?.invoke(input)?;
    assert_eq!(report.writes[0].value, -32766);
    assert_eq!(report.writes[1].value, "18446744073709551615");
    assert_eq!(report.writes[2].value, 42);
    assert_eq!(report.writes.len(), 3);
    assert_eq!(messages(&report), ["Conversion not allowed."]);
    Ok(())
}

#[test]
fn interrupt_stops_an_endless_handler() -> Result<()> {
    let mut input = call("export function Run(){while(true) {}}");
    let instance = Instance::new(&mut input, Instant::now() + TIME_LIMIT)?;
    let deadline = Instant::now() + Duration::from_millis(100);
    let error = instance.invoke(input, deadline).unwrap_err();
    assert!(error.to_string().contains("timed out"));
    Ok(())
}

#[test]
fn timer_delivery_uses_fresh_snapshots_and_honors_cancellation() -> Result<()> {
    let mut engine = Engine::new()?;
    let mut input = call(
        r#"
        const timers = HMIRuntime.Timers;
        export function Run(item) {
            let ticks = 0;
            const interval = timers.SetInterval(async () => {
                await Promise.resolve();
                Tags("Count").Write(Tags("Count").Read() + ++ticks);
                if (ticks === 2) timers.ClearInterval(interval);
            }, 50);
            timers.SetTimeout(() => { item.Text = String(item.Width); }, 100);
        }
    "#,
    );
    let report = engine.invoke(input.clone())?;
    let [repeat, once] = report.timers.as_slice() else {
        panic!("missing timers")
    };
    assert!(repeat.repeat && !once.repeat && repeat.id > 0 && once.id > repeat.id);
    assert_eq!((repeat.delay, once.delay), (Some(50), Some(100)));
    input.source = None;
    input.function.clear();
    input.tags.insert("Count".into(), json!(10));
    input.timer = Some(repeat.id);
    assert_eq!(engine.invoke(input.clone())?.writes[0].value, 11);
    input.timer = Some(once.id);
    input.items.insert("Button".into(), json!({"Width":80}));
    assert_eq!(engine.invoke(input.clone())?.properties[0].value, "80");
    assert!(engine.invoke(input.clone())?.properties.is_empty());
    input.timer = Some(repeat.id);
    let report = engine.invoke(input.clone())?;
    assert_eq!(report.writes[0].value, 12);
    assert_eq!(report.timers[0].id, repeat.id);
    assert_eq!(report.timers[0].delay, None);
    assert!(engine.invoke(input)?.writes.is_empty());
    Ok(())
}

#[test]
fn read_only_faceplate_properties_follow_current_instance() -> Result<()> {
    let mut engine = Engine::new()?;
    let mut input = call(
        r#"
        const p = Faceplate.Properties;
        export function Run() {
            if ("motor.RPM" in p) HMIRuntime.Trace(p["motor.RPM"]);
        }
        export function Change() { p["motor.RPM"] = 2; }
    "#,
    );
    input.faceplate = true;
    input
        .faceplate_properties
        .insert("motor.RPM".into(), json!(123));
    assert_eq!(messages(&engine.invoke(input.clone())?), ["123"]);
    input.source = None;
    input
        .faceplate_properties
        .insert("motor.RPM".into(), json!(456));
    assert_eq!(messages(&engine.invoke(input.clone())?), ["456"]);
    input.function = "Change".into();
    assert!(engine.invoke(input).is_err());
    Ok(())
}

#[test]
fn failed_context_is_discarded_after_limits_or_trap() -> Result<()> {
    for source in [
        "export function Run(){for(let i=0;i<65;i++) HMIRuntime.Timers.SetTimeout(()=>{},10)}",
        "export function Run(){return Run();}",
        "export function Run(){return 'x'.repeat(64*1024*1024);}",
        "export function Run(){Object.prototype.toJSON = () => ({login:true});}",
        "export function Run(){throw new Error('test')}",
    ] {
        let mut engine = Engine::new()?;
        assert!(engine.invoke(call(source)).is_err(), "{source}");
        assert!(engine.instances.is_empty());
    }
    Ok(())
}

#[test]
fn raises_snapshot_only_in_a_faceplate_and_limits_fanout() -> Result<()> {
    let mut input = call(
        r#"
        export function Run() {
            const values = {Code:17, Colors:[1, 2]};
            Faceplate.RaiseEvent("Pulse", values);
            values.Colors[0] = 9;
            values.Code = 20;
            Faceplate.RaiseEvent("Reset");
        }
    "#,
    );
    assert!(Engine::new()?.invoke(input.clone()).is_err());
    input.faceplate = true;
    let report = Engine::new()?.invoke(input)?;
    assert_eq!(report.raised[0].name, "Pulse");
    assert_eq!(report.raised[0].payload, json!({"Code":17,"Colors":[1,2]}));
    assert_eq!(report.raised[1].payload, json!({}));
    for body in [
        "for(let i=0;i<65;i++) Faceplate.RaiseEvent('Reset')",
        "Faceplate.RaiseEvent('Pulse', {Code:NaN})",
        "Faceplate.RaiseEvent('Pulse', {Colors:[,2]})",
        "Faceplate.RaiseEvent('Pulse', {get Code(){return 1;}})",
    ] {
        let mut input = call(&format!("export function Run() {{ {body} }}"));
        input.faceplate = true;
        assert!(Engine::new()?.invoke(input).is_err(), "{body}");
    }
    Ok(())
}

#[test]
fn malformed_ui_calls_return_invalid_argument_without_reporting_effects() -> Result<()> {
    let report = Engine::new()?.invoke(call(
        r#"export function Run() {
            const ui = UI.SysFct;
            HMIRuntime.Trace([
                ui.OpenScreenInPopup("Details","Details",true,"",3.5,0,false),
                ui.OpenScreenInPopup("Details","Details",true,"",0,-2147483649,false),
                ui.OpenScreenInPopup("Details","Details",true,"",0,0,"yes"),
                ui.SetLanguage(4294967296),
                ui.ChangeScreen("Main", {}),
                ui.SetFocusOnElement(123)
            ].join("/"));
        }"#,
    ))?;
    assert_eq!(messages(&report), ["2/2/2/2/2/2"]);
    assert_eq!(report.issues.len(), 6);
    assert!(report.language.is_none() && report.navigation.is_empty() && report.focus.is_none());
    Ok(())
}

#[test]
fn faceplate_records_are_read_only_and_declared_unresolved_is_distinct_from_unknown() -> Result<()>
{
    let mut engine = Engine::new()?;
    let mut input = call(
        r#"
        const props=Faceplate.Properties;
        export function Run() {
            const o=props.Options;
            HMIRuntime.Trace([props["Exact.Name"], props["Title Text"]["pl-PL"],
                "Unresolved" in props, props.Unresolved===undefined,
                "Unknown" in props, Reflect.set(o.child,"enabled",false),o.child.enabled,
                Object.getPrototypeOf(o)===null, Object.isFrozen(o.child), o["__proto__"].ok
            ].join("/"));
        }
        export function Missing(){ return props.Unknown; }
    "#,
    );
    input.faceplate = true;
    input.faceplate_properties = BTreeMap::from([
        ("Exact.Name".into(), json!(4)),
        (
            "Title Text".into(),
            json!({"en-US":"Title","pl-PL":"Napis"}),
        ),
        ("Unresolved".into(), json!(null)),
        (
            "Options".into(),
            json!({"child":{"enabled":true},"__proto__":{"ok":true}}),
        ),
    ]);
    assert_eq!(
        messages(&engine.invoke(input.clone())?),
        ["4/Napis/true/true/false/false/true/true/true/true"]
    );
    input.source = None;
    input.function = "Missing".into();
    assert!(engine.invoke(input).is_err());
    Ok(())
}

#[test]
fn marker_readback_and_trace_severity_cross_the_bridge_as_typed_values() -> Result<()> {
    use super::super::protocol::Severity;
    let line = |source: &str| {
        let mut input = call(source);
        input.writable.insert(
            "Button".into(),
            super::super::scope::writable_fields("HmiLine"),
        );
        input
    };
    let report = Engine::new()?.invoke(line(r#"
        export function Run(item) {
            item.StartType = "HmiLineEnd.ReversedArrow";
            item.EndType = "empty-circle";
            HMIRuntime.Trace(item.StartType + "/" + item.EndType, HMIRuntime.Enums.hmiSeverity.Warning);
            HMIRuntime.Trace("no level");
            HMIRuntime.Trace("detail",1);
            HMIRuntime.Trace("error",3);
            HMIRuntime.Trace("fatal",4);
        }
    "#))?;
    assert_eq!(report.properties[0].value, 3);
    assert_eq!(report.properties[1].value, 5);
    assert_eq!(report.trace[0].message, "3/5");
    assert_eq!(
        report.trace.iter().map(|t| t.severity).collect::<Vec<_>>(),
        [
            Severity::Warning,
            Severity::Info,
            Severity::Verbose,
            Severity::Error,
            Severity::Fatal
        ]
    );
    for body in [
        "item.EndType = 4;",
        "item.StartType = 1.5;",
        "HMIRuntime.Trace('bad', 5);",
    ] {
        let source = format!("export function Run(item) {{ {body} }}");
        assert!(Engine::new()?.invoke(line(&source)).is_err());
    }
    Ok(())
}

#[test]
fn ordered_popup_reports_are_bounded_and_cannot_set_their_own_group() -> Result<()> {
    use super::super::protocol::Navigation;
    let report = Engine::new()?.invoke(call(
        r#"
        export function Run() {
            UI.SysFct.OpenScreenInPopup("A","Main");
            UI.SysFct.OpenScreenInPopup("B","Main");
            UI.SysFct.ClosePopup("/A");
        }
    "#,
    ))?;
    assert!(
        matches!(&report.navigation[..],[Navigation::Popup(a),Navigation::Popup(b),Navigation::Close(c)]
        if a.name=="A" && b.name=="B" && c=="/A" && a.group==0 && b.group==0)
    );
    let mut forged = serde_json::to_value(report)?;
    forged["navigation"][0]["popup"]["group"] = json!(1);
    assert!(serde_json::from_value::<Report>(forged).is_err());
    assert!(
        Engine::new()?
            .invoke(call(
                r#"
        export function Run() {
            for(let i=0;i<65;i++) UI.SysFct.ClosePopup("/A");
        }
    "#
            ))
            .is_err()
    );
    Ok(())
}
