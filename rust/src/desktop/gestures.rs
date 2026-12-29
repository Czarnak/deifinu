//! Canvas changes always go through the checked project draft. A pointer
//! gesture accumulates one change in engineering pixels until release.
use super::arrange::{Item, selected};
use super::*;
use egui::{Key, PointerButton, Pos2, Rect, Response, Sense, Ui, Vec2, emath::Rot2};
use serde_json::json;

#[derive(Clone, Copy, PartialEq, Default)]
enum Drag {
    #[default]
    Move,
    Resize,
    Point(usize),
}

#[derive(Clone, Copy, Default)]
struct Gesture {
    index: usize,
    origin: Option<Pos2>,
    delta: Vec2,
    drag: Drag,
}

#[derive(Clone, Copy)]
struct Outline {
    origin: Vec2,
    rotation: Rot2,
    size: Vec2,
}

impl Outline {
    fn new(item: Item<'_>, scene: &Scene) -> Self {
        if let Some(corners) = scene.find(&item.address()).and_then(|hit| hit.corners()) {
            let [origin, right, _, bottom] = corners.map(|(x, y)| vec2(x as f32, y as f32));
            let x = right - origin;
            let y = bottom - origin;
            let angle = if x.length_sq() > 0. {
                x.angle()
            } else {
                y.angle() - std::f32::consts::FRAC_PI_2
            };
            Self {
                origin,
                rotation: Rot2::from_angle(angle),
                size: vec2(x.length(), y.length()),
            }
        } else {
            let [x, y, w, h] = item.bounds(scene);
            Self {
                origin: vec2(x, y),
                size: vec2(w, h),
                rotation: Rot2::IDENTITY,
            }
        }
    }

    fn corner(&self) -> Vec2 {
        self.origin + self.rotation * self.size
    }

    fn paint(&self, painter: &egui::Painter, frame: Rect, scale: f32, color: Color) {
        let s = self.size;
        let points = [Vec2::ZERO, vec2(s.x, 0.), s, vec2(0., s.y)]
            .map(|p| frame.min + (self.origin + self.rotation * p) * scale);
        painter.add(egui::Shape::closed_line(points.to_vec(), (2., color)));
    }
}

fn points(node: &Value) -> Option<Vec<Vec2>> {
    let p = &node["properties"];
    match text(&node["objectType"]) {
        "HmiLine" => Some(vec![
            vec2(number(&p["X1"])? as f32, number(&p["Y1"])? as f32),
            vec2(number(&p["X2"])? as f32, number(&p["Y2"])? as f32),
        ]),
        "HmiPolygon" | "HmiPolyline" => p["Points"]
            .as_array()?
            .iter()
            .map(|value| {
                let (x, y) = value.as_str()?.split_once(',')?;
                let v = vec2(x.trim().parse().ok()?, y.trim().parse().ok()?);
                (v.is_finite() && v.round() == v).then_some(v)
            })
            .collect(),
        _ => None,
    }
}

fn extent(list: &[Vec2]) -> (Vec2, Vec2) {
    let min = list.iter().fold(Vec2::INFINITY, |lo, &p| lo.min(p));
    let max = list.iter().fold(-Vec2::INFINITY, |hi, &p| hi.max(p));
    (min, max - min)
}

fn read_size(item: &Value) -> Option<Vec2> {
    let p = &item["properties"];
    if let Some(list) = points(item).filter(|points| !points.is_empty()) {
        return Some(extent(&list).1);
    }
    if let Some(radius) = number(&p["Radius"]) {
        return Some(Vec2::splat(2. * radius as f32));
    }
    let size = |axis: &str, key: &str| number(&p[axis]).map(|r| 2. * r).or_else(|| number(&p[key]));
    Some(vec2(
        size("RadiusX", "Width")? as f32,
        size("RadiusY", "Height")? as f32,
    ))
}

fn resize(item: &Value, delta: Vec2) -> Option<Vec2> {
    let mut d = delta.round();
    let size = read_size(item)?;
    let props = &item["properties"];
    let radial = props.get("Radius").is_some() || props.get("RadiusX").is_some();
    if props.get("Radius").is_some() {
        d = Vec2::splat(if d.x.abs() >= d.y.abs() { d.x } else { d.y });
    }
    let edges = matches!(
        text(&item["objectType"]),
        "HmiLine" | "HmiPolyline" | "HmiPolygon"
    );
    let side = |start: f32, inc: f32| {
        if radial {
            return (start + inc + inc % 2.).max(2.);
        }
        if edges && item["objectType"] != "HmiLine" && start == 0. {
            return 0.;
        }
        (start + inc).max(if edges { 0. } else { 1. })
    };
    let next = vec2(side(size.x, d.x), side(size.y, d.y));
    (next != Vec2::ZERO).then_some(next)
}

// A relative pivot changes when the bounds change. Cancel its translation in
// parent coordinates so the opposite corner (or unedited vertices) stays put.
fn correction(item: Item<'_>, origin_delta: Vec2, size_delta: Vec2) -> Vec2 {
    if item.fixed() || item.rotation() == 0. {
        return Vec2::ZERO;
    }
    let p = &item.node["properties"];
    let mut factor = Vec2::splat(1.);
    let mode = &p["RotationCenterPlacement"];
    if mode == 1 || matches!(text(mode), "NormedFromCenter" | "1") {
        factor += vec2(
            number(&p["RotationCenterX"]).unwrap_or_default() as f32,
            number(&p["RotationCenterY"]).unwrap_or_default() as f32,
        );
    }
    let pivot = origin_delta + size_delta * factor * 0.5;
    (Rot2::from_angle(item.rotation().to_radians()) * pivot - pivot).round()
}

fn offset(op: &mut Value, delta: Vec2) {
    if delta.x != 0. {
        op["dx"] = json!(delta.x as i32);
    }
    if delta.y != 0. {
        op["dy"] = json!(delta.y as i32);
    }
}

fn resize_operation(item: Item<'_>, size: Vec2) -> Option<Value> {
    let old = read_size(item.node)?;
    if old == size {
        return None;
    }
    let mut op = item.operation("resizeItem");
    op["width"] = json!(size.x as i32);
    op["height"] = json!(size.y as i32);
    offset(&mut op, correction(item, Vec2::ZERO, size - old));
    Some(op)
}

fn change_point(item: Item<'_>, list: &mut [Vec2], index: usize, delta: Vec2) -> Vec<Value> {
    if delta.round() == Vec2::ZERO || index >= list.len() {
        return vec![];
    }
    let (old, size) = extent(list);
    list[index] += delta.round();
    let (next, new_size) = extent(list);
    let mut op = item.operation("setItemPoints");
    op["points"] = Value::Array(
        list.iter()
            .map(|p| json!({"x":p.x as i32,"y":p.y as i32}))
            .collect(),
    );
    let mut ops = vec![op];
    let shift = correction(item, next - old, new_size - size);
    if shift != Vec2::ZERO {
        let mut op = item.operation("moveItemBy");
        op["dx"] = json!(shift.x as i32);
        op["dy"] = json!(shift.y as i32);
        ops.push(op);
    }
    ops
}

fn handles(item: Item<'_>, outline: Outline, point_mode: bool) -> Vec<(Vec2, Drag)> {
    if point_mode && let Some(points) = points(item.node) {
        let min = extent(&points).0;
        return points
            .into_iter()
            .enumerate()
            .map(|(index, p)| {
                (
                    outline.origin + outline.rotation * (p - min),
                    Drag::Point(index),
                )
            })
            .collect();
    }
    if item.node["objectType"] != "HmiGroup" && read_size(item.node).is_some() {
        return vec![(outline.corner(), Drag::Resize)];
    }
    vec![]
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

fn keys(ui: &Ui, pending: &mut Option<Gesture>, index: usize, step: i32) -> bool {
    ui.input(|input| {
        for event in &input.events {
            if let egui::Event::Key {
                key,
                pressed: true,
                modifiers,
                ..
            } = event
                && !modifiers.alt
                && let Some(direction) = arrows(*key)
            {
                let g = pending.get_or_insert(Gesture {
                    index,
                    drag: if modifiers.shift {
                        Drag::Resize
                    } else {
                        Drag::Move
                    },
                    ..Default::default()
                });
                g.delta += direction
                    * if modifiers.command || modifiers.ctrl {
                        step as f32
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
}

struct Canvas<'a> {
    scene: &'a Scene,
    arrange: &'a arrange::Arrange,
    painter: egui::Painter,
    frame: Rect,
    scale: f32,
}

impl Canvas<'_> {
    fn display_handles(&self, items: &[Item<'_>], pointer: Option<Pos2>) -> Option<Drag> {
        let mut hovered = None;
        for (index, &item) in items.iter().enumerate() {
            let outline = Outline::new(item, self.scene);
            let color = if index == 0 {
                Color::from_rgb(0, 132, 221)
            } else {
                ACCENT
            };
            outline.paint(&self.painter, self.frame, self.scale, color);
            if items.len() != 1 {
                continue;
            }
            for (p, role) in handles(item, outline, self.arrange.points) {
                let pos = self.frame.min + p * self.scale;
                let near = pointer.is_some_and(|point| pos.distance(point) <= 7.);
                if near {
                    hovered = Some(role);
                }
                let rect = Rect::from_center_size(pos, Vec2::splat(if near { 11. } else { 8. }));
                self.painter
                    .rect_filled(rect, 1., if near { color } else { Color::WHITE });
                self.painter
                    .rect_stroke(rect, 1., (1.5, color), egui::StrokeKind::Inside);
            }
        }
        hovered
    }

    fn preview(&self, items: &[Item<'_>], g: Gesture, alt: bool, done: bool) -> Vec<Value> {
        let Some(&first) = items.first() else {
            return vec![];
        };
        let outline = Outline::new(first, self.scene);
        let snapped = |start: Vec2| {
            if g.origin.is_some() && self.arrange.snapping && !alt {
                self.arrange.snap(start + g.delta, false) - start
            } else {
                g.delta
            }
        };
        let mut anchor = outline.origin;
        let label = match g.drag {
            Drag::Move => {
                let delta = snapped(outline.origin);
                if done {
                    return items
                        .iter()
                        .filter(|item| !item.covered)
                        .filter_map(|item| item.movement(delta))
                        .collect();
                }
                for &item in items {
                    let mut ghost = Outline::new(item, self.scene);
                    ghost.origin += delta;
                    ghost.paint(&self.painter, self.frame, self.scale, ACCENT);
                }
                anchor += delta;
                format!("{:+.0}, {:+.0} px", delta.x, delta.y)
            }
            Drag::Resize => {
                if items.len() != 1 || first.node["objectType"] == "HmiGroup" {
                    return vec![];
                }
                let delta = if g.origin.is_some() {
                    outline.rotation.inverse() * snapped(outline.corner())
                } else {
                    g.delta
                };
                let Some(size) = resize(first.node, delta) else {
                    return vec![];
                };
                if done {
                    return resize_operation(first, size).into_iter().collect();
                }
                let ghost = Outline { size, ..outline };
                ghost.paint(&self.painter, self.frame, self.scale, ACCENT);
                format!("{:.0} × {:.0} px", size.x, size.y)
            }
            Drag::Point(index) => {
                let Some(mut list) = points(first.node) else {
                    return vec![];
                };
                let Some(&old) = list.get(index) else {
                    return vec![];
                };
                let min = extent(&list).0;
                let pos = |v: Vec2| outline.origin + outline.rotation * (v - min);
                let delta = outline.rotation.inverse() * snapped(pos(old));
                if done {
                    return change_point(first, &mut list, index, delta);
                }
                list[index] += delta.round();
                let mut ghost = list
                    .iter()
                    .map(|&v| self.frame.min + pos(v) * self.scale)
                    .collect::<Vec<_>>();
                if first.node["objectType"] == "HmiPolygon" {
                    ghost.push(ghost[0]);
                }
                self.painter.add(egui::Shape::line(ghost, (2., ACCENT)));
                let p = list[index];
                anchor = pos(p);
                format!("{:.0}, {:.0} px", p.x, p.y)
            }
        };
        let pos = self.frame.min + anchor * self.scale;
        let pos = Pos2::new(pos.x, (pos.y - 23.).max(self.frame.top()));
        self.painter
            .rect_filled(Rect::from_min_size(pos, vec2(134., 22.)), 3., NAVY);
        self.painter.text(
            pos + vec2(6., 4.),
            egui::Align2::LEFT_TOP,
            label,
            egui::FontId::monospace(13.),
            Color::WHITE,
        );
        vec![]
    }
}

impl Desk {
    pub(super) fn canvas_sense(&self) -> Sense {
        if (self.editing() || self.scripts.operating()) && self.edit.is_none() {
            Sense::click_and_drag()
        } else {
            Sense::click()
        }
    }

    pub(super) fn paint_grid(&self, ui: &Ui, frame: Rect, scale: f32) {
        if !self.arrange.grid || !scale.is_finite() || scale <= 0. {
            return;
        }
        let painter = ui.painter_at(frame);
        let clip = painter.clip_rect();
        let spacing = self.arrange.step.max(1) as f32 * scale;
        // Decimate at low zoom. Never draw thousands of coincident lines.
        let step = spacing * (6. / spacing).ceil().max(1.);
        let stroke = (1., NAVY.gamma_multiply(0.18));
        for axis in 0..2 {
            let first = ((clip.min[axis] - frame.min[axis]) / step).ceil() as i32;
            let last = ((clip.max[axis] - frame.min[axis]) / step).floor() as i32;
            for i in first..=last {
                let p = frame.min[axis] + i as f32 * step;
                if axis == 0 {
                    painter.vline(p, clip.y_range(), stroke);
                } else {
                    painter.hline(clip.x_range(), p, stroke);
                }
            }
        }
    }

    fn selection_shortcut(&mut self, ui: &Ui) -> bool {
        if ui.input(|i| i.modifiers.command && i.key_pressed(Key::A)) {
            self.arrange_all();
        } else if ui.input(|i| {
            i.events.iter().any(|e| matches!(e, egui::Event::Copy))
                || i.modifiers.command && i.key_pressed(Key::C)
        }) {
            if self.selected.is_some() {
                let result = self.arrange_copy();
                self.report(result);
            }
        } else if ui.input(|i| {
            i.events.iter().any(|e| matches!(e, egui::Event::Paste(_)))
                || i.modifiers.command && i.key_pressed(Key::V)
        }) {
            self.arrange_paste(None);
        } else if ui.input(|i| i.key_pressed(Key::Delete) || i.key_pressed(Key::Backspace)) {
            self.arrange_delete();
        } else {
            return false;
        }
        true
    }

    pub(super) fn canvas_gestures(
        &mut self,
        ui: &Ui,
        response: &Response,
        frame: Rect,
        scale: f32,
    ) {
        let id = response.id.with(("pending movement", self.screen));
        let mut pending = ui
            .data_mut(|d| d.remove_temp::<Gesture>(id))
            .filter(|g| self.selected == Some(g.index));
        if !self.canvas_sense().senses_drag()
            || self.inspected.is_some()
            || self.error.is_some()
            || self.path.is_some()
            || self.workspace.is_some()
            || self.workspace_modal()
            || ui.memory(|m| m.top_modal_layer().is_some())
            || egui::Popup::is_any_open(ui.ctx())
            || ui.input(|i| !i.focused)
            || !scale.is_finite()
            || scale <= 0.
        {
            return;
        }
        if response.clicked() {
            response.request_focus();
        }
        if response.has_focus() {
            if ui.input(|i| i.key_pressed(Key::Escape)) {
                if pending.is_none() {
                    self.arrange_click(None, false);
                }
                return;
            }
            if self.selection_shortcut(ui) {
                return;
            }
        }
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        let canvas = Canvas {
            scene: &self.scene,
            arrange: &self.arrange,
            painter: ui.painter_at(frame),
            frame,
            scale,
        };
        let items = selected(screen, &self.arranged_indices());
        let starting = response.drag_started_by(PointerButton::Primary);
        let pointer = if starting {
            ui.input(|i| i.pointer.press_origin())
        } else {
            response.hover_pos()
        };
        let handle = canvas.display_handles(&items, pointer);
        if handle.is_some() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::Crosshair);
        }
        if starting && let Some(origin) = pointer {
            if ui.input(|i| i.modifiers.shift) {
                return;
            }
            if handle.is_none() {
                let p = (origin - frame.min) / scale;
                let Some(hit) = self.scene.edit_hit(p.x as f64, p.y as f64) else {
                    return;
                };
                let Some(index) = nodes(screen)
                    .iter()
                    .position(|node| node["id"] == hit.address.id)
                else {
                    return;
                };
                if self.selected != Some(index) && !self.arrange.contains(index) {
                    self.arrange.clear_selection();
                    self.selected = Some(index);
                }
            }
            pending = self.selected.map(|index| Gesture {
                index,
                drag: handle.unwrap_or_default(),
                origin: Some(origin),
                ..Default::default()
            });
            response.request_focus();
        }
        let Some(index) = self.selected else {
            return;
        };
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
            g.delta = (pos - origin) / scale;
            if response.drag_stopped_by(PointerButton::Primary) {
                true
            } else if response.dragged_by(PointerButton::Primary) {
                false
            } else {
                return;
            }
        } else {
            keys(ui, &mut pending, index, self.arrange.step)
        };
        let Some(g) = pending else {
            if response.hovered() {
                response.clone().on_hover_text("Drag to move. Arrows nudge. Shift + arrows resize. Ctrl or Cmd uses grid steps.");
            }
            return;
        };
        let items = if starting {
            selected(screen, &self.arranged_indices())
        } else {
            items
        };
        let canvas = Canvas {
            scene: &self.scene,
            arrange: &self.arrange,
            painter: ui.painter_at(frame),
            frame,
            scale,
        };
        let ops = canvas.preview(&items, g, ui.input(|i| i.modifiers.alt), done);
        if !done {
            ui.data_mut(|d| d.insert_temp(id, g));
        } else if !ops.is_empty() {
            self.draft_operations(ops);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};
    use egui::{Event, Modifiers};

    #[test]
    fn snapped_multi_drag_keeps_offsets_and_alt_bypasses_the_grid() {
        let screen = json!({"root":{"children":[{"name":"Layer_0","children":[
            {"id":"a","name":"First","geometry":{"x":12,"y":44,"width":60,"height":30}},
            {"id":"b","name":"Second","geometry":{"x":150,"y":71,"width":80,"height":30}}
        ]}]}});
        let scene = Scene::default();
        let arrange = arrange::Arrange::default();
        let ctx = egui::Context::default();
        let canvas = Canvas {
            scene: &scene,
            arrange: &arrange,
            painter: ctx.debug_painter(),
            frame: Rect::EVERYTHING,
            scale: 1.,
        };
        let items = selected(&screen, &[0, 1]);
        let drag = Gesture {
            origin: Some(Pos2::ZERO),
            delta: vec2(6., 4.),
            ..Default::default()
        };
        for (alt, dx, dy) in [(false, 8, 6), (true, 6, 4)] {
            let ops = canvas.preview(&items, drag, alt, true);
            assert_eq!(ops.len(), 2);
            for op in ops {
                assert_eq!(op["dx"], dx);
                assert_eq!(op["dy"], dy);
            }
        }
    }

    #[test]
    fn relative_rotation_compensates_a_changed_pivot_for_points_and_size() {
        let mut screen = json!({"root":{"children":[{"name":"Layer_0","children":[
            {"id":"1","name":"Triangle","objectType":"HmiPolygon","geometry":{"width":20,"height":20},
             "properties":{"RotationAngle":90,"Points":["0,0","20,0","10,20"]}}
        ]}]}});
        let node = selected(&screen, &[0])[0];
        let mut list = points(node.node).unwrap();
        let ops = change_point(node, &mut list, 1, vec2(10., 0.));
        assert_eq!(ops[0]["op"], "setItemPoints");
        assert_eq!(ops[0]["points"][1], json!({"x":30,"y":0}));
        assert_eq!(
            ops[1],
            json!({"op":"moveItemBy","item":"Triangle","layer":"Layer_0","dx":-5,"dy":5})
        );
        let resize = resize_operation(node, vec2(30., 20.)).unwrap();
        assert_eq!(resize["dx"], -5);
        assert_eq!(resize["dy"], 5);
        screen["root"]["children"][0]["children"][0]["properties"]["RotationCenterPlacement"] =
            json!("AbsoluteToContainer");
        let fixed = selected(&screen, &[0])[0];
        let mut list = points(fixed.node).unwrap();
        assert_eq!(change_point(fixed, &mut list, 1, vec2(10., 0.)).len(), 1);
        assert_eq!(fixed.movement(vec2(0., 3.)).unwrap()["dx"], 3);
    }

    #[test]
    fn operation_uses_parent_coordinates_and_local_dimensions() {
        let screen = json!({"root":{"children":[{"name":"Layer_0","children":[{"name":"Group","properties":{"RotationAngle":90},"children":[
            {"name":"Child","properties":{"Width":35,"Height":12},"geometry":{"width":12,"height":35}}
        ]}]}]}});
        let child = selected(&screen, &[0])[0];
        assert_eq!(
            child.movement(vec2(0., 8.)).unwrap(),
            json!({"op":"moveItemBy","item":"Child","layer":"Layer_0","dx":8,"dy":0})
        );
        let size = resize(child.node, vec2(0., 8.)).unwrap();
        assert_eq!(
            resize_operation(child, size).unwrap(),
            json!({"op":"resizeItem","item":"Child","layer":"Layer_0","width":35,"height":20})
        );
        assert_eq!(
            resize(&json!({"properties":{"Radius":10}}), vec2(1., 0.)),
            Some(vec2(22., 22.))
        );
        assert!(child.movement(Vec2::ZERO).is_none());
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
        ctx.run_ui(
            egui::RawInput {
                events,
                ..Default::default()
            },
            |ui| {
                egui::CentralPanel::default().show(ui, |ui| {
                    let (area, response) =
                        ui.allocate_exact_size(vec2(640., 400.), desk.canvas_sense());
                    frame = area;
                    desk.canvas_gestures(ui, &response, frame, 2.);
                });
            },
        )
        .drop_without_applying_deltas();
        frame
    }

    #[test]
    fn drag_over_compiled_contents_moves_only_the_placed_faceplate() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Canvas.deifinu");
        let mut desk = Desk::default();
        desk.example()?;
        editor::create_from_document(&root, &desk.doc, None)?;
        desk.open(&root)?;
        desk.switch_screen(desk.doc.screen("Stress")?);
        desk.refresh_scene()?;
        let inner = desk.scene.hit(24., 18.).unwrap();
        assert_eq!(inner.name, "Linked panel");
        assert!(!inner.address.route.is_empty());

        let ctx = egui::Context::default();
        let frame = draw(&ctx, &mut desk, vec![]);
        desk.arrange.snapping = false;
        let start = frame.min + vec2(48., 36.);
        let press = Event::PointerButton {
            pos: start,
            pressed: true,
            button: PointerButton::Primary,
            modifiers: Modifiers::NONE,
        };
        draw(&ctx, &mut desk, vec![Event::PointerMoved(start), press]);
        draw(
            &ctx,
            &mut desk,
            vec![Event::PointerMoved(start + vec2(20., 0.))],
        );
        assert_eq!(desk.arranged_indices(), [0]);

        draw(
            &ctx,
            &mut desk,
            vec![Event::PointerButton {
                pos: start + vec2(20., 0.),
                pressed: false,
                button: PointerButton::Primary,
                modifiers: Modifiers::NONE,
            }],
        );
        assert!(desk.edit.is_none() && desk.dirty(), "{:?}", desk.error);
        assert_eq!(desk.arranged_indices(), [0]);
        desk.refresh_scene()?;
        let items = nodes(&desk.doc.screens[desk.screen]);
        assert_eq!(number(&items[0]["geometry"]["x"]), Some(22.));
        assert_eq!(number(&items[1]["geometry"]["x"]), Some(68.));
        assert_eq!(desk.scene.hit(66., 18.).unwrap().name, "Linked panel");
        Ok(())
    }

    #[test]
    fn drag_and_keys_apply_on_release_without_saving() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Canvas.deifinu");
        let project = project(&root)?;
        let before = project.fingerprint(&project.screens()[0])?;
        let mut desk = Desk::default();
        assert!(!desk.canvas_sense().senses_drag());
        desk.open(&root)?;
        let ctx = egui::Context::default();
        desk.refresh_scene()?;
        let frame = draw(&ctx, &mut desk, vec![]);
        let outline = Outline::new(selected(&desk.doc.screens[0], &[0])[0], &desk.scene);
        let start = frame.min + outline.origin + outline.corner();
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
        assert!(desk.edit.is_none() && desk.dirty(), "{:?}", desk.error);
        assert_eq!(desk.selected, Some(0));
        assert!(desk.canvas_sense().senses_drag());
        let moved = desk.project.as_ref().unwrap().revision();
        desk.refresh_scene()?;
        let after = Outline::new(selected(&desk.doc.screens[0], &[0])[0], &desk.scene);
        assert_ne!(after.origin, outline.origin);
        draw(&ctx, &mut desk, vec![]);
        let key = |pressed| Event::Key {
            key: Key::ArrowRight,
            physical_key: None,
            pressed,
            repeat: false,
            modifiers: Modifiers::SHIFT,
        };
        draw(&ctx, &mut desk, vec![key(true)]);
        assert_eq!(desk.project.as_ref().unwrap().revision(), moved);
        draw(&ctx, &mut desk, vec![key(false)]);
        assert!(desk.edit.is_none() && desk.canvas_sense().senses_drag());
        desk.refresh_scene()?;
        let resized = Outline::new(selected(&desk.doc.screens[0], &[0])[0], &desk.scene);
        assert_eq!(resized.size.x, after.size.x + 1.);
        let record: Value = serde_json::from_slice(desk.draft.recovery.as_deref().unwrap())?;
        assert_eq!(array(&record["requests"]).len(), 2);
        let project = Project::open(&root)?;
        assert_eq!(before, project.fingerprint(&project.screens()[0])?);
        Ok(())
    }
}
