//! Numeric source coordinates are relative to the object origin. Keep the
//! full signed 32-bit range even when canvas handles would round in f32.
use super::*;

type Point = [i32; 2];

pub(super) struct Points {
    source: Vec<Point>,
    draft: Vec<Point>,
    minimum: usize,
    fixed: bool,
}

fn coordinate(n: f64) -> Option<i32> {
    (n.fract() == 0. && (i32::MIN as f64..=i32::MAX as f64).contains(&n)).then_some(n as i32)
}

impl Points {
    pub(super) fn read(node: &Value) -> Option<Self> {
        let props = &node["properties"];
        let kind = text(&node["objectType"]);
        let minimum = if kind == "HmiPolygon" { 3 } else { 2 };
        let fixed = kind == "HmiLine";
        let source = match kind {
            "HmiLine" => {
                let get = |key: &str| {
                    let Some(v) = props.get(key) else {
                        return Some(0);
                    };
                    coordinate(v.as_f64().or_else(|| text(v).trim().parse().ok())?)
                };
                vec![[get("X1")?, get("Y1")?], [get("X2")?, get("Y2")?]]
            }
            "HmiPolygon" | "HmiPolyline" => props["Points"]
                .as_array()?
                .iter()
                .map(|v| {
                    let (x, y) = v.as_str()?.split_once(',')?;
                    Some([
                        coordinate(x.trim().parse().ok()?)?,
                        coordinate(y.trim().parse().ok()?)?,
                    ])
                })
                .collect::<Option<Vec<_>>>()?,
            _ => return None,
        };
        (source.len() >= minimum).then(|| Self {
            draft: source.clone(),
            source,
            minimum,
            fixed,
        })
    }

    fn remove(&mut self, i: usize) {
        if !self.fixed && self.draft.len() > self.minimum && i < self.draft.len() {
            self.draft.remove(i);
        }
    }

    fn add(&mut self) {
        if !self.fixed
            && let Some(&last) = self.draft.last()
        {
            self.draft.push(last);
        }
    }

    fn operation(&self, item: Item<'_>) -> Value {
        let mut op = item.operation("setItemPoints");
        op["points"] = Value::Array(
            self.draft
                .iter()
                .map(|[x, y]| json!({"x":x,"y":y}))
                .collect(),
        );
        op
    }

    pub(super) fn show(&mut self, ui: &mut egui::Ui, item: Item<'_>) -> Option<Value> {
        let mut operation = None;
        ui.collapsing(format!("Edit points ({})", self.draft.len()), |ui| {
            ui.small(
                "X and Y in pixels relative to the object origin. Click a coordinate to type it.",
            );
            let mut remove = None;
            let len = self.draft.len();
            let height = ui.spacing().interact_size.y;
            egui::ScrollArea::vertical()
                .id_salt("vertices")
                .max_height(240.)
                .show_rows(ui, height, len, |ui, range| {
                    for i in range {
                        ui.horizontal(|ui| {
                            ui.label(format!("{}", i + 1));
                            for (axis, value) in ["X", "Y"].into_iter().zip(&mut self.draft[i]) {
                                ui.add(egui::DragValue::new(value).prefix(format!("{axis} ")));
                            }
                            if !self.fixed
                                && ui
                                    .add_enabled(len > self.minimum, egui::Button::new("−"))
                                    .on_hover_text("Remove point")
                                    .clicked()
                            {
                                remove = Some(i);
                            }
                        });
                    }
                });
            if let Some(index) = remove {
                self.remove(index);
            }
            ui.horizontal_wrapped(|ui| {
                if !self.fixed && ui.button("Add point").clicked() {
                    self.add();
                }
                if ui
                    .add_enabled(
                        self.source != self.draft,
                        egui::Button::new("Review points…"),
                    )
                    .clicked()
                {
                    operation = Some(self.operation(item));
                }
                if self.source != self.draft && ui.button("Reset").clicked() {
                    self.draft.clone_from(&self.source);
                }
            });
        });
        operation
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{example, stage};
    use super::*;

    #[test]
    fn line_endpoints_are_fixed_and_exact_beyond_canvas_precision() {
        let node = json!({"objectType":"HmiLine","properties":{"X1":-2,"X2":16777217,"Y2":7}});
        let mut points = Points::read(&node).unwrap();
        points.add();
        points.remove(0);
        assert_eq!(points.draft, [[-2, 0], [16777217, 7]]);
        for invalid in [json!(-2147483649_i64), json!(1.5), json!("NaN")] {
            let mut bad = node.clone();
            bad["properties"]["Y1"] = invalid;
            assert!(Points::read(&bad).is_none());
        }
    }

    #[test]
    fn polygon_and_polyline_operations_keep_minimum_and_use_relative_coordinates() -> Result<()> {
        let (_temp, p) = example(json!([
            {"op":"addItem","type":"HmiPolygon","name":"Triangle"},
            {"op":"addItem","type":"HmiPolyline","name":"Path"}
        ]))?;
        let doc = Document::from_project(&p)?;
        let screen = &doc.screens[0];
        let mut ops = vec![];
        for item in arrange::selected(screen, &[0, 1]) {
            let mut points = Points::read(item.node).unwrap();
            let min = if item.node["name"] == "Triangle" {
                3
            } else {
                2
            };
            for _ in 0..points.source.len() {
                points.remove(0);
            }
            assert_eq!(points.draft.len(), min);
            points.add();
            assert_eq!(points.draft[min], points.draft[min - 1]);
            points.draft[0] = [-10, 7];
            points.draft[min] = [3, 12];
            let op = points.operation(item);
            assert_eq!(op["op"], "setItemPoints");
            assert_eq!(op["layer"], "Layer_0");
            ops.push(op);
        }
        let next = Document::from_project(&stage(&p, json!(ops))?)?;
        for item in nodes(&next.screens[0]) {
            let p = Points::read(item).unwrap();
            assert_eq!(p.source[0], [-10, 7]);
            assert_eq!(p.source.last(), Some(&[3, 12]));
            assert_eq!(p.source.len(), p.minimum + 1);
        }
        Ok(())
    }
}
