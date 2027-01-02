use super::{Field, Geometry, Owner, Owners, Screen, layer_index};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

fn union<'a, T>(left: &'a BTreeMap<String, T>, right: &'a BTreeMap<String, T>) -> Vec<&'a str> {
    let mut keys: Vec<_> = left
        .keys()
        .chain(right.keys())
        .map(String::as_str)
        .collect();
    keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    keys.dedup();
    keys
}

fn difference<T>(left: Option<T>, right: Option<T>) -> &'static str {
    if right.is_none() {
        "missing"
    } else if left.is_none() {
        "added"
    } else {
        "changed"
    }
}

fn omitted(owner: &Owner) -> bool {
    owner.kind == "layer"
        && layer_index(&owner.name).is_some()
        && owner.object_type == "HmiLayerPart"
        && owner.properties.is_empty()
        && owner.events.is_empty()
        && owner.bindings.is_empty()
}

pub(super) fn screens(left: &Screen, right: &Screen, issues: &mut Vec<Value>) {
    if left.name != right.name {
        issues.push(json!({"code":"screen_identity_changed","path":"Screen","message":"The screen name changed.","expected":left.name,"actual":right.name}));
    }
    for path in union(&left.owners, &right.owners) {
        let earlier = left.owners.get(path);
        let current = right.owners.get(path);
        let (Some(a), Some(b)) = (earlier, current) else {
            let owner = earlier.or(current).unwrap();
            if omitted(owner) {
                continue;
            }
            let change = difference(earlier, current);
            let label = if owner.kind == "layer" {
                "Layer"
            } else {
                "Object"
            };
            let mut issue = json!({"code":format!("{}_{change}",owner.kind),"path":path,"item":owner.name,
                "message":format!("{label} {} is {change}.",owner.name)});
            issue[if earlier.is_some() {
                "expected"
            } else {
                "actual"
            }] = json!(owner.object_type);
            issues.push(issue);
            continue;
        };
        if a.object_type != b.object_type {
            issues.push(json!({"code":"object_type_changed","path":path,"item":a.name,"message":"The object type changed.",
                "expected":a.object_type,"actual":b.object_type}));
        }
        stacking(path, a, b, &left.owners, &right.owners, issues);
        for (kind, category, before, after) in [
            ("property", "", &a.properties, &b.properties),
            ("binding", ".Dynamics", &a.bindings, &b.bindings),
            ("event", ".EventHandlers", &a.events, &b.events),
        ] {
            for property in union(before, after) {
                Comparison {
                    item: &a.name,
                    property,
                    issues,
                }
                .compare(
                    before.get(property),
                    after.get(property),
                    kind,
                    &format!("{path}{category}.{property}"),
                );
            }
        }
    }
    for module in ["VirtualEventModule", "VirtualTriggerModule"] {
        let a = left.context.get(module);
        let b = right.context.get(module);
        if a != b {
            issues.push(
                json!({"code":format!("script_module_{}",difference(a,b)),"path":module,
                "message":"The JavaScript outside the compared handlers changed."}),
            );
        }
    }
}

struct Comparison<'a> {
    item: &'a str,
    property: &'a str,
    issues: &'a mut Vec<Value>,
}

impl Comparison<'_> {
    fn report(
        &mut self,
        left: Option<Value>,
        right: Option<Value>,
        kind: &str,
        path: &str,
        lang: Option<&str>,
    ) {
        let change = difference(left.as_ref(), right.as_ref());
        let title = format!("{}{}", kind[..1].to_uppercase(), &kind[1..]);
        let language = lang.map(|s| format!(" ({s})")).unwrap_or_default();
        let mut issue = json!({"code":format!("{kind}_{change}"),"path":path,"item":self.item,"property":self.property,
            "message":format!("{title} {}{language} is {change}.",self.property)});
        if let Some(lang) = lang {
            issue["language"] = json!(lang);
        }
        // Never include script bodies or syntax trees in diagnostics.
        if kind != "event" && !path.ends_with(".Script") {
            if let Some(v) = left {
                issue["expected"] = v;
            }
            if let Some(v) = right {
                issue["actual"] = v;
            }
        }
        self.issues.push(issue);
    }

    fn compare(&mut self, left: Option<&Field>, right: Option<&Field>, kind: &str, path: &str) {
        match (left, right) {
            (Some(Field::Script(a)), Some(Field::Script(b))) if a.shape() == b.shape() => {}
            (Some(Field::Script(_)), _) | (_, Some(Field::Script(_))) => {
                self.report(
                    left.map(Field::printable),
                    right.map(Field::printable),
                    kind,
                    path,
                    None,
                );
            }
            (Some(Field::Localized(_)), _) | (_, Some(Field::Localized(_))) => {
                let a = if let Some(Field::Localized(v)) = left {
                    Some(v)
                } else {
                    None
                };
                let b = if let Some(Field::Localized(v)) = right {
                    Some(v)
                } else {
                    None
                };
                let category = a.or(b).unwrap().kind;
                let empty = BTreeMap::new();
                let before = a.map_or(&empty, |v| &v.values);
                let after = b.map_or(&empty, |v| &v.values);
                for language in union(before, after) {
                    let earlier = before.get(language);
                    let current = after.get(language);
                    if earlier != current {
                        self.report(
                            earlier.map(|v| json!(v)),
                            current.map(|v| json!(v)),
                            category,
                            path,
                            Some(language),
                        );
                    }
                }
                if let (Some(a), Some(b)) = (a, b) {
                    if a.fallback != b.fallback {
                        self.report(
                            a.fallback.as_ref().map(|s| json!(s)),
                            b.fallback.as_ref().map(|s| json!(s)),
                            category,
                            &format!("{path}.DefaultLanguage"),
                            None,
                        );
                    }
                    if a.kind != b.kind {
                        self.report(
                            Some(json!(a.kind)),
                            Some(json!(b.kind)),
                            "property",
                            path,
                            None,
                        );
                    }
                }
            }
            (Some(Field::Map(a)), Some(Field::Map(b))) => {
                for field in union(a, b) {
                    let category = if kind == "property" && field == "Tag" {
                        "binding"
                    } else {
                        kind
                    };
                    self.compare(
                        a.get(field),
                        b.get(field),
                        category,
                        &format!("{path}.{field}"),
                    );
                }
            }
            (Some(Field::Array(a)), Some(Field::Array(b))) if a.len() == b.len() => {
                for (i, (x, y)) in a.iter().zip(b).enumerate() {
                    self.compare(Some(x), Some(y), kind, &format!("{path}[{i}]"));
                }
            }
            _ => {
                let a = left.map(Field::printable);
                let b = right.map(Field::printable);
                if a != b {
                    self.report(a, b, kind, path, None);
                }
            }
        }
    }
}

fn overlaps(a: &Option<Geometry>, b: &Option<Geometry>) -> bool {
    matches!((a,b),(Some(a),Some(b)) if a.width>0. && a.height>0. && b.width>0. && b.height>0. &&
        a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height && b.y<a.y+a.height)
}

fn stacking(
    path: &str,
    earlier: &Owner,
    current: &Owner,
    before: &Owners,
    after: &Owners,
    issues: &mut Vec<Value>,
) {
    if earlier.children == current.children {
        return;
    }
    let positions: HashMap<_, _> = current
        .children
        .iter()
        .enumerate()
        .map(|(i, k)| (k, i))
        .collect();
    let common: Vec<_> = earlier
        .children
        .iter()
        .filter(|k| positions.contains_key(*k))
        .collect();
    if common
        .windows(2)
        .all(|pair| positions[pair[0]] < positions[pair[1]])
    {
        return;
    }
    let mut pairs = 0;
    for (index, &key) in common.iter().enumerate() {
        let a = &before[key];
        for &next in &common[index + 1..] {
            pairs += 1;
            if pairs > 200_000 {
                issues.push(
                    json!({"code":"stacking_order_unverified","path":path,"item":earlier.name,
                    "message":"Too many reordered siblings to verify their overlapping bounds."}),
                );
                return;
            }
            if positions[key] < positions[next] {
                continue;
            }
            let b = &before[next];
            if overlaps(&a.bounds, &b.bounds) || overlaps(&after[key].bounds, &after[next].bounds) {
                issues.push(json!({"code":"stacking_order_changed","path":path,"item":a.name,
                    "message":format!("The front-to-back order of overlapping siblings {} and {} changed.",a.name,b.name),
                    "expected":[a.name,b.name],"actual":[b.name,a.name]}));
                break;
            }
        }
    }
}
