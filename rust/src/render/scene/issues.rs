//! Keep missing resources visible in the inspector and in exported images.
//! Missing optional button artwork must not replace the usable caption.
use super::*;

pub(super) fn inspect(
    kind: &str,
    props: &Value,
    mut prepare: impl FnMut(&Value) -> Result<bool>,
    (has_box, missing_points): (bool, bool),
    mut report: impl FnMut(&'static str),
) -> Result<Option<&'static str>> {
    let placeholder = match kind {
        "HmiButton" | "HmiToggleSwitch" | "HmiGraphicView" => {
            let mut missing = |key| -> Result<bool> {
                let graphic = &props[key];
                let required = kind == "HmiGraphicView" && key == "Graphic";
                Ok(
                    (required || graphic.is_object() || !matches!(text(graphic), "" | "(none)"))
                        && !prepare(graphic)?,
                )
            };
            if kind != "HmiGraphicView" && missing("AlternateGraphic")? {
                report("Alternate graphic unavailable");
            }
            if missing("Graphic")? {
                if kind == "HmiGraphicView" {
                    Some("Graphic unavailable")
                } else {
                    report("Graphic unavailable");
                    None
                }
            } else {
                None
            }
        }
        "HmiIOField" => {
            if !io::supports_io_format(text(typed(props, "OutputFormat"))) {
                report("Unsupported I/O format");
            }
            None
        }
        "HmiSymbolicIOField" => {
            if typed(props, "Text").is_null() {
                // Leave the numeric input readable when a process binding
                // exists. Input authorization is checked separately.
                if props["Dynamics"].as_object().is_some_and(|items| {
                    items.iter().any(|(key, b)| {
                        b["Property"]
                            .as_str()
                            .unwrap_or(key)
                            .trim_start_matches('.')
                            == "ProcessValue"
                    })
                }) {
                    report("Text list unavailable");
                    None
                } else {
                    Some("Text list unavailable")
                }
            } else {
                None
            }
        }
        "HmiPolygon" | "HmiPolyline" if missing_points => Some("Shape points unavailable"),
        "HmiLine"
        | "HmiPolygon"
        | "HmiPolyline"
        | "HmiRectangle"
        | "HmiRoundedRectangle"
        | "HmiCircle"
        | "HmiEllipse"
        | "HmiCircularArc"
        | "HmiEllipticalArc"
        | "HmiCircleSegment"
        | "HmiEllipseSegment"
        | "HmiTextBox"
        | "HmiTextItem"
        | "HmiScreenWindow"
        | "HmiFaceplateContainer"
        | "HmiBar"
        | "HmiClock"
        | "HmiSlider"
        | "HmiCheckBoxGroup" => None,
        _ => Some("Unsupported item"),
    };
    if let Some(reason) = placeholder {
        report(reason);
    } else if !has_box {
        report("Missing item dimensions");
    }
    Ok(placeholder)
}

pub(super) fn draw(svg: &mut String, message: &str, item: &Hit, g: &Geometry) -> Result<()> {
    static LABEL: LazyLock<Value> = LazyLock::new(|| {
        serde_json::json!({
            "Font":"Arial;11;0;0;0;400","ForeColor":"#303943","HorizontalTextAlignment":"Center",
            "Padding":{"Top":2,"Right":3,"Bottom":2,"Left":3},
            "TextWrapping":"WordWrap","TextTrimming":"CharacterEllipsis"
        })
    });
    let (w, h) = (g.width, g.height);
    if w < 1. || h < 1. {
        return Ok(());
    }
    write!(
        svg,
        "<rect x='0.5' y='0.5' width='{}' height='{}' fill='#e8ebee' stroke='#767e8a' stroke-dasharray='3 3'/>",
        w - 1.,
        h - 1.
    )?;
    let detail = match item.kind.as_str() {
        "HmiGraphicView" => {
            let graphic = &item.properties["Graphic"];
            text(graphic.get("graphic").unwrap_or(graphic))
        }
        "HmiFaceplateContainer" => text(&item.properties["ContainedType"]),
        "HmiScreenWindow" => text(&item.properties["Screen"]),
        "HmiSymbolicIOField" => text(&item.properties["ResourceList"]),
        _ => &item.kind,
    };
    let mut caption = message.to_owned();
    if !detail.is_empty() {
        caption.push_str(" · ");
        caption.extend(detail.chars().take(128).filter(|c| !c.is_control()));
    }
    labels::draw(svg, &caption, None, &LABEL, "HmiTextBox", (w, h), true)
}
