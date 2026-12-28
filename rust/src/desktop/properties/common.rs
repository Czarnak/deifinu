//! Shared inspector edits are local drafts until the user asks to review a
//! batch. Keep per-object values for patches such as alpha without RGB.
use super::super::arrange::Item;
use super::*;
mod labels;
mod points;
#[cfg(test)]
mod tests;

struct Input {
    current: String,
    mixed: bool,
    draft: Option<String>,
}

impl Input {
    fn new<'a>(mut values: impl Iterator<Item = &'a Value>) -> Self {
        let first = values.next().unwrap_or(&Value::Null);
        let mixed = values.any(|v| v != first);
        Self {
            current: if mixed { String::new() } else { display(first) },
            mixed,
            draft: None,
        }
    }

    fn hint(&self) -> &'static str {
        if self.mixed { "Mixed values" } else { "Unset" }
    }

    fn value(&self) -> &str {
        self.draft.as_deref().unwrap_or(&self.current)
    }

    fn field(&mut self, ui: &mut egui::Ui, multiline: bool) {
        let mut s = self.value().to_owned();
        let field = if multiline {
            egui::TextEdit::multiline(&mut s).desired_rows(2)
        } else {
            egui::TextEdit::singleline(&mut s)
        };
        if ui
            .add(field.hint_text(self.hint()).desired_width(f32::INFINITY))
            .changed()
        {
            self.draft = Some(s);
        }
    }

    fn boolean(&mut self, ui: &mut egui::Ui) {
        ui.horizontal_wrapped(|ui| {
            if self.value().is_empty() {
                ui.weak(self.hint());
            }
            for (label, value) in [("Yes", "true"), ("No", "false")] {
                if ui.selectable_label(self.value() == value, label).clicked() {
                    self.draft = Some(value.into());
                }
            }
        });
    }

    fn changed(&self) -> bool {
        self.draft
            .as_ref()
            .is_some_and(|s| self.mixed || *s != self.current)
    }
}

struct Field {
    path: Value,
    control: String,
    choices: Vec<String>,
    range: std::ops::RangeInclusive<f64>,
    blocked: Option<&'static str>,
    before: Vec<Value>,
    input: Input,
    alpha: Option<Input>,
}

fn normalized(kind: &str, raw: &Value, options: &[String]) -> Value {
    match kind {
        "integer" => json!(
            number(raw)
                .filter(|v| v.fract() == 0. && (i32::MIN as f64..=i32::MAX as f64).contains(v))
                .map(|v| v as i32)
        ),
        "number" => json!(number(raw)),
        "boolean"
            if raw == true || raw == 1 || raw == "1" || text(raw).eq_ignore_ascii_case("true") =>
        {
            json!(true)
        }
        "boolean"
            if raw == false
                || raw == 0
                || raw == "0"
                || text(raw).eq_ignore_ascii_case("false") =>
        {
            json!(false)
        }
        "boolean" => Value::Null,
        "color" => argb(raw).map_or(Value::Null, |v| json!(format!("#{:08x}", v.rotate_left(8)))),
        "choice" => {
            let name = text(raw).rsplit('.').next().unwrap_or_default();
            options
                .iter()
                .find(|c| c.eq_ignore_ascii_case(name))
                .map_or_else(|| raw.clone(), |v| json!(v))
        }
        _ => raw.clone(),
    }
}

impl Field {
    fn new(doc: &Document, screen: &Value, targets: &[Target<'_>], prop: &Value) -> Option<Self> {
        let mut control = text(&prop["kind"]);
        if control == "flags" {
            return None;
        }
        let mut options = choices(doc, screen, prop);
        let (mut low, mut high) = (f64::MIN, f64::MAX);
        let mut blocked = None;
        let mut raw = Vec::with_capacity(targets.len());
        let mut all_numeric = true;
        for &(node, spec) in targets {
            let other = array(&spec["properties"])
                .iter()
                .find(|p| p["vciPath"] == prop["vciPath"] && editable(p))?;
            let kind = text(&other["kind"]);
            if kind != control {
                if matches!(
                    (kind, control),
                    ("integer", "number") | ("number", "integer")
                ) {
                    control = "integer";
                } else {
                    return None;
                }
            }
            if control == "choice" {
                options.retain(|c| array(&other["choices"]["values"]).iter().any(|v| v == c));
            }
            if let Some(min) = number(&other["range"]["minimum"]) {
                low = low.max(min);
            }
            if let Some(max) = number(&other["range"]["maximum"]) {
                high = high.min(max);
            }
            match editable_value(doc, node, spec, other) {
                Ok(v) => raw.push(v),
                Err(message) => {
                    blocked = Some(message);
                    raw.push(&Value::Null);
                }
            }
            all_numeric &= matches!(text(&node["objectType"]), "HmiSlider" | "HmiBar");
        }
        match control {
            "integer" => {
                low = low.max(i32::MIN as f64).ceil();
                high = high.min(i32::MAX as f64).floor();
            }
            "choice" if options.is_empty() => return None,
            "reference" if options.is_empty() => blocked = Some("No captured choices"),
            "value" => {
                control = if all_numeric {
                    "number"
                } else {
                    match raw.iter().find(|v| !v.is_null())? {
                        Value::Bool(_) => "boolean",
                        Value::Number(_) => "number",
                        Value::String(_) => "text",
                        _ => return None,
                    }
                };
                if raw.iter().any(|v| {
                    !v.is_null()
                        && match control {
                            "boolean" => !v.is_boolean(),
                            "number" if all_numeric => {
                                v != &"" && (v.is_boolean() || number(v).is_none())
                            }
                            "number" => !v.is_number(),
                            _ => !v.is_string(),
                        }
                }) {
                    return None;
                }
            }
            _ => {}
        }
        if low > high {
            return None;
        }
        let before: Vec<_> = raw
            .iter()
            .map(|v| normalized(control, v, &options))
            .collect();
        let (input, alpha) = if control == "color" {
            let mut rgb = Vec::new();
            let mut alpha = Vec::new();
            for (v, raw) in before.iter().zip(raw) {
                if let Some(color) = v.as_str() {
                    rgb.push(json!(&color[..7]));
                    alpha.push(json!(u8::from_str_radix(&color[7..], 16).ok()?));
                } else {
                    if !raw.is_null() {
                        blocked = Some("Unknown color");
                    }
                    rgb.push(Value::Null);
                    alpha.push(Value::Null);
                }
            }
            (Input::new(rgb.iter()), Some(Input::new(alpha.iter())))
        } else {
            (Input::new(before.iter()), None)
        };
        Some(Self {
            path: prop["vciPath"].clone(),
            control: control.to_owned(),
            choices: options,
            range: low..=high,
            blocked,
            before,
            input,
            alpha,
        })
    }

    fn value(&self, before: &Value) -> Option<Value> {
        let draft = self.input.value();
        match self.control.as_str() {
            "integer" | "number" => {
                let v = draft
                    .trim()
                    .parse::<f64>()
                    .ok()
                    .filter(|v| self.range.contains(v))?;
                if self.control == "integer" {
                    (v.fract() == 0.).then(|| json!(v as i32))
                } else {
                    Some(json!(v))
                }
            }
            "boolean" => Some(json!(draft.parse::<bool>().ok()?)),
            "color" => {
                let rgb = self
                    .input
                    .draft
                    .as_deref()
                    .or_else(|| before.as_str()?.get(..7))?;
                if rgb.len() != 7
                    || !rgb.starts_with('#')
                    || !rgb[1..].bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return None;
                }
                let alpha = match &self.alpha.as_ref()?.draft {
                    Some(v) => v.trim().parse::<u8>().ok()?,
                    None => argb(before).map_or(255, |v| (v >> 24) as u8),
                };
                Some(json!(format!("{}{:02x}", rgb.to_ascii_lowercase(), alpha)))
            }
            "choice" | "reference" if !self.choices.iter().any(|v| v == draft) => None,
            _ => Some(json!(draft)),
        }
    }

    fn operations(&self, items: &[Item<'_>]) -> Option<Vec<Value>> {
        if self.blocked.is_some() || self.before.len() != items.len() {
            return None;
        }
        let mut ops = Vec::new();
        for (item, before) in items.iter().zip(&self.before) {
            let value = self.value(before)?;
            if *before == value || (value.is_number() && value.as_f64() == before.as_f64()) {
                continue;
            }
            let mut op = item.operation("setTypedProperty");
            op["path"] = self.path.clone();
            op["value"] = value;
            ops.push(op);
        }
        Some(ops)
    }

    fn show(
        &mut self,
        ui: &mut egui::Ui,
        doc: &Document,
        items: &[Item<'_>],
    ) -> Option<Vec<Value>> {
        let name = array(&self.path)
            .iter()
            .map(text)
            .collect::<Vec<_>>()
            .join(".");
        if let Some(message) = self.blocked {
            row(ui, &name, message, false);
            return None;
        }
        let first = self.before.first()?;
        let summary: String = if self.input.mixed || self.alpha.as_ref().is_some_and(|a| a.mixed) {
            "Mixed values".into()
        } else if first.is_null() || first == "" {
            "Unset".into()
        } else {
            display(first)
                .trim_start_matches("GraphicCollection.")
                .chars()
                .take(24)
                .collect()
        };
        let mut edits = None;
        ui.collapsing(format!("{name} · {summary}"), |ui| {
            match self.control.as_str() {
                "boolean" => self.input.boolean(ui),
                "choice" | "reference" => {
                    if matches!(text(&self.path[0]), "Graphic" | "AlternateGraphic") {
                        let mut v = json!(self.input.value());
                        graphics::field(ui, doc, &mut v, &self.choices);
                        if v != self.input.value() {
                            self.input.draft = Some(text(&v).to_owned());
                        }
                    } else {
                        let current = self.input.value();
                        let selected = if current.is_empty() {
                            self.input.hint()
                        } else {
                            current
                        };
                        egui::ComboBox::from_id_salt("choice")
                            .selected_text(selected)
                            .show_ui(ui, |ui| {
                                for v in &self.choices {
                                    if ui.selectable_label(self.input.value() == v, v).clicked() {
                                        self.input.draft = Some(v.clone());
                                    }
                                }
                            });
                    }
                }
                "color" => {
                    ui.label("RGB (#rrggbb)");
                    let [_, r, g, b] = argb(&json!(self.input.value()))
                        .or_else(|| self.before.first().and_then(argb))
                        .unwrap_or(0xff000000)
                        .to_be_bytes();
                    let mut rgb = [r, g, b];
                    if ui.color_edit_button_srgb(&mut rgb).changed() {
                        self.input.draft =
                            Some(format!("#{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2]));
                    }
                    self.input.field(ui, false);
                    ui.label("Alpha (0–255)");
                    if let Some(alpha) = &mut self.alpha {
                        alpha.field(ui, false);
                    }
                }
                _ => {
                    if self.control == "integer" {
                        ui.small("Whole number");
                    }
                    self.input.field(ui, false);
                    if self.control == "text" && ui.small_button("Clear text").clicked() {
                        self.input.draft = Some(String::new());
                    }
                }
            }
            let changed = self.input.changed() || self.alpha.as_ref().is_some_and(Input::changed);
            let valid = changed && self.before.iter().all(|v| self.value(v).is_some());
            if changed && !valid {
                ui.colored_label(
                    ui.visuals().warn_fg_color,
                    "Enter a valid value for all selected objects.",
                );
            }
            if ui
                .add_enabled(valid, egui::Button::new("Review changes…"))
                .clicked()
            {
                edits = self.operations(items);
            }
        });
        edits
    }
}

type Target<'a> = (&'a Value, &'static Value);

pub(crate) struct Panel {
    id: egui::Id,
    fields: Vec<Field>,
    localized: Vec<labels::Label>,
    points: Option<points::Points>,
}

impl Panel {
    pub(crate) fn new(doc: &Document, screen: &Value, items: &[Item<'_>], language: &str) -> Self {
        let mut panel = Self {
            id: egui::Id::unique(uuid::Uuid::new_v4()),
            fields: vec![],
            localized: vec![],
            points: None,
        };
        if let [item] = items {
            panel.points = points::Points::read(item.node);
            return panel;
        }
        let Some(targets) = items
            .iter()
            .map(|item| {
                let spec = catalogue(text(&item.node["objectType"]))
                    .filter(|s| s["group"] != "event-only")?;
                Some((item.node, spec))
            })
            .collect::<Option<Vec<_>>>()
        else {
            return panel;
        };
        if let Some((_, first)) = targets.first() {
            panel.fields = array(&first["properties"])
                .iter()
                .filter(|p| editable(p))
                .filter_map(|p| Field::new(doc, screen, &targets, p))
                .collect();
            panel.localized = ["Text", "AlternateText", "Font"]
                .into_iter()
                .filter_map(|k| labels::Label::new(doc, screen, &targets, k, language))
                .collect();
        }
        panel
    }

    pub(crate) fn show(
        &mut self,
        ui: &mut egui::Ui,
        doc: &Document,
        items: &[Item<'_>],
    ) -> Vec<Value> {
        let mut ops = Vec::new();
        ui.push_id(self.id, |ui| {
            if let [item] = items {
                if let Some(points) = &mut self.points
                    && let Some(op) = points.show(ui, *item)
                {
                    ops.push(op);
                }
                return;
            }
            section(ui, &format!("{} selected", items.len()));
            if self.fields.is_empty() && self.localized.is_empty() {
                ui.weak("No common editable properties.");
            } else {
                egui::CollapsingHeader::new("Shared properties")
                    .default_open(true)
                    .show(ui, |ui| {
                        for label in &mut self.localized {
                            if let Some(changes) = label.show(ui, items) {
                                ops = changes;
                            }
                        }
                        for field in &mut self.fields {
                            if let Some(changes) = field.show(ui, doc, items) {
                                ops = changes;
                            }
                        }
                    });
            }
        });
        ops
    }
}
