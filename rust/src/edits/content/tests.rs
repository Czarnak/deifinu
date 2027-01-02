use super::*;

const TAGS: &str = "source/Station/Runtime/HMI tags/Test.hmi.yml";
const EXISTING: &str = "#Version: 2.0\r\nTagTables:\r\n  Test:\r\n    SimpleTags:\r\n      Existing:\r\n        ObjectType: HmiSimpleTag\r\n        DataType: DInt\r\n        StartValue: 17 # legacy spelling\r\n        Active: False\r\n      Plc:\r\n        ObjectType: HmiSimpleTag\r\n        DataType: DInt\r\n        SymbolicAddress: DB.Status\r\n    StructureTags:\r\n      Structure:\r\n        ObjectType: HmiStructureTag\r\n";

fn run(files: Value, baseline: Value, ops: Value) -> Value {
    edit(&json!({"files":files,"baseline":[],"tagBaseline":baseline,"operations":ops})).unwrap()
}

#[test]
fn legacy_tag_edits_preserve_comments_siblings_and_endings() {
    let files = json!({TAGS:EXISTING});
    let result = run(
        files.clone(),
        files,
        json!([{"op":"upsertInternalTags","path":TAGS,"rows":[
            {"name":"Existing","initialValue":"23"},{"name":"New","dataType":"Bool","initialValue":"true"}
        ]}]),
    );
    assert_eq!(result["diagnostics"], json!([]));
    let text = result["changes"][TAGS].as_str().unwrap();
    assert!(
        text.contains("StartValue: 23 # legacy spelling\r\n        Active: False\r\n"),
        "{text}"
    );
    assert!(
        text.contains("        SymbolicAddress: DB.Status\r\n      New:\r\n"),
        "{text}"
    );
    assert!(
        text.contains("InitialValue: True\r\n    StructureTags:\r\n"),
        "{text}"
    );
}

#[test]
fn protect_tia_rows_and_reject_invalid_values_atomically() {
    let files = json!({TAGS:EXISTING});
    for (op, code) in [
        (
            json!({"op":"upsertInternalTags","path":TAGS,"rows":[{"name":"Existing","initialValue":null}]}),
            "tia_tag_value_cannot_clear",
        ),
        (
            json!({"op":"deleteInternalTag","path":TAGS,"name":"Existing"}),
            "original_tia_tag",
        ),
        (
            json!({"op":"deleteInternalTag","path":TAGS,"name":"Structure"}),
            "unsupported_internal_tag",
        ),
        (
            json!({"op":"upsertInternalTags","path":TAGS,"rows":[{"name":"Plc","initialValue":"1"}]}),
            "unsupported_internal_tag",
        ),
        (
            json!({"op":"upsertInternalTags","path":TAGS,"rows":[{"name":"Overflow","dataType":"ULInt","initialValue":"18446744073709551616"}]}),
            "invalid_internal_tag_value",
        ),
    ] {
        let result = run(
            files.clone(),
            files.clone(),
            json!([{"op":"upsertInternalTags","path":TAGS,"rows":[{"name":"Existing","initialValue":"6"}]},op]),
        );
        assert_eq!(result["diagnostics"][0]["code"], code, "{result}");
        assert_eq!(result["changes"], json!({}));
    }
}

#[test]
fn tag_table_order_follows_first_touch_even_if_the_first_action_is_a_no_op() {
    let another = "source/Station/Runtime/HMI tags/Another.hmi.yml";
    let edit = |value| {
        json!({"op":"upsertInternalTags","path":TAGS,"rows":[
            {"name":"Existing","initialValue":value}
        ]})
    };
    let files = json!({TAGS:EXISTING});
    let result = run(
        files.clone(),
        files,
        json!([
            edit("17"), {"op":"createTagTable","path":another}, edit("23")
        ]),
    );
    assert_eq!(result["diagnostics"], json!([]));
    assert_eq!(
        result["changes"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [TAGS, another]
    );
}

#[test]
fn draft_tags_round_trip_exact_values_and_last_row() {
    let result = run(
        json!({}),
        json!({}),
        json!([
            {"op":"createTagTable","path":TAGS},
            {"op":"upsertInternalTags","path":TAGS,"rows":[{"name":"Counter","dataType":"ULInt","initialValue":"18446744073709551615"}]},
            {"op":"renameInternalTag","path":TAGS,"name":"Counter","newName":"Count"}
        ]),
    );
    assert_eq!(result["diagnostics"], json!([]));
    let text = result["changes"][TAGS].as_str().unwrap();
    assert!(
        text.contains("      Count:\n        ObjectType: HmiSimpleTag"),
        "{text}"
    );
    assert!(
        text.contains("MaxLength: 8\n        InitialValue: 18446744073709551615"),
        "{text}"
    );
    let removed = run(
        result["changes"].clone(),
        json!({}),
        json!([{"op":"deleteInternalTag","path":TAGS,"name":"Count"}]),
    );
    assert_eq!(removed["diagnostics"], json!([]));
    assert!(
        removed["changes"][TAGS]
            .as_str()
            .unwrap()
            .ends_with("    SimpleTags: {}\n"),
        "{removed}"
    );
}

const META: &str = "source/Station/Runtime/Scripts/Shared.hmi.yml";
const JS: &str = "source/Station/Runtime/Scripts/Shared.hmi.js";
const CALLER: &str = "source/Station/Runtime/Screens/Main.screen.VirtualEventModule.hmi.js";
const OTHER: &str = "source/Station/Other/Screens/Main.screen.VirtualEventModule.hmi.js";
const DEFINITION: &str = "#Version: 2.0\n#DirectExport\nScriptModules:\n  Shared:\n    ObjectType: HmiScriptModule\n    ScriptFile: Shared.hmi.js\n";

fn scripts(source: &str, caller: &str, ops: Value) -> Value {
    edit(&json!({"files":{META:DEFINITION,JS:source,CALLER:caller,OTHER:caller},"eventPath":CALLER,"operations":ops,"baseline":[],"tagBaseline":{}})).unwrap()
}

fn rename() -> Value {
    json!([{"op":"renameGlobalFunction","path":META,"from":"old","to":"renamed"}])
}

#[test]
fn function_refactor_respects_bindings_static_imports_and_device() {
    let source = "export function old() { return 1; }\nexport function call() { return {old, answer: old()}; }\n";
    let caller = r#"import * as shared from "Shared";
import { old } from "Shared";
import { old as local } from "Shared";
export function tap(item) {
  const x = shared.old() + shared["old"]() + old() + local();
  function unrelated(shared) { return shared.old(); }
  return x + shared[item.Text]();
}"#;
    let result = scripts(source, caller, rename());
    assert_eq!(
        result["diagnostics"].as_array().unwrap().len(),
        1,
        "{result}"
    );
    assert_eq!(
        result["diagnostics"][0]["code"], "unresolved_global_function_reference",
        "{result}"
    );
    assert_eq!(
        result["changes"][JS],
        "export function renamed() { return 1; }\nexport function call() { return {old: renamed, answer: renamed()}; }\n"
    );
    let updated = result["changes"][CALLER].as_str().unwrap();
    assert!(updated.contains("import { renamed as old }"), "{updated}");
    assert!(updated.contains("import { renamed as local }"));
    assert!(updated.contains("shared.renamed() + shared[\"renamed\"]() + old() + local()"));
    assert!(updated.contains("function unrelated(shared) { return shared.old(); }"));
    assert!(updated.contains("shared[item.Text]()"));
    assert!(result["changes"].get(OTHER).is_none());
    assert_eq!(result["eventImports"], json!({"shared":"Shared"}));
}

#[test]
fn rename_exported_alias_and_reexport_without_changing_caller_api() {
    let result = scripts(
        "function internal() {} export { internal as old };",
        "export { old } from 'Shared';",
        rename(),
    );
    assert_eq!(result["diagnostics"], json!([]));
    assert_eq!(
        result["changes"][JS],
        "function internal() {} export { internal as renamed };"
    );
    assert_eq!(
        result["changes"][CALLER],
        "export { renamed as old } from 'Shared';"
    );
}

#[test]
fn avoid_capture_in_nested_lexical_scopes() {
    for source in [
        "export function old() {} function f(renamed) { old(); }",
        "export function old() {} function f() { const {renamed} = obj; old(); }",
        "export function old() {} const renamed = 3;",
        "export function old() {} renamed();",
    ] {
        let result = scripts(source, "", rename());
        assert_eq!(
            result["diagnostics"][0]["code"], "global_function_rename_collision",
            "{source}\n{result}"
        );
        assert_eq!(result["changes"], json!({}));
    }
}

#[test]
fn emit_siemens_marker_before_documented_first_export() {
    let src = "const n = 2;\r\n/** shared */\r\nexport function old() { return n; }\r\n";
    let result = run(
        json!({}),
        json!({}),
        json!([{"op":"createGlobalScript","directory":"source/Station/Runtime/Scripts","name":"Shared","source":src}]),
    );
    assert_eq!(result["diagnostics"], json!([]));
    let body = result["changes"][JS].as_str().unwrap();
    assert!(
        body.starts_with("const n = 2;\r\n/*<auto-generated>\r\n"),
        "{body}"
    );
    assert!(body.contains("</auto-generated>*/\r\n/** shared */\r\nexport function old()"));
}

#[test]
fn rename_modules_preserves_origin_and_rolls_back_invalid_batch() {
    let source = "export function old(){}";
    let caller = "import * as shared from 'Shared';";
    let op = json!({"op":"renameGlobalScript","path":META,"name":"Core"});
    let dest = "source/Station/Runtime/Scripts/Core.hmi.yml";
    let result = scripts(source, caller, json!([op]));
    assert_eq!(result["diagnostics"], json!([]));
    assert_eq!(
        result["changes"][dest],
        DEFINITION.replace("Shared", "Core")
    );
    assert_eq!(result["movedFrom"][dest], META);
    assert_eq!(
        result["changes"][CALLER],
        "import * as shared from \"Core\";"
    );
    assert_eq!(result["eventImports"], json!({"shared":"Core"}));
    assert_eq!(result["changes"].get(META), Some(&Value::Null));
    assert_eq!(
        result["changes"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            CALLER,
            dest,
            "source/Station/Runtime/Scripts/Core.hmi.js",
            META,
            JS
        ]
    );
    let failed = scripts(
        source,
        caller,
        json!([op,{"op":"setGlobalScript","path":dest,"source":"export function broken( {"}]),
    );
    assert_eq!(failed["diagnostics"][0]["code"], "invalid_global_script");
    assert_eq!(failed["changes"], json!({}));
    assert!(failed.get("movedFrom").is_none());
}

#[test]
fn malformed_module_parameters_name_the_unexpected_reserved_keyword() {
    let result = run(
        json!({}),
        json!({}),
        json!([{
            "op":"createGlobalScript","directory":"source/Station/Runtime/Scripts","name":"Logger",
            "source":"export function sample( { return 19; }"
        }]),
    );
    assert_eq!(result["changes"], json!({}));
    assert_eq!(result["diagnostics"][0]["code"], "invalid_global_script");
    assert_eq!(
        result["diagnostics"][0]["message"],
        "Could not read the JavaScript module. Unexpected keyword 'return'"
    );
    assert_eq!(
        result["diagnostics"][0]["path"],
        "source/Station/Runtime/Scripts/Logger.hmi.js"
    );
}

#[test]
fn protected_packages_and_unresolved_references_cannot_be_removed() {
    let remove = json!([{"op":"deleteGlobalScript","path":META}]);
    for caller in [
        "import 'Shared';",
        "import {old} from './Shared.hmi.js';",
        "async function run(name) { return import(name); }",
    ] {
        let result = scripts("", caller, remove.clone());
        assert_eq!(
            result["diagnostics"][0]["code"], "global_script_referenced",
            "{result}"
        );
    }
    let result = scripts("", "", remove.clone());
    assert_eq!(result["changes"], json!({META:null,JS:null}));
    let protected =
        edit(&json!({"files":{META:DEFINITION,JS:""},"baseline":[JS],"operations":remove}))
            .unwrap();
    assert_eq!(
        protected["diagnostics"][0]["code"],
        "protected_global_script"
    );
}

#[test]
fn inspect_embedded_faceplate_scripts_but_never_modify_them() {
    let imported =
        json!({"scriptModules":[{"globalSection":r#"import * as helpers from "Sh\u0061red";"#}]});
    let dynamic = json!({"faceplate":{"dynamics":{"Text":{"dynamicType":"ScriptDynamic","scriptDynamic":{"script":"export async function render(module) { return (await import(module)).old(); }"}}}}});
    let files = json!({META:DEFINITION,JS:"export function old() {}",
        "faceplates/01/definition.json":imported.to_string(),"faceplates/02/definition.json":dynamic.to_string(),
        "source/Station/Runtime/Faceplates/Imported.XML":"<GlobalScript source=\"shared\"/>"});
    let result = run(files.clone(), json!({}), rename());
    assert_eq!(
        result["changes"],
        json!({JS:"export function renamed() {}"})
    );
    assert_eq!(
        result["diagnostics"].as_array().unwrap().len(),
        3,
        "{result}"
    );
    let removed = run(
        files,
        json!({}),
        json!([{"op":"deleteGlobalScript","path":META}]),
    );
    assert_eq!(
        removed["diagnostics"][0]["code"],
        "global_script_referenced"
    );
}

#[test]
fn reserve_incomplete_device_local_script_declarations() {
    for (path, src) in [
        (
            "source/Station/Runtime/Scripts/Area/Core.hmi.yml",
            "ScriptModules:\n  Shared: {}",
        ),
        ("source/Station/Runtime/Scripts/Area/Shared.hmi.js", ""),
        (
            "source/Station/Runtime/Scripts/Area/Core.hmi.yml",
            "ScriptModules:\n  Shared:\n    ObjectType: HmiScriptModule\n    ScriptFile: Core.hmi.js\nMeta: &m foo\nCopy: *m\n",
        ),
    ] {
        let result = run(
            json!({path:src}),
            json!({}),
            json!([{"op":"createGlobalScript","directory":"source/Station/Runtime/Scripts","name":"shared","source":""}]),
        );
        assert_eq!(
            result["diagnostics"][0]["code"], "global_script_exists",
            "{result}"
        );
    }
}

#[test]
fn unsupported_flow_row_rejects_the_entire_mixed_batch() {
    let source =
        "#Version: 2.0\nSimpleTags:\n  ReadOnly: { ObjectType: HmiSimpleTag, DataType: Bool }\n";
    let result = run(
        json!({TAGS:source}),
        json!({}),
        json!([
            {"op":"createGlobalScript","directory":"source/Station/Runtime/Scripts","name":"Shared","source":"export function run(){}"},
            {"op":"upsertInternalTags","path":TAGS,"rows":[{"name":"ReadOnly","initialValue":"True"}]}
        ]),
    );
    assert_eq!(result["changes"], json!({}));
    assert_eq!(result["diagnostics"][0]["code"], "unsupported_yaml_layout");
}
