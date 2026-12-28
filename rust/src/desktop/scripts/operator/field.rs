//! Focused I/O edits keep a private text buffer. Recheck both the binding
//! and the original value at commit time, including after worker replies.
use super::*;
use deifinu::render::io::{format_io_output, parse_io_input, supports_io_format};

#[derive(PartialEq)]
struct Source {
    target: writable::Target,
    private: bool,
    value: Value,
    format: String,
    language: String,
}

pub(in crate::scripts) struct Input {
    id: egui::Id,
    address: Address,
    source: Source,
    initial: String,
    buffer: String,
    error: Option<String>,
    focus: bool,
}

impl Source {
    fn resolve(desk: &Desk, address: &Address) -> Option<Self> {
        let hit = desk.scene.find(address).filter(|h| {
            h.operable && matches!(h.kind.as_str(), "HmiIOField" | "HmiSymbolicIOField")
        })?;
        let (target, private, value) = if let Some(target) = desk.writable(address) {
            let value = desk.tags.get(&target.name)?.clone();
            (target, false, value)
        } else {
            (
                desk.writable_local(address)?,
                true,
                hit.properties["ProcessValue"].clone(),
            )
        };
        let format = text(deifinu::render::typed(&hit.properties, "OutputFormat")).to_owned();
        Some(Self {
            target,
            private,
            value,
            format,
            language: desk.language.clone(),
        })
    }

    fn write(&self, desk: &mut Desk, address: &Address, input: Value) -> Result<()> {
        let target = &self.target;
        let v = target
            .coerce(&input)
            .with_context(|| format!("Enter a valid {} value for {}.", target.kind, target.name))?;
        if self.value == v || target.coerce(&self.value).as_ref() == Some(&v) {
            return Ok(());
        }
        if self.private {
            desk.set_private_input(address, &target.name, v.clone())?;
        } else {
            desk.set_tag_from(target.name.clone(), v.clone(), "I/O field");
        }
        desk.fire_at(address, "InputFinished", vec![v]);
        Ok(())
    }
}

impl Input {
    fn commit(&self, desk: &mut Desk) -> Result<()> {
        if self.buffer == self.initial {
            return Ok(());
        }
        desk.refresh_scene()?;
        ensure!(
            !desk.editing()
                && !desk.wireframe
                && Source::resolve(desk, &self.address).as_ref() == Some(&self.source),
            "The field or its value changed. Cancel and reopen it before editing."
        );
        let s = &self.source;
        let parsed = parse_io_input(&self.buffer, &s.format, &s.language, &s.target.kind)?;
        s.write(desk, &self.address, Value::String(parsed))
    }
}

impl Desk {
    // Preserve the existing inspector control while applying the same
    // declaration checks to screen and nested field input.
    pub(crate) fn input_at(&mut self, address: &Address, name: String, value: Value) {
        let result = (|| {
            self.refresh_scene()?;
            let s = Source::resolve(self, address)
                .filter(|s| !s.private && s.target.name == name)
                .context("This input is unavailable or read only.")?;
            s.write(self, address, value)
        })();
        if let Err(e) = result {
            self.scripts.problem(e.to_string());
        }
    }

    pub(in crate::scripts) fn open_field(&mut self, address: &Address) {
        if self.editing() || self.wireframe || self.scripts.operator.field.is_some() {
            return;
        }
        let Some(source) = Source::resolve(self, address) else {
            return;
        };
        if !supports_io_format(&source.format) {
            self.status = "Unsupported input format · Use the tag inspector".into();
            return;
        }
        let initial = format_io_output(
            &source.value,
            &source.format,
            &source.language,
            &source.target.kind,
        );
        self.scripts.operator.field = Some(Input {
            id: egui::Id::unique(uuid::Uuid::new_v4()),
            address: address.clone(),
            source,
            buffer: initial.clone(),
            initial,
            error: None,
            focus: true,
        });
    }

    pub(in crate::scripts) fn field_dialog(&mut self, ctx: &egui::Context) {
        let Some(mut input) = self.scripts.operator.field.take() else {
            return;
        };
        let mut accept = false;
        let mut cancel = false;
        let response = egui::Modal::new(input.id).show(ctx, |ui| {
            ui.set_width(340.);
            let s = &input.source;
            ui.heading("Simulated input");
            ui.strong(&s.target.name);
            ui.label(format!(
                "{}  ·  {}  {}",
                s.target.kind, s.language, s.format
            ));
            let field = ui.add(
                egui::TextEdit::singleline(&mut input.buffer)
                    .desired_width(f32::INFINITY)
                    .char_limit(65536),
            );
            if std::mem::take(&mut input.focus) {
                field.request_focus();
            }
            if field.changed() {
                input.error = None;
            }
            accept = field.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
            if let Some(message) = &input.error {
                ui.colored_label(ui.visuals().error_fg_color, message);
            }
            ui.horizontal(|ui| {
                accept |= primary(ui, "Apply input");
                cancel = ui.button("Cancel").clicked();
            });
        });
        if cancel || response.should_close() {
            return;
        }
        if accept {
            match input.commit(self) {
                Ok(()) => return,
                Err(e) => {
                    input.error = Some(e.to_string());
                    input.focus = true;
                }
            }
        }
        self.scripts.operator.field = Some(input);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scripts::tests::{demo, drain, run};
    #[test]
    fn typed_draft_rejects_stale_input_and_dispatches_only_after_success() {
        let mut desk = demo();
        run(&mut desk);
        let id = Address {
            route: vec![],
            id: "setpoint".to_owned(),
        };
        desk.open_field(&id);
        let mut input = desk.scripts.operator.field.take().unwrap();
        input.commit(&mut desk).unwrap();
        assert!(desk.writes.is_empty());
        input.buffer = "bad".into();
        assert!(input.commit(&mut desk).is_err());
        input.buffer = "23".into();
        desk.set_tag("Setpoint".into(), json!(17));
        assert!(input.commit(&mut desk).is_err());
        assert_eq!(desk.tags["Setpoint"], 17);
        drain(&mut desk);
        desk.open_field(&id);
        let mut input = desk.scripts.operator.field.take().unwrap();
        input.buffer = "23".into();
        input.commit(&mut desk).unwrap();
        drain(&mut desk);
        assert_eq!(desk.inputs["Setpoint"], 23);
        assert_eq!(desk.tags["LastSetpoint"], 23);
        assert_eq!(
            desk.scene
                .find(&Address {
                    route: vec![],
                    id: "readout".into()
                })
                .unwrap()
                .properties["Text"],
            "23 accepted"
        );
        assert!(input.commit(&mut desk).is_err());
    }
}
