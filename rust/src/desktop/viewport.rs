//! Pan and zoom the viewport independently of selections and project edits.
use super::*;
use egui::{
    Pos2, Rect, ScrollArea, Vec2,
    scroll_area::{ScrollSource, State},
};

fn zoom_offset(view: Vec2, pixels: Vec2, anchor: Vec2, offset: Vec2, from: f32, to: f32) -> Vec2 {
    // The canvas is centered when it fits, with a six point gutter otherwise.
    let center = |scale| view.max(pixels * scale + Vec2::splat(12.)) * 0.5;
    let relative = (anchor + offset - center(from)) / from;
    (center(to) + relative * to - anchor).clamp(Vec2::ZERO, center(to) * 2. - view)
}

#[derive(Default)]
pub(super) struct Navigation {
    panning: bool,
    pub scale: Option<f32>,
}

impl Navigation {
    pub fn prepare(
        &mut self,
        ui: &egui::Ui,
        salt: impl std::hash::Hash + std::fmt::Debug + Copy,
        enabled: bool,
        scale: &mut f32,
        zoom: &mut Option<f32>,
        pixels: Vec2,
    ) -> (ScrollArea, bool) {
        self.scale = Some(*scale);
        let area = ScrollArea::both().auto_shrink(false).id_salt(salt);
        if !enabled {
            self.panning = false;
            return (area, false);
        }
        let view = Rect::from_min_size(ui.cursor().min, ui.available_size());
        let hover = ui.rect_contains_pointer(view);
        let (start, down, released, delta, pos, factor) = ui.input(|input| {
            let p = &input.pointer;
            (
                p.primary_pressed() && input.key_down(egui::Key::Space),
                p.primary_down(),
                p.primary_released(),
                p.delta(),
                p.hover_pos().unwrap_or(Pos2::ZERO),
                input.zoom_delta(),
            )
        });
        let begin = start && hover && !ui.ctx().egui_wants_keyboard_input();
        let pan = begin || (self.panning && (down || released));
        self.panning = pan && down;
        if !pan
            && (!hover || down || released || factor == 1. || !factor.is_finite() || factor <= 0.)
        {
            return (area, false);
        }
        let id = ui.make_persistent_id(egui::IdSalt::new(salt));
        let offset = State::load(ui.ctx(), id)
            .unwrap_or_default()
            .clamped_offset();
        let next = if pan {
            ui.ctx().set_cursor_icon(egui::CursorIcon::Grabbing);
            if begin {
                offset
            } else {
                (offset - delta).max(Vec2::ZERO)
            }
        } else {
            let to = (*scale * factor).clamp(0.01, 8.);
            let next = zoom_offset(view.size(), pixels, pos - view.min, offset, *scale, to);
            *scale = to;
            *zoom = Some(to);
            next
        };
        (
            area.scroll_source(ScrollSource::SCROLL_BAR)
                .scroll_offset(next),
            pan,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zoom_preserves_pointer_position_and_clamps_at_fit() {
        let view = vec2(600., 400.);
        let pixels = vec2(1200., 800.);
        let anchor = vec2(70., 220.);
        let offset = vec2(220., 40.);
        let next = zoom_offset(view, pixels, anchor, offset, 1., 2.);
        assert_eq!(next, vec2(504., 294.));
        assert_eq!(zoom_offset(view, pixels, anchor, next, 2., 1.), offset);
        assert_eq!(zoom_offset(view, pixels, anchor, next, 2., 0.2), Vec2::ZERO);
        assert_eq!(
            zoom_offset(view, pixels, anchor, Vec2::ZERO, 0.25, 1.),
            vec2(0., 266.)
        );
    }

    #[test]
    fn pan_captures_release_and_never_arms_in_operate() {
        use egui::{Event, Key, Modifiers, PointerButton, RawInput, pos2};
        let ctx = egui::Context::default();
        let mut navigation = Navigation::default();
        let mut zoom = None;
        let mut frame = |allowed, events| {
            let input = RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(550., 400.))),
                events,
                ..Default::default()
            };
            let mut result = None;
            ctx.run_ui(input, |ui| {
                egui::CentralPanel::default().show(ui, |ui| {
                    let mut scale = zoom.unwrap_or(1.);
                    let (scroll, pan) = navigation.prepare(
                        ui,
                        "test",
                        allowed,
                        &mut scale,
                        &mut zoom,
                        vec2(720., 400.),
                    );
                    let output = scroll.show(ui, |ui| {
                        ui.allocate_space(vec2(720., 400.) * scale);
                    });
                    result = Some((pan, scale, output.state.clamped_offset()));
                });
            })
            .drop_without_applying_deltas();
            result.unwrap()
        };
        let start = pos2(220., 180.);
        let end = pos2(150., 165.);
        let button = |pressed: bool| Event::PointerButton {
            pos: if pressed { start } else { end },
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        let space = Event::Key {
            key: Key::Space,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers: Modifiers::NONE,
        };
        frame(true, vec![Event::PointerMoved(start)]);
        let (pan, scale, before) = frame(true, vec![Event::Zoom(2.)]);
        assert!(!pan);
        assert!(scale > 1.);
        assert!(frame(true, vec![space, button(true)]).0);
        let (pan, _, after) = frame(true, vec![Event::PointerMoved(end)]);
        assert!(pan && after.x > before.x && after.y > before.y);
        assert!(frame(true, vec![button(false)]).0);
        assert!(!frame(true, vec![]).0);
        assert!(!frame(false, vec![button(true)]).0);
    }
}
