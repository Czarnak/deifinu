//! Validate the final edited source. Existing outliers can survive an unrelated
//! edit only when their identity, ancestry, shape and workspace are unchanged.
use super::*;

pub(crate) fn problems(source: &str, screen: &str, original: Option<&str>) -> Vec<Value> {
    if original == Some(source) {
        return vec![];
    }
    check(source, screen, original).unwrap_or_else(|_| {
        vec![json!({
            "severity":"error", "code":"workspace_geometry_unavailable", "screen":screen,
            "message":"The edited screen could not be projected to check its workspace limits."
        })]
    })
}

fn project(source: &str, screen: &str) -> Result<Value> {
    // Direct edits also accept headerless files containing multiple screens.
    let mut document = edits::yaml_failsafe(source)?;
    document["Screens"]
        .as_object_mut()
        .context("Missing screen in edit batch.")?
        .retain(|name, _| name == screen);
    projection::project_for_validation("", &document)
}

// Check even the known minimum extent of an incomplete box, and each
// authored axis independently. A wireframe fallback is never an axis limit.
pub(super) fn outliers(view: &Value) -> (Size, Vec<Footprint<'_>>) {
    let props = &view["root"]["properties"];
    let size = Size {
        width: number(&props["Width"]).unwrap_or(0.0).max(0.0),
        height: number(&props["Height"]).unwrap_or(0.0).max(0.0),
    };
    let area = workspace_bounds(size);
    let mut rows = screen_footprints(view);
    rows.retain(|row| {
        // Check a group's own geometry and each transformed child separately.
        Rect::read(&row.node["geometry"]).is_some_and(|bounds| {
            overflows(bounds, area).into_iter().any(|side| match side {
                "left" | "right" => size.width > 0.0,
                _ => size.height > 0.0,
            })
        })
    });
    (size, rows)
}

pub(super) fn message(row: &Footprint<'_>, Size { width, height }: Size) -> String {
    let mut limits = Vec::new();
    if width > 0.0 {
        limits.push(format!("X -{width} to {}", 2.0 * width));
    }
    if height > 0.0 {
        limits.push(format!("Y -{height} to {}", 2.0 * height));
    }
    format!(
        "{} / {} exceeds the editing workspace ({}).",
        row.layer,
        text(&row.node["name"]),
        limits.join(", ")
    )
}

#[derive(Hash, Eq, PartialEq)]
struct Signature<'a> {
    layer: &'a str,
    ancestors: &'a [&'a str],
    name: &'a str,
    kind: &'a str,
    geometry: &'a Value,
}

fn signature<'a>(row: &'a Footprint<'_>) -> Signature<'a> {
    Signature {
        layer: row.layer,
        ancestors: &row.ancestors,
        name: text(&row.node["name"]),
        kind: text(&row.node["objectType"]),
        geometry: &row.node["geometry"],
    }
}

fn check(source: &str, screen: &str, original: Option<&str>) -> Result<Vec<Value>> {
    let view = project(source, screen)?;
    let (size, rows) = outliers(&view);
    if rows.is_empty() {
        return Ok(vec![]);
    }
    let before = original.map(|source| project(source, screen)).transpose()?;
    let previous = before.as_ref().map(outliers);
    let mut unchanged = HashSet::new();
    if let Some((old_size, old_rows)) = &previous
        && size == *old_size
    {
        unchanged.extend(old_rows.iter().map(signature));
    }
    Ok(rows.iter().filter(|row| !unchanged.contains(&signature(row))).map(|row| json!({
        "severity":"error", "code":"workspace_limit", "screen":screen,
        "item":row.node["name"], "message":message(row, size),
        "suggestion":"Keep the whole object inside the workspace or change the screen dimensions."
    })).collect())
}
