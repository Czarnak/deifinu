//! EditorProject reads retained screens as VciScreenView. Older projects can
//! omit fields, so using the current viewer schema here would be too strict.
use anyhow::{Result, ensure};
use serde_json::Value;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy)]
enum Record {
    Screen,
    Node,
    Geometry,
    Point,
    Link,
}

pub(super) fn validate(view: &Value, path: &str) -> Result<()> {
    ensure!(
        object(Record::Screen, view),
        "Invalid retained screen view '{path}'."
    );
    Ok(())
}

fn object(record: Record, value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    // JsonSerializerDefaults.Web matches names case-insensitively and
    // accepts quoted numbers. Value types reject explicit nulls.
    fields.iter().all(
        |(key, value)| match (record, key.to_ascii_lowercase().as_str()) {
            (Record::Screen | Record::Geometry, "width" | "height")
            | (Record::Geometry | Record::Point, "x" | "y") => {
                value.is_number()
                    || value
                        .as_str()
                        .is_some_and(|s| s.parse::<f64>().is_ok_and(f64::is_finite))
            }
            (Record::Node, "visible") => value.is_boolean(),
            (Record::Screen, "root") => object(Record::Node, value),
            (Record::Screen, "diagnostics") => value
                .as_array()
                .is_some_and(|items| items.iter().all(|item| item.is_null() || item.is_string())),
            _ if value.is_null() => true,
            (Record::Screen, "name" | "sourcepath")
            | (Record::Node, "id" | "name" | "objecttype" | "kind" | "faceplatetype")
            | (Record::Link, "status" | "path" | "contenthash")
            | (Record::Geometry, "kind") => value.is_string(),
            (Record::Node, "properties") => value.is_object(),
            (Record::Node, "geometry") => object(Record::Geometry, value),
            (Record::Node, "faceplate") => object(Record::Link, value),
            (Record::Node, "children") => array(Record::Node, value),
            (Record::Geometry, "points") => array(Record::Point, value),
            _ => true,
        },
    )
}

fn array(record: Record, value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        items
            .iter()
            .all(|item| item.is_null() || object(record, item))
    })
}
