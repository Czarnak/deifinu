//! Validate every operation before running the first one.
use super::*;

fn safe(v: &Value) -> bool {
    v.as_f64()
        .is_some_and(|n| n.fract() == 0. && n.abs() <= 9_007_199_254_740_991.)
}
fn index(v: &Value) -> bool {
    safe(v) && v.as_f64().unwrap() >= 0.
}
fn tag(v: &Value) -> bool {
    name(v) && !text(v).contains(char::is_control)
}
fn pattern(v: &Value) -> bool {
    tag(v)
        && text(v)
            .split_once("{n}")
            .is_some_and(|(a, b)| !a.contains(['{', '}']) && !b.contains(['{', '}']))
}
fn series(op: &Value) -> bool {
    tag(&op["item"])
        && op.get("layer").is_none_or(tag)
        && pattern(&op["namePattern"])
        && ["start", "count", "padding", "dx", "dy"]
            .iter()
            .all(|k| integer(&op[*k]))
        && (0.0..=6.0).contains(&op["padding"].as_f64().unwrap())
        && op["start"].as_f64().unwrap() >= 0.
        && (1.0..=50.0).contains(&op["count"].as_f64().unwrap())
        && op["start"].as_f64().unwrap() + op["count"].as_f64().unwrap() <= 1_000_000.
        && op["tagRules"].is_array()
        && array(&op["tagRules"])
            .iter()
            .all(|r| tag(&r["from"]) && pattern(&r["pattern"]))
}
fn action(a: &Value) -> bool {
    if a.is_null() {
        return true;
    }
    match text(&a["kind"]) {
        "script" => {
            a["script"].is_string()
                && a.get("imports").is_none_or(|imports| {
                    let mut seen = BTreeSet::new();
                    imports.is_array()
                        && array(imports).iter().all(|i| {
                            let alias = text(&i["alias"]);
                            tag(&i["module"]) && js::identifier(alias) && seen.insert(alias)
                        })
                })
        }
        "changeScreen" => name(&a["screen"]),
        "setTag" => name(&a["tag"]) && scalar(&a["value"]),
        "existing" => name(&a["functionName"]),
        _ => false,
    }
}
fn binding(b: &Value) -> bool {
    tag(&b["tag"])
        && match text(&b["kind"]) {
            "tag" => true,
            "range" => {
                matches!(text(&b["inputType"]), "DInt" | "LReal")
                    && b["fallback"].is_string()
                    && !array(&b["rows"]).is_empty()
                    && array(&b["rows"]).iter().all(|r| {
                        r["from"].is_number() && r["to"].is_number() && r["value"].is_string()
                    })
            }
            "bit" => {
                integer(&b["bit"])
                    && (0.0..=63.0).contains(&b["bit"].as_f64().unwrap())
                    && ["off", "on", "fallback"]
                        .iter()
                        .all(|k| b[*k].is_string() || b[*k].is_boolean())
            }
            "graphicList" | "textList" => valid_resource("ResourceList", &b["list"]),
            _ => false,
        }
}
fn assignment(a: &Value) -> bool {
    let valid_tag = |v: &Value| tag(v) && text(v).trim() == text(v);
    match text(&a["kind"]) {
        "tag" | "structureTag" => valid_tag(&a["tag"]),
        "simple" => {
            a.get("tag")
                .is_none_or(|v| a["dataType"] != "Color" && valid_tag(v))
                && match text(&a["dataType"]) {
                    "Bool" => a["value"].is_boolean(),
                    "Color" => geometry::color(&a["value"]).is_some(),
                    "Int" => {
                        integer(&a["value"])
                            && (-32768.0..=32767.0).contains(&a["value"].as_f64().unwrap())
                    }
                    _ => false,
                }
        }
        _ => false,
    }
}
pub(super) fn valid(op: &Value) -> bool {
    let action_name = text(&op["op"]);
    if action_name == "setScreenProperties" {
        return op.get("width").is_none_or(safe)
            && op.get("height").is_none_or(safe)
            && op.get("background").is_none_or(Value::is_string)
            && ["width", "height", "background"]
                .iter()
                .any(|k| op.get(*k).is_some());
    }
    if op.get("layer").is_some_and(|v| !name(v)) {
        return false;
    }
    match action_name {
        "addItem" => {
            name(&op["name"])
                && name(&op["type"])
                && op.get("set").is_none_or(|v| {
                    v.is_object()
                        && entries(v).all(|(_, v)| {
                            scalar(v) || (v.is_array() && array(v).iter().all(Value::is_string))
                        })
                })
                && op
                    .get("text")
                    .is_none_or(|v| v.is_object() && entries(v).all(|(_, v)| v.is_string()))
        }
        "createLayer" => index(&op["index"]),
        "setLayerVisibility" => name(&op["layer"]) && op["visible"].is_boolean(),
        "groupItems" => {
            let items = array(&op["items"]);
            name(&op["name"])
                && items.len() >= 2
                && items.iter().all(name)
                && items.iter().map(text).collect::<BTreeSet<_>>().len() == items.len()
        }
        "pasteItems" => {
            let c = &op["clipboard"];
            name(&op["layer"])
                && name(&c["screen"])
                && c["source"].is_string()
                && ["textLibrary", "fontLibrary"]
                    .iter()
                    .all(|k| c.get(*k).is_none_or(Value::is_string))
                && !array(&c["items"]).is_empty()
                && array(&c["items"])
                    .iter()
                    .all(|v| name(&v["item"]) && name(&v["layer"]))
        }
        _ if !name(&op["item"]) => false,
        "setItemTexts" | "setItemFonts" => localized::valid(op),
        "setFaceplateInterface" => {
            valid_name(text(&op["interfaceName"])) && assignment(&op["assignment"])
        }
        "setPropertyScript" => name(&op["property"]) && op["script"].is_string(),
        "setItemBinding" => name(&op["property"]) && binding(&op["binding"]),
        "setEvent" => name(&op["event"]) && op.get("action").is_some_and(action),
        "setProperty" => name(&op["property"]) && scalar(&op["value"]),
        "setTypedProperty" => {
            !array(&op["path"]).is_empty()
                && array(&op["path"]).iter().all(name)
                && scalar(&op["value"])
        }
        "setText" => {
            op["text"].is_string()
                && op.get("property").is_none_or(|v| v == "Text")
                && op.get("language").is_none_or(name)
        }
        "bindTag" => name(&op["property"]) && name(&op["tag"]),
        "moveItem" => {
            op.get("left").is_none_or(safe)
                && op.get("top").is_none_or(safe)
                && (op.get("left").is_some() || op.get("top").is_some())
        }
        "moveItemBy" => integer(&op["dx"]) && integer(&op["dy"]),
        "resizeItem" => {
            ["width", "height"]
                .iter()
                .all(|k| integer(&op[*k]) && index(&op[*k]))
                && op.get("dx").is_none_or(integer)
                && op.get("dy").is_none_or(integer)
        }
        "setItemPoints" => {
            op["points"].is_array()
                && array(&op["points"])
                    .iter()
                    .all(|v| integer(&v["x"]) && integer(&v["y"]))
        }
        "moveItemToLayer" => name(&op["toLayer"]),
        "orderItem" => index(&op["index"]),
        "copyItem" | "renameItem" => name(&op["name"]),
        "deleteItem" | "ungroupItem" => true,
        "duplicateSeries" => series(op),
        _ => false,
    }
}
