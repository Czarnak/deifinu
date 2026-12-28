//! The worker can supply a trace message and one of five severity levels.
//! Time, source module, placement and handler identity come from the host.
use super::*;
use chrono::{Local, NaiveTime};
use protocol::{Severity, Trace};
use std::sync::Arc;

const LIMIT: usize = 2_000;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Origin {
    binding: usize,
    instance: usize,
    label: String,
}

impl Origin {
    pub fn from_call(desk: &Desk, slot: &Mounted, instance: usize, timer: bool) -> Arc<Self> {
        let binding = &desk.scripts.catalog.bindings[slot.index];
        let screen = text(&desk.doc.screens[binding.screen]["name"]);
        let mut label = if timer {
            "Timer · ".to_owned()
        } else {
            String::new()
        };
        if let Some((_, popup)) = &desk.scripts.popup {
            label.push_str(&popup.path());
            label.push('/');
        }
        for step in &slot.window {
            label.push_str(&format!("{:.80}/", step.item_id));
        }
        label.push_str(&format!("{screen:.96} / {:.96}", binding.name));
        if let Some(fp) = &binding.faceplate {
            label.push_str(&format!(" / {:.96}", fp.name));
        }
        label.push_str(&format!(" · {:.128}", binding.function));
        Arc::new(Self {
            binding: slot.index,
            instance,
            label,
        })
    }
}

#[derive(Debug)]
pub(super) struct Entry {
    pub severity: Severity,
    pub message: String,
    pub count: usize,
    pub time: NaiveTime,
    pub origin: Option<Arc<Origin>>,
}

impl Entry {
    fn new(severity: Severity, message: String, origin: Option<Arc<Origin>>) -> Self {
        Self {
            severity,
            message: message.chars().take(4096).collect(),
            time: Local::now().time(),
            count: 1,
            origin,
        }
    }

    fn append(self, log: &mut VecDeque<Self>) {
        if log.len() >= LIMIT {
            log.pop_front();
        }
        log.push_back(self);
    }
}

pub(super) fn trace(log: &mut VecDeque<Entry>, origin: Arc<Origin>, trace: Trace) {
    Entry::new(trace.severity, trace.message, Some(origin)).append(log);
}

pub(super) fn problem(
    log: &mut VecDeque<Entry>,
    origin: Option<Arc<Origin>>,
    severity: Severity,
    message: String,
) {
    let mut next = Entry::new(severity, message, origin);
    if let Some(i) = log.iter().rposition(|old| {
        old.severity == next.severity && old.origin == next.origin && old.message == next.message
    }) {
        let prior = log.remove(i).unwrap();
        next.count = prior.count.saturating_add(1);
    }
    next.append(log);
}

#[derive(Default)]
pub(super) struct Filter {
    pub severity: Option<Severity>,
    pub query: String,
}

impl Filter {
    fn matches(&self, entry: &Entry, needle: &str, catalog: &Catalog) -> bool {
        self.severity.is_none_or(|s| s == entry.severity)
            && (needle.is_empty()
                || entry.message.to_lowercase().contains(needle)
                || entry.origin.as_ref().is_some_and(|o| {
                    o.label.to_lowercase().contains(needle)
                        || catalog.bindings[o.binding]
                            .module
                            .to_lowercase()
                            .contains(needle)
                }))
    }

    pub fn controls(&mut self, ui: &mut egui::Ui, heading: &str) {
        use Severity::*;
        egui::ComboBox::from_id_salt(("log severity", heading))
            .selected_text(
                self.severity
                    .map_or_else(|| "All levels".to_owned(), |s| format!("{s:?}")),
            )
            .show_ui(ui, |ui| {
                ui.selectable_value(&mut self.severity, None, "All levels");
                for value in [Info, Verbose, Warning, Error, Fatal] {
                    ui.selectable_value(&mut self.severity, Some(value), format!("{value:?}"));
                }
            });
        ui.add(
            egui::TextEdit::singleline(&mut self.query)
                .hint_text("Filter message or source")
                .char_limit(128)
                .desired_width(200.),
        );
    }

    pub fn rows(
        &self,
        ui: &mut egui::Ui,
        log: &VecDeque<Entry>,
        catalog: &Catalog,
    ) -> Option<String> {
        let needle = self.query.trim().to_lowercase();
        let visible = log
            .iter()
            .filter(|row| self.matches(row, &needle, catalog))
            .collect::<Vec<_>>();
        let mut source = None;
        if visible.is_empty() {
            ui.small(if log.is_empty() {
                "No entries."
            } else {
                "No matching entries."
            });
            return None;
        }
        let height = ui.spacing().interact_size.y;
        egui::ScrollArea::vertical()
            .stick_to_bottom(true)
            .show_rows(ui, height, visible.len(), |ui, range| {
                for entry in &visible[range] {
                    ui.horizontal(|ui| {
                        ui.monospace(entry.time.format("%H:%M:%S%.3f").to_string());
                        let color = match entry.severity {
                            Severity::Error | Severity::Fatal => ui.visuals().error_fg_color,
                            Severity::Warning => ui.visuals().warn_fg_color,
                            Severity::Verbose => ui.visuals().weak_text_color(),
                            Severity::Info => ui.visuals().text_color(),
                        };
                        ui.add_sized(
                            [62., height],
                            egui::Label::new(
                                Text::new(format!("{:?}", entry.severity)).color(color),
                            ),
                        );
                        if let Some(o) = &entry.origin {
                            let binding = &catalog.bindings[o.binding];
                            let button = egui::Button::new(
                                Text::new(format!("{:.128}", binding.function))
                                    .color(ui.visuals().hyperlink_color),
                            )
                            .frame(false)
                            .truncate();
                            if ui
                                .add_sized([160., height], button)
                                .on_hover_text(format!(
                                    "{}\n{:.512}\nReview source",
                                    o.label, binding.module
                                ))
                                .clicked()
                            {
                                source = Some(binding.module.clone());
                            }
                        }
                        if entry.count > 1 {
                            ui.strong(format!("×{}", entry.count));
                        }
                        let line = entry.message.replace(['\n', '\r'], " ");
                        ui.add(egui::Label::new(Text::new(line).monospace()).truncate())
                            .on_hover_text(&entry.message);
                    });
                }
            });
        source
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{demo, drain, run};
    use super::*;

    #[test]
    fn trace_keeps_order_and_problems_group_at_their_exact_source() {
        let mut desk = demo();
        run(&mut desk);
        for id in ["not-simulated", "trace", "not-simulated"] {
            desk.fire(id, "Down", vec![]);
            drain(&mut desk);
        }
        let scripts = &desk.scripts;
        assert_eq!(scripts.trace.len(), 3);
        assert_eq!(scripts.trace[0].severity, Severity::Warning);
        assert_eq!(scripts.trace[1].severity, Severity::Warning);
        assert_eq!(scripts.trace[0].message, scripts.trace[2].message);
        assert_eq!(scripts.problems.len(), 1);
        let row = &scripts.problems[0];
        assert_eq!(row.count, 2);
        let source = row.origin.as_ref().unwrap();
        assert!(source.label.contains("NotSimulated_OnDown"));
        assert_eq!(
            scripts.catalog.bindings[source.binding].item,
            "not-simulated"
        );
        let mut filter = Filter {
            severity: Some(Severity::Warning),
            ..Filter::default()
        };
        for term in ["readfile", "notsimulated_ondown", "virtualeventmodule"] {
            assert!(filter.matches(row, term, &scripts.catalog));
        }
        assert!(!filter.matches(row, "unrelated", &scripts.catalog));
        filter.severity = Some(Severity::Error);
        assert!(!filter.matches(&scripts.trace[0], "", &scripts.catalog));

        let mut problems = VecDeque::new();
        for instance in [1, 2, 1] {
            let origin = Arc::new(Origin {
                instance,
                binding: 0,
                label: "same item".to_owned(),
            });
            problem(
                &mut problems,
                Some(origin),
                Severity::Warning,
                "same warning".to_owned(),
            );
        }
        assert_eq!(problems.len(), 2);
        assert_eq!(problems[0].count, 1);
        assert_eq!(problems[1].count, 2);
    }

    #[test]
    fn logs_retain_only_recent_messages_and_reject_invalid_worker_metadata() {
        for invalid in [
            json!({"message":"ok","severity":7}),
            json!({"message":"ok","severity":"Info","source":"fake"}),
            json!({"message":"ok","severity":"Fake"}),
        ] {
            assert!(serde_json::from_value::<Report>(json!({"trace":[invalid]})).is_err());
        }
        let too_long = Trace {
            message: "x".repeat(2049),
            severity: Severity::Info,
        };
        assert!(
            !Report {
                trace: vec![too_long],
                ..Report::default()
            }
            .bounded_messages()
        );
        let mut rows = VecDeque::new();
        for i in 0..=LIMIT {
            Entry::new(Severity::Info, i.to_string(), None).append(&mut rows);
        }
        assert_eq!(rows.len(), LIMIT);
        assert_eq!(rows[0].message, "1");
        assert_eq!(rows.back().unwrap().message, LIMIT.to_string());
    }
}
