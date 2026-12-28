use super::*;
use serde_json::json;

#[test]
fn agrees_with_shared_lookup_fixture() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/resource-list-lookups.json"
    ))
    .unwrap();
    let lists = ResourceLists::from(fixture["index"].clone());
    for case in array(&fixture["cases"]) {
        let selection = lists.resolve(
            &case["reference"],
            case["kind"] == "graphic",
            &json!(0),
            "en-US",
        );
        assert_eq!(selection.unwrap_or_default(), case["expected"], "{case}");
    }
}

#[test]
fn handles_bit_selectors_localization_range_order_and_graphic_fallbacks() {
    let lists = ResourceLists::from(json!({
        "textLists":{
            "Step":{"mode":"bit-number","entries":[
                {"value":0,"text":{"en-US":"Bit 0"}},{"value":1,"text":{"en-US":"Bit 1"}},
                {"value":31,"text":{"en-US":"Sign bit"}}
            ],"default":{"text":{"en-US":"Idle"}}},
            "Power":{"mode":"bit","entries":[
                {"value":0,"text":{"en-US":"Off"}},{"value":1,"text":{"en-US":"On"}}
            ]},
            "Status":{"mode":"value","entries":[
                {"from":-2,"to":2,"text":{"en-US":"Ready","pl-PL":"Gotowy"}},
                {"value":2,"text":{"en-US":"Later entry"}},
                {"value":3,"text":{"en-US":""}}
            ],"default":{"text":{"en-US":"Unknown"}}}
        },
        "graphicLists":{
            "Indicator":{"mode":"bit-number","entries":[
                {"value":1,"graphic":"Bit 1"},{"value":0,"graphic":"Bit 0"}
            ],"default":{"graphic":"Dark"}},
            "Symbol":{"mode":"value","entries":[{"value":7,"graphic":"First"}]}
        }
    }));
    let text = |name: &str, input: Value, lang: &str| {
        lists
            .resolve(&json!(name), false, &input, lang)
            .unwrap_or_default()
    };
    assert_eq!(text("Status", json!("-2"), "PL-pl"), "Gotowy");
    assert_eq!(text("Status", json!(2), "pl"), "Gotowy");
    assert_eq!(text("Status", json!(2), "en-US"), "Ready");
    assert_eq!(text("Status", json!(3), "en-US"), "");
    assert_eq!(text("Power", json!(false), ""), "Off");
    assert_eq!(text("Power", json!(true), ""), "On");
    assert_eq!(text("Power", json!(2), ""), Value::Null);
    assert_eq!(text("Power", json!(0.9), ""), Value::Null);
    assert_eq!(text("Step", json!(1), ""), "Bit 0");
    assert_eq!(text("Step", json!("2#10"), ""), "Bit 1");
    assert_eq!(text("Step", json!("DWord#16#8000_0000"), ""), "Sign bit");
    assert_eq!(text("Step", json!(-2147483648i64), ""), "Sign bit");
    for value in [
        json!(0),
        json!(3),
        json!(4),
        json!("4294967296"),
        json!("0x80000001"),
    ] {
        assert_eq!(text("Step", value, ""), "Idle");
    }
    assert_eq!(
        lists
            .resolve(&json!("Indicator"), true, &json!(3), "")
            .unwrap(),
        "Bit 0"
    );
    assert_eq!(
        lists
            .resolve(&json!("Indicator"), true, &json!(0), "")
            .unwrap(),
        "Dark"
    );
    assert_eq!(
        lists
            .resolve(&json!("Symbol"), true, &json!(0), "")
            .unwrap(),
        "First"
    );
}
