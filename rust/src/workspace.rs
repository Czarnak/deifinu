//! Plan and verify a single retained screen before the editor publishes any
//! workspace changes. Only the source editor writes authored coordinates.
mod geometry;
#[cfg(test)]
mod tests;

use crate::{edits, projection, values::text};
use anyhow::{Context, Result, anyhow, bail, ensure};
use geometry::{
    Footprint, Rect, Size, authored_size, contains_box, fit_translation, newly_visible, number,
    overflows, overlaps, rotate_point, screen_footprints, workspace_bounds,
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) fn intake(
    source: &str,
    screen: &str,
    source_path: &str,
) -> Result<(String, Vec<Value>)> {
    plan(source, screen, source_path).map_err(|error| anyhow!("{source_path} ({screen}) — {error}"))
}

fn plan(source: &str, screen: &str, source_path: &str) -> Result<(String, Vec<Value>)> {
    let document = edits::read_source(source)?;
    let view = projection::project_for_editor(source_path, &document)?;
    let actual = text(&view["name"]);
    ensure!(actual == screen, "The source contains screen {actual}.");

    let rows = screen_footprints(&view);
    let original: Vec<_> = rows.iter().filter(|row| row.ancestors.is_empty()).collect();
    let unchanged = |incomplete: bool| {
        if incomplete && let Some((item, _)) = first_problem(source_path, &document)? {
            bail!("{item} cannot be moved with incomplete geometry.");
        }
        Ok((source.to_owned(), vec![]))
    };
    let Some(size) = authored_size(&view) else {
        return unchanged(true);
    };
    let moves = repair_moves(&rows, &original, workspace_bounds(size))?;
    if moves.is_empty() {
        return unchanged(original.iter().any(|row| !row.complete));
    }
    drop(document);

    // Apply the entire batch before checking visibility or overlap. Two
    // items can move into one another and both must report that collision.
    let operations: Vec<_> = moves
        .iter()
        .map(|movement| {
            let row = original[movement.index];
            json!({
                "op":"moveItemBy", "layer":row.layer, "item":row.node["name"],
                "dx":movement.dx, "dy":movement.dy
            })
        })
        .collect();
    let edited = edits::edit_screen(&json!({
        "source":source, "batch":{"screen":screen, "operations":operations}
    }))?;
    if let Some(issue) = edited["diagnostics"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|issue| issue["severity"] == "error")
    {
        let message = text(&issue["message"]);
        if let Some(item) = issue["item"].as_str().filter(|s| !s.is_empty()) {
            bail!("{item} — {message}");
        }
        bail!("{message}");
    }
    let updated = edited["source"]
        .as_str()
        .context("Missing edited source.")?;
    let document = edits::read_source(updated)?;
    if let Some((item, message)) = first_problem(source_path, &document)? {
        bail!("{item} — {message}");
    }
    let view = projection::project_for_editor(source_path, &document)?;
    let rows = screen_footprints(&view);
    let updated_rows: Vec<_> = rows.iter().filter(|row| row.ancestors.is_empty()).collect();
    let adjustments = verify_moves(source_path, screen, size, &original, &updated_rows, &moves)?;
    Ok((updated.to_owned(), adjustments))
}

// The checking projection can bound a known anchor even when the shape is
// incomplete. Only check axes for which the source contains an authored size.
fn first_problem(path: &str, document: &Value) -> Result<Option<(String, String)>> {
    let view = projection::project_for_validation(path, document)?;
    let props = &view["root"]["properties"];
    let width = number(&props["Width"]).unwrap_or(0.0).max(0.0);
    let height = number(&props["Height"]).unwrap_or(0.0).max(0.0);
    let area = workspace_bounds(Size { width, height });
    for row in screen_footprints(&view) {
        let Some(bounds) = Rect::read(&row.node["geometry"]) else {
            continue;
        };
        if overflows(bounds, area).into_iter().any(|side| match side {
            "left" | "right" => width > 0.0,
            _ => height > 0.0,
        }) {
            let mut limits = Vec::new();
            if width > 0.0 {
                limits.push(format!("X -{width} to {}", 2.0 * width));
            }
            if height > 0.0 {
                limits.push(format!("Y -{height} to {}", 2.0 * height));
            }
            let item = text(&row.node["name"]);
            return Ok(Some((
                item.to_owned(),
                format!(
                    "{} / {item} exceeds the editing workspace ({}).",
                    row.layer,
                    limits.join(", ")
                ),
            )));
        }
    }
    Ok(None)
}

struct Movement {
    index: usize,
    before: Rect,
    dx: i64,
    dy: i64,
}

fn repair_moves(
    rows: &[Footprint<'_>],
    original: &[&Footprint<'_>],
    area: Rect,
) -> Result<Vec<Movement>> {
    let mut names = HashSet::new();
    let mut ambiguous = HashSet::new();
    for row in rows {
        let key = (row.layer, text(&row.node["name"]));
        if !names.insert(key) {
            ambiguous.insert(key);
        }
    }
    let mut moves = Vec::new();
    for (index, row) in original.iter().enumerate() {
        let Some(before) = row.bounds.filter(|bounds| !contains_box(area, *bounds)) else {
            continue;
        };
        let item = text(&row.node["name"]);
        ensure!(row.complete, "{item} has incomplete geometry.");
        ensure!(
            !ambiguous.contains(&(row.layer, item)),
            "{item} is ambiguous in layer {}.",
            row.layer
        );
        require_movable(row.node, false)?;
        let (dx, dy) = fit_translation(before, area, row.movement_angle)
            .filter(|&(x, y)| i32::try_from(x).is_ok() && i32::try_from(y).is_ok())
            .with_context(|| {
                format!("{item} cannot fit inside the target area with a whole-pixel translation.")
            })?;
        moves.push(Movement {
            index,
            before,
            dx,
            dy,
        });
    }
    Ok(moves)
}

fn require_movable(node: &Value, nested: bool) -> Result<()> {
    let item = text(&node["name"]);
    let kind = text(&node["objectType"]);
    let supported = edits::catalogue(kind)
        .is_some_and(|entry| matches!(text(&entry["group"]), "base" | "additional-control"));
    ensure!(
        supported && !(nested && node["kind"] == "group"),
        "{item} has an unsupported object type or group structure."
    );
    let props = &node["properties"];
    if matches!(kind, "HmiCircle" | "HmiEllipse")
        && ["CenterX", "CenterY", "Radius", "RadiusX", "RadiusY"]
            .iter()
            .any(|key| props.get(*key).is_some())
    {
        let radius = number(&props["Radius"]);
        ensure!(
            number(&props["CenterX"]).is_some()
                && number(&props["CenterY"]).is_some()
                && number(&props["RadiusX"])
                    .or(radius)
                    .is_some_and(|n| n > 0.0)
                && number(&props["RadiusY"])
                    .or(radius)
                    .is_some_and(|n| n > 0.0),
            "{item} has incomplete centered geometry."
        );
    }
    let dynamics = &props["Dynamics"];
    let keys = dynamics
        .as_object()
        .into_iter()
        .flatten()
        .flat_map(|(key, value)| [key.as_str(), text(&value["Property"])])
        .chain(
            dynamics
                .as_array()
                .into_iter()
                .flatten()
                .map(|value| text(&value["Property"])),
        );
    for key in keys {
        if edits::is_geometry(key)
            || matches!(
                key,
                "Points"
                    | "StartAngle"
                    | "AngleRange"
                    | "RotationAngle"
                    | "RotationCenterX"
                    | "RotationCenterY"
                    | "RotationCenterPlacement"
            )
        {
            bail!("{item} has a dynamic {key} binding.");
        }
    }
    for child in node["children"].as_array().into_iter().flatten() {
        require_movable(child, true)?;
    }
    Ok(())
}

fn verify_moves(
    source_path: &str,
    screen: &str,
    size: Size,
    original: &[&Footprint<'_>],
    updated: &[&Footprint<'_>],
    moves: &[Movement],
) -> Result<Vec<Value>> {
    let area = workspace_bounds(size);
    let mut adjustments = Vec::with_capacity(moves.len());
    for &Movement {
        index,
        before,
        dx,
        dy,
    } in moves
    {
        let prior = original[index];
        let item = text(&prior.node["name"]);
        let Some((row, after)) = updated
            .get(index)
            .filter(|row| row.complete && row.layer == prior.layer && row.node["name"] == item)
            .and_then(|row| row.bounds.map(|bounds| (row, bounds)))
            .filter(|(_, bounds)| contains_box(area, *bounds))
        else {
            bail!("{item} could not be verified after moving.");
        };
        let (x, y) = rotate_point(dx as f64, dy as f64, prior.movement_angle);
        let distance = (after.x - before.x - x)
            .hypot(after.y - before.y - y)
            .hypot(after.width - before.width)
            .hypot(after.height - before.height);
        ensure!(
            distance <= 1e-6,
            "{item} changed shape or moved by an unexpected distance."
        );
        let mut collisions = Vec::new();
        for (i, (other, previous)) in updated.iter().zip(original).enumerate() {
            if i != index
                && let (Some(next), Some(old)) = (other.bounds, previous.bounds)
                && overlaps(after, next)
                && !overlaps(before, old)
            {
                collisions.push(text(&other.node["name"]));
            }
        }
        adjustments.push(json!({
            "sourcePath":source_path, "screen":screen, "layer":row.layer, "item":item,
            "before":before, "after":after, "sides":overflows(before,area),
            "becameVisible":newly_visible(prior.node,row.node,size), "overlaps":collisions
        }));
    }
    Ok(adjustments)
}
