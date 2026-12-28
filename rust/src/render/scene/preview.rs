//! Viewer-only presentation. Keep the resolved engineering properties intact
//! for inspection, even when a hidden or transparent object is revealed.
use super::*;

#[derive(Clone, Debug, Default)]
pub(super) struct Presentation {
    pub projected_visible: bool,
    pub hidden_by_override: bool,
    pub outline: bool,
    pub marker: bool,
    pub placeholder: Option<&'static str>,
    pub opacity: Option<f64>,
}

// VCI measured defaults and the viewer's neutral defaults are distinct.
// Flag omissions that need a neutral value, unrecognized item kinds, or
// bounds recovered from the preprojected wireframe.
pub(super) fn fallback(kind: &str, p: &Value, compiled: bool, projected: bool) -> bool {
    if projected {
        return true;
    }
    let absent = |key: &str| typed(p, key).is_null() && p["Content"][key].is_null();
    let measured = !compiled
        && matches!(
            kind,
            "HmiButton"
                | "HmiCircle"
                | "HmiCircleSegment"
                | "HmiCircularArc"
                | "HmiEllipse"
                | "HmiEllipseSegment"
                | "HmiEllipticalArc"
                | "HmiGraphicView"
                | "HmiIOField"
                | "HmiLine"
                | "HmiPolygon"
                | "HmiPolyline"
                | "HmiRectangle"
                | "HmiScreenWindow"
                | "HmiSymbolicIOField"
                | "HmiTextBox"
                | "HmiTextItem"
        );
    if !measured
        && [
            "Visible",
            "Enabled",
            "Left",
            "Top",
            "RotationAngle",
            "Opacity",
        ]
        .into_iter()
        .any(absent)
    {
        return true;
    }
    if kind == "HmiScreenWindow" && (absent("Opacity") || absent("RotationAngle")) {
        return true;
    }
    if !matches!(
        kind,
        "HmiGroup" | "HmiScreenWindow" | "HmiFaceplateContainer"
    ) && !measured
        && ["BackColor", "BackFillPattern", "BorderWidth"]
            .into_iter()
            .any(absent)
    {
        return true;
    }
    if style::variant(&p["BackFillPattern"]).ends_with("tricolor") && absent("ThirdBackColor") {
        return true;
    }
    match kind {
        "HmiLine" => absent("X2") || absent("Y2"),
        "HmiCircle" | "HmiCircleSegment" | "HmiCircularArc" | "HmiEllipse"
        | "HmiEllipseSegment" | "HmiEllipticalArc" => {
            ["Radius", "RadiusX", "RadiusY", "CenterX", "CenterY"]
                .into_iter()
                .any(absent)
        }
        "HmiTextItem" | "HmiTextBox" | "HmiButton" | "HmiIOField" | "HmiSymbolicIOField" => {
            absent("Font.Italic")
                || absent("Multiline") && absent("MultiLine")
                || kind != "HmiTextBox" && absent("TextWrapping")
                || matches!(kind, "HmiIOField" | "HmiSymbolicIOField")
                    && absent("Unit")
                    && absent("UnitText")
                || kind != "HmiIOField" && absent("Text")
        }
        "HmiFaceplateContainer" | "HmiScreenWindow" => absent("Adaption") && !measured,
        "HmiGroup" | "HmiRectangle" | "HmiPolygon" | "HmiPolyline" | "HmiGraphicView" => false,
        _ => true,
    }
}

impl Hit {
    /// An at-rest outline can be selected in Inspect even though its
    /// contents are suppressed and it cannot receive simulator events.
    pub fn outlined(&self) -> bool {
        self.presentation.outline
    }

    pub(super) fn decoration(&self, canvas: &mut Canvas) -> Result<()> {
        let Some(g) = self.shape.as_ref() else {
            return Ok(());
        };
        canvas.begin_shape(self.placement, g)?;
        let w = g.width.max(1.);
        let h = g.height.max(1.);
        if self.presentation.outline {
            write!(
                canvas.svg,
                "<rect x='0.5' y='0.5' width='{}' height='{}' fill='none' stroke='#64748b' stroke-dasharray='3 3'/>",
                (w - 1.).max(0.5),
                (h - 1.).max(0.5)
            )?;
        }
        if self.presentation.marker {
            write!(
                canvas.svg,
                "<rect x='{}' y='0.5' width='7' height='7' fill='#ffba37' stroke='#805100'/>",
                w - 7.5
            )?;
        }
        canvas.svg.push_str("</g>");
        Ok(())
    }
}
