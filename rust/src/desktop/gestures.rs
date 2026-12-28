//! Canvas interaction only drafts an operation. Checking and saving are the
//! same explicit steps as for the inspector's Move and Resize commands.
use super::*;
use egui::{Key, PointerButton, Pos2, Rect, Response, Sense, Ui, Vec2};
use serde_json::json;

#[derive(Clone, Copy, Default)]
struct Gesture {
    index: usize,
    origin: Option<Pos2>,
    delta: Vec2,
    resize: bool,
}

fn bounds(item: &Value, frame: Rect, scale: f32) -> Rect {
    let [x, y, w, h] = ["x", "y", "width", "height"]
        .map(|k| number(&item["geometry"][k]).unwrap_or_default() as f32);
    Rect::from_min_size(frame.min + vec2(x, y) * scale, vec2(w, h) * scale)
}

// Screen deltas need converting to a group's coordinate system. A shape
// rotating about a fixed container pivot also rotates its own translation.
fn parent_angle(parent: &Value, target: &Value) -> Option<f32> {
    for item in array(&parent["children"]) {
        let p = &item["properties"];
        let angle = number(&p["RotationAngle"]).unwrap_or_default() as f32;
        if std::ptr::eq(item, target) {
            let fixed = matches!(
                text(&p["RotationCenterPlacement"]),
                "AbsoluteToContainer" | "2"
            ) || p["RotationCenterPlacement"] == 2;
            return Some(if fixed { angle } else { 0. });
        }
        if let Some(degrees) = parent_angle(item, target) {
            return Some(angle + degrees);
        }
    }
    None
}

fn resize(item: &Value, delta: Vec2) -> Option<(i64, i64)> {
    let p = &item["properties"];
    let mut size = ["Width", "Height"].map(|key| number(&p[key]).map(|v| v.round() as i64));
    let mut d = [delta.x as i64, delta.y as i64];
    if let Some(r) = number(&p["Radius"]) {
        size = [Some((r * 2.) as i64); 2];
        d = [if d[0].abs() >= d[1].abs() { d[0] } else { d[1] }; 2];
    } else if let (Some(x), Some(y)) = (number(&p["RadiusX"]), number(&p["RadiusY"])) {
        size = [Some((x * 2.) as i64), Some((y * 2.) as i64)];
    } else if item["objectType"] == "HmiLine" {
        let xy = |k: &str| number(&p[k]).unwrap_or_default();
        size = [
            Some((xy("X2") - xy("X1")).abs() as i64),
            Some((xy("Y2") - xy("Y1")).abs() as i64),
        ];
    }
    let [Some(w), Some(h)] = size else {
        return None;
    };
    let radius = p.get("Radius").is_some() || p.get("RadiusX").is_some();
    let side = |start: i64, inc: i64| {
        let change = if radius { inc + inc % 2 } else { inc };
        let min = if radius {
            2
        } else if start == 0 {
            0
        } else {
            1
        };
        start.saturating_add(change).max(min)
    };
    Some((side(w, d[0]), side(h, d[1])))
}

fn operation(screen: &Value, item: &Value, g: Gesture) -> Option<Value> {
    if g.delta == Vec2::ZERO {
        return None;
    }
    let (layer, angle) = array(&screen["root"]["children"])
        .iter()
        .find_map(|layer| parent_angle(layer, item).map(|degrees| (&layer["name"], degrees)))?;
    let name = &item["name"];
    if g.resize {
        let (width, height) = resize(item, g.delta)?;
        if Some((width, height)) == resize(item, Vec2::ZERO) {
            return None;
        }
        Some(json!({"op":"resizeItem","item":name,"layer":layer,"width":width,"height":height}))
    } else {
        let local = egui::emath::Rot2::from_angle(-angle.to_radians()) * g.delta;
        Some(
            json!({"op":"moveItemBy","item":name,"layer":layer,"dx":local.x.round() as i32,"dy":local.y.round() as i32}),
        )
    }
}

fn arrows(key: Key) -> Option<Vec2> {
    Some(match key {
        Key::ArrowUp => Vec2::UP,
        Key::ArrowDown => Vec2::DOWN,
        Key::ArrowLeft => Vec2::LEFT,
        Key::ArrowRight => Vec2::RIGHT,
        _ => return None,
    })
}

impl Desk {
    pub(super) fn canvas_sense(&self) -> Sense {
        if self.project.is_some() && !self.scripts.running() && self.edit.is_none() {
            Sense::click_and_drag()
        } else {
            Sense::click()
        }
    }

    pub(super) fn canvas_gestures(
        &mut self,
        ui: &Ui,
        response: &Response,
        frame: Rect,
        scale: f32,
    ) {
        let id = response.id.with("pending movement");
        let mut pending = ui
            .data_mut(|data| data.remove_temp::<Gesture>(id))
            .filter(|g| self.selected == Some(g.index));
        if !self.canvas_sense().senses_drag()
            || self.error.is_some()
            || self.path.is_some()
            || self.workspace.is_some()
            || ui.memory(|m| m.top_modal_layer().is_some())
            || egui::Popup::is_any_open(ui.ctx())
            || ui.input(|i| !i.focused || i.key_pressed(Key::Escape))
            || !scale.is_finite()
            || scale <= 0.
        {
            return;
        }
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        if response.clicked() {
            response.request_focus();
        }
        if response.drag_started_by(PointerButton::Primary)
            && let Some(origin) = ui.input(|i| i.pointer.press_origin())
        {
            self.selected = nodes(screen).iter().rposition(|item| {
                (self.wireframe || item["visible"] == true)
                    && bounds(item, frame, scale).contains(origin)
            });
            pending = self.selected.map(|index| Gesture {
                index,
                origin: Some(origin),
                ..Default::default()
            });
            response.request_focus();
        }
        let Some(index) = self.selected else { return };
        if !response.has_focus() {
            return;
        }
        ui.memory_mut(|m| {
            m.set_focus_lock_filter(
                response.id,
                egui::EventFilter {
                    horizontal_arrows: true,
                    vertical_arrows: true,
                    ..Default::default()
                },
            )
        });
        let done = if let Some(g) = pending.as_mut()
            && let Some(origin) = g.origin
        {
            let Some(pos) = ui.input(|i| i.pointer.interact_pos()) else {
                return;
            };
            g.delta = ((pos - origin) / scale).round();
            if response.drag_stopped_by(PointerButton::Primary) {
                true
            } else if response.dragged_by(PointerButton::Primary) {
                false
            } else {
                return;
            }
        } else {
            ui.input(|input| {
                for e in &input.events {
                    if let egui::Event::Key {
                        key,
                        pressed: true,
                        modifiers,
                        ..
                    } = e
                        && !modifiers.alt
                        && let Some(direction) = arrows(*key)
                    {
                        let g = pending.get_or_insert(Gesture {
                            index,
                            resize: modifiers.shift,
                            ..Default::default()
                        });
                        g.delta += direction
                            * if modifiers.command || modifiers.ctrl {
                                10.
                            } else {
                                1.
                            };
                    }
                }
                ![
                    Key::ArrowUp,
                    Key::ArrowDown,
                    Key::ArrowLeft,
                    Key::ArrowRight,
                ]
                .iter()
                .any(|k| input.key_down(*k))
            })
        };
        let Some(g) = pending else {
            if response.hovered() {
                response.clone().on_hover_text("Drag or use arrows to move. Shift + arrows resizes. Hold Ctrl or Cmd for 10 px steps.");
            }
            return;
        };
        let Some(item) = nodes(screen).get(index).copied() else {
            return;
        };
        if done {
            if let Some(op) = operation(screen, item, g) {
                self.edit_screen(op);
            }
            return;
        }
        ui.data_mut(|data| data.insert_temp(id, g));
        let mut rect = bounds(item, frame, scale);
        let label = if g.resize {
            let Some((w, h)) = resize(item, g.delta) else {
                return;
            };
            rect.max = rect.min + vec2(w as f32, h as f32) * scale;
            format!("{w} × {h} px")
        } else {
            rect = rect.translate(g.delta * scale);
            format!("{:+}, {:+} px", g.delta.x, g.delta.y)
        };
        let painter = ui.painter_at(frame);
        painter.rect_filled(rect, 1., ACCENT.gamma_multiply(0.16));
        painter.rect_stroke(rect, 1., (2., ACCENT), egui::StrokeKind::Outside);
        let pos = rect.left_top() + vec2(0., -23.);
        painter.rect_filled(Rect::from_min_size(pos, vec2(130., 22.)), 3., NAVY);
        painter.text(
            pos + vec2(6., 4.),
            egui::Align2::LEFT_TOP,
            label,
            egui::FontId::monospace(13.),
            Color::WHITE,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};
    use egui::{Event, Modifiers};

    #[test]
    fn operation_uses_parent_coordinates_and_local_dimensions() {
        let screen = json!({"root":{"children":[{"name":"Layer_0","children":[{"name":"Group","properties":{"RotationAngle":90},"children":[
            {"name":"Child","properties":{"Width":35,"Height":12},"geometry":{"width":12,"height":35}}
        ]}]}]}});
        let item = nodes(&screen)[0];
        let mut g = Gesture {
            delta: vec2(0., 8.),
            ..Default::default()
        };
        assert_eq!(
            operation(&screen, item, g).unwrap(),
            json!({"op":"moveItemBy","item":"Child","layer":"Layer_0","dx":8,"dy":0})
        );
        g.resize = true;
        assert_eq!(
            operation(&screen, item, g).unwrap(),
            json!({"op":"resizeItem","item":"Child","layer":"Layer_0","width":35,"height":20})
        );
        assert_eq!(
            resize(&json!({"properties":{"Radius":10}}), vec2(1., 0.)),
            Some((22, 22))
        );
        assert!(operation(&screen, item, Gesture::default()).is_none());
    }

    fn project(path: &Path) -> Result<Project> {
        editor::create(path, None)?;
        let mut project = Project::open(path)?;
        for op in [
            json!({"op":"createScreen","name":"Panel","width":320,"height":200}),
            json!({"op":"addItem","type":"HmiRectangle","name":"Box"}),
        ] {
            let plan = batch::apply(&project, &json!({"screen":"Panel","operations":[op]}))?;
            assert!(plan.success(), "{:?}", plan.diagnostics);
            project = project.save(plan.changes)?;
        }
        Ok(project)
    }

    fn draw(ctx: &egui::Context, desk: &mut Desk, events: Vec<Event>) -> Rect {
        let mut frame = Rect::NOTHING;
        let _ = ctx.run(
            egui::RawInput {
                events,
                ..Default::default()
            },
            |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let (area, response) =
                        ui.allocate_exact_size(vec2(640., 400.), desk.canvas_sense());
                    frame = area;
                    desk.canvas_gestures(ui, &response, frame, 2.);
                });
            },
        );
        frame
    }

    #[test]
    fn drag_and_keys_open_drafts_without_persisting() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Canvas.deifinu");
        let project = project(&root)?;
        let before = project.fingerprint(&project.screens()[0])?;
        let mut desk = Desk::default();
        assert!(!desk.canvas_sense().senses_drag());
        desk.open(&root)?;
        let ctx = egui::Context::default();
        let frame = draw(&ctx, &mut desk, vec![]);
        let start = bounds(nodes(&desk.doc.screens[0])[0], frame, 2.).center();
        let end = start + vec2(28., 16.);
        let pointer = |pos, pressed| Event::PointerButton {
            pos,
            pressed,
            button: PointerButton::Primary,
            modifiers: Modifiers::NONE,
        };
        draw(
            &ctx,
            &mut desk,
            vec![Event::PointerMoved(start), pointer(start, true)],
        );
        draw(&ctx, &mut desk, vec![Event::PointerMoved(end)]);
        assert_eq!(desk.selected, Some(0));
        assert!(desk.edit.is_none());
        draw(&ctx, &mut desk, vec![pointer(end, false)]);
        assert!(desk.edit.take().is_some());
        draw(&ctx, &mut desk, vec![]);
        let key = |pressed| Event::Key {
            key: Key::ArrowRight,
            physical_key: None,
            pressed,
            repeat: false,
            modifiers: Modifiers::SHIFT,
        };
        draw(&ctx, &mut desk, vec![key(true)]);
        assert!(desk.edit.is_none());
        draw(&ctx, &mut desk, vec![key(false)]);
        assert!(desk.edit.is_some());
        assert!(!desk.canvas_sense().senses_drag());
        let project = Project::open(&root)?;
        assert_eq!(before, project.fingerprint(&project.screens()[0])?);
        Ok(())
    }
}
