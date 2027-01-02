use super::super::{Bundle, MANIFEST};
use anyhow::Result;
use serde_json::{Value, json};

fn load(view: Value) -> Result<Bundle> {
    Bundle::load_with(|path| match path {
        MANIFEST => Ok(json!({
            "schemaVersion":"0.2", "name":"Test", "source":{"tiaVersion":"V21.1"},
            "contents":{
                "screens":["screens/A.json"], "sources":["source/A.screen.hmi.yml"],
                "faceplates":[], "scenarios":[]
            }
        })),
        "screens/A.json" => Ok(view.clone()),
        _ => panic!("unexpected path {path}"),
    })
}

fn minimal() -> Value {
    json!({"name":"A","sourcePath":"A.screen.hmi.yml","root":{},"diagnostics":[]})
}

#[test]
fn accepts_legacy_minimal_views_and_web_number_strings() -> Result<()> {
    assert_eq!(load(minimal())?.screens.len(), 1);
    let mut view = minimal();
    view["width"] = json!("1280");
    view["height"] = json!(720);
    view["root"] = json!({
        "visible":false, "geometry":null, "faceplate":null,
        "children":[{
            "id":"1","name":"Panel","kind":"item","objectType":"HmiRectangle",
            "properties":{"Dynamics":{"Move":{"Property":"Left"}}},
            "geometry":{"kind":"polygon","x":"1.0","points":[{"x":1,"y":"2e0"}]},
            "faceplate":{"status":"missing","path":null,"contentHash":null},
            "children":[]
        }],
        "extension":{"value":[1,2]}
    });
    assert_eq!(load(view)?.screens.len(), 1);
    Ok(())
}

#[test]
fn rejects_mistyped_retained_views_before_intake() {
    for (field, invalid) in [
        ("width", json!({})),
        ("Height", json!("wide")),
        ("height", Value::Null),
        ("diagnostics", json!([{}])),
        ("root", json!({"children":"invalid"})),
        ("root", json!({"children":[{"visible":"true"}]})),
        ("root", json!({"children":[{"properties":[]}]})),
        ("root", json!({"children":[{"kind":1}]})),
        ("root", json!({"children":[{"faceplate":{"path":false}}]})),
        ("root", json!({"geometry":{"x":[]}})),
        ("root", json!({"geometry":{"points":[{"y":true}]}})),
        ("root", json!({"geometry":{"points":["1,2"]}})),
    ] {
        let mut view = minimal();
        view[field] = invalid.clone();
        let Err(error) = load(view) else {
            panic!("accepted {field} = {invalid}");
        };
        assert!(error.to_string().contains("screens/A.json"));
    }
}
