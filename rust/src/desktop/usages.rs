//! Cross-references describe a snapshot of the current in-memory document.
//! The modal freezes edits and is discarded on any document replacement.
mod index;
mod script;
#[cfg(test)]
mod tests;
use super::*;
use index::{Index, Kind, Role, Row, Source, Symbol};

#[derive(Default)]
pub(super) struct Browser(Option<View>);
impl Browser {
    pub fn open(&self) -> bool {
        self.0.is_some()
    }
}

#[derive(Default, Clone, PartialEq, Eq)]
struct Filter {
    text: String,
    kind: Option<Kind>,
    role: Option<Role>,
    related: Option<Symbol>,
}

impl Filter {
    fn match_rows(&self, index: &Index) -> Vec<usize> {
        let words = self.text.to_lowercase();
        index
            .rows
            .iter()
            .enumerate()
            .filter(|(_, r)| {
                self.kind.is_none_or(|k| k == r.symbol.kind)
                    && self.role.is_none_or(|role| role == r.role)
                    && self.related.as_ref().is_none_or(|s| *s == r.symbol)
                    && words.split_whitespace().all(|w| r.search.contains(w))
            })
            .map(|(i, _)| i)
            .collect()
    }
}

struct View {
    index: Index,
    filter: Filter,
    matches: Vec<usize>,
    selected: Option<usize>,
    source: Option<(String, String)>,
    focus: bool,
    revision: u64,
}

impl View {
    fn new(doc: &Document) -> Self {
        let index = Index::read(doc);
        let filter = Filter::default();
        let matches = filter.match_rows(&index);
        let selected = matches.first().copied();
        Self {
            index,
            filter,
            matches,
            selected,
            source: None,
            focus: true,
            revision: 0,
        }
    }

    fn filter(&mut self, ui: &mut egui::Ui) {
        let before = self.filter.clone();
        ui.horizontal_wrapped(|ui| {
            let input = ui.add(
                egui::TextEdit::singleline(&mut self.filter.text)
                    .desired_width(300.)
                    .hint_text("Name, screen, object or source file"),
            );
            if self.focus {
                input.request_focus();
                self.focus = false
            }
            egui::ComboBox::from_id_salt("kind")
                .selected_text(
                    self.filter
                        .kind
                        .map_or("All kinds".into(), |k| format!("{k:?}")),
                )
                .show_ui(ui, |ui| {
                    ui.selectable_value(&mut self.filter.kind, None, "All kinds");
                    for kind in [
                        Kind::Tag,
                        Kind::Screen,
                        Kind::Script,
                        Kind::Faceplate,
                        Kind::Item,
                    ] {
                        ui.selectable_value(&mut self.filter.kind, Some(kind), format!("{kind:?}"));
                    }
                });
            egui::ComboBox::from_id_salt("role")
                .selected_text(
                    self.filter
                        .role
                        .map_or("All entries".into(), |r| format!("{r:?}")),
                )
                .show_ui(ui, |ui| {
                    ui.selectable_value(&mut self.filter.role, None, "All entries");
                    for role in [Role::Use, Role::Definition, Role::Dynamic, Role::Uncertain] {
                        ui.selectable_value(&mut self.filter.role, Some(role), format!("{role:?}"));
                    }
                });
            if ui.button("Clear").clicked() {
                self.filter = Filter::default();
                self.focus = true;
            }
        });
        if let Some(symbol) = &self.filter.related {
            ui.label(format!("Uses of {:?} · {}", symbol.kind, symbol.name));
        }
        if self.filter != before {
            self.refresh();
        }
    }

    fn refresh(&mut self) {
        self.matches = self.filter.match_rows(&self.index);
        self.selected = self.matches.first().copied();
        self.revision += 1;
    }

    fn results(&mut self, ui: &mut egui::Ui) {
        ui.small(format!(
            "{} of {} entries · Dynamic and uncertain targets have no inferred link.",
            self.matches.len(),
            self.index.rows.len()
        ));
        if self.index.limited {
            ui.colored_label(
                ui.visuals().warn_fg_color,
                "The index reached its size limits. Some entries were skipped.",
            );
        }
        let height = (ui.ctx().content_rect().height() * 0.32).clamp(115., 320.);
        egui::ScrollArea::vertical()
            .id_salt(("use results", self.revision))
            .max_height(height)
            .min_scrolled_height(height)
            .auto_shrink([false, false])
            .show_rows(ui, 27., self.matches.len(), |ui, range| {
                for &i in &self.matches[range] {
                    let row = &self.index.rows[i];
                    let location = if row.source.object.is_empty() {
                        row.source.path.as_ref()
                    } else {
                        &row.source.object
                    };
                    let summary = format!(
                        "{:?} · {:?} · {}     {}     {}",
                        row.role, row.symbol.kind, row.symbol.name, location, row.detail
                    );
                    if ui
                        .add_sized(
                            [ui.available_width(), 27.],
                            egui::Button::selectable(self.selected == Some(i), summary).truncate(),
                        )
                        .clicked()
                    {
                        self.selected = Some(i);
                    }
                }
            });
    }

    fn detail(&mut self, ui: &mut egui::Ui, doc: &Document) -> Option<Source> {
        let Some(i) = self.selected else {
            ui.label("No entries match this search.");
            return None;
        };
        let row = &self.index.rows[i];
        let mut related = None;
        let mut locate = None;
        egui::ScrollArea::vertical()
            .id_salt(("entry", i))
            .max_height(172.)
            .show(ui, |ui| {
                ui.strong(format!(
                    "{:?} · {} · {}",
                    row.symbol.kind, row.symbol.name, row.detail
                ));
                if !row.source.object.is_empty() {
                    ui.label(&row.source.object);
                }
                let mut path = row.source.path.to_string();
                if let Some(line) = row.source.line {
                    path.push_str(&format!(" · line {line}"));
                }
                ui.monospace(path);
                if !row.source.excerpt.is_empty() {
                    ui.monospace(&row.source.excerpt);
                }
                ui.horizontal_wrapped(|ui| {
                    if row.source.screen.is_some()
                        && ui
                            .button(if row.source.id.is_empty() {
                                "Open screen"
                            } else {
                                "Locate object"
                            })
                            .clicked()
                    {
                        locate = Some(row.source.clone());
                    }
                    if ui.button("View source").clicked() {
                        self.source = Some(source_view(doc, row));
                    }
                    if row.role == Role::Definition {
                        if self.index.definition(row).is_some() {
                            if ui.button("Find uses").clicked() {
                                related = Some(row.symbol.clone());
                            }
                        } else {
                            ui.small("Ambiguous declaration");
                        }
                    } else if let Some(declaration) = self.index.definition(row) {
                        let target = &self.index.rows[declaration];
                        if ui.button("Definition").clicked() {
                            self.source = Some(source_view(doc, target));
                        }
                        if target.source.screen.is_some() && ui.button("Go to target").clicked() {
                            locate = Some(target.source.clone());
                        }
                    } else if row.role == Role::Use {
                        ui.small("No unique definition in this capture.");
                    }
                });
            });
        if let Some(symbol) = related {
            self.filter = Filter {
                related: Some(symbol),
                role: Some(Role::Use),
                ..Default::default()
            };
            self.refresh();
        }
        locate
    }
}

// Read only retained document entries. Do not follow a string from a binding,
// import, URL or JavaScript call even when that string resembles a local path.
fn source_view(doc: &Document, row: &Row) -> (String, String) {
    let src = &row.source;
    let bytes = doc.files.get(src.path.as_ref());
    let Some(text) = bytes.and_then(|b| std::str::from_utf8(b).ok()) else {
        return (
            src.path.to_string(),
            format!("No retained source text.\n{}\n{}", row.detail, src.excerpt),
        );
    };
    let exact = src.path.ends_with(".js").then_some(src.line).flatten();
    let mut line = exact.unwrap_or_else(|| {
        text.lines()
            .position(|l| l.contains(&row.symbol.name))
            .map_or(1, |i| i + 1)
    });
    line = line.max(1);
    let context = text
        .lines()
        .enumerate()
        .skip(line.saturating_sub(12))
        .take(25)
        .map(|(i, s)| {
            format!(
                "{} {:4}  {}",
                if i + 1 == line { "›" } else { " " },
                i + 1,
                s.chars().take(500).collect::<String>()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let caption = if exact.is_some() {
        "Script source"
    } else {
        "Source preview · first text match"
    };
    (format!("{caption} · {}", src.path), context)
}

impl Desk {
    pub(super) fn tag_uses(&mut self, name: String, device: Option<String>) {
        self.stop_scripts();
        let mut view = View::new(&self.doc);
        view.filter.related = Some(Symbol {
            name,
            kind: Kind::Tag,
            scope: device.unwrap_or_default(),
        });
        view.filter.role = Some(Role::Use);
        view.refresh();
        self.usages.0 = Some(view);
    }
    pub(super) fn usage_menu(&mut self, ui: &mut egui::Ui) {
        if ui.button("Project references…").clicked() {
            self.stop_scripts();
            self.usages.0 = Some(View::new(&self.doc));
            ui.close();
        }
    }
    fn locate_use(&mut self, source: &Source) {
        let Some(index) = source.screen.filter(|i| *i < self.doc.screens.len()) else {
            return;
        };
        self.stop_scripts();
        self.switch_screen(index);
        if !source.id.is_empty() {
            self.select_address(Address {
                route: vec![],
                id: source.id.clone(),
            });
        }
    }
    pub(super) fn usage_dialog(&mut self, ctx: &egui::Context) {
        let Some(view) = &mut self.usages.0 else {
            return;
        };
        let mut locate = None;
        let mut close = false;
        let draft = self
            .project
            .as_ref()
            .is_some_and(|p| !p.pending().is_empty());
        let response = egui::Modal::new(egui::Id::unique("project references")).show(ctx, |ui| {
            ui.set_width((ctx.content_rect().width() - 70.).clamp(320., 850.));
            ui.horizontal(|ui| {
                ui.heading("Project references");
                if draft {
                    ui.strong("Includes unsaved edits");
                }
                if ui.button("Close").clicked() {
                    close = true;
                }
            });
            if let Some((title, source)) = &view.source {
                ui.label(title);
                egui::ScrollArea::both()
                    .id_salt(title)
                    .max_height((ctx.content_rect().height() - 190.).max(125.))
                    .show(ui, |ui| {
                        ui.monospace(source);
                    });
                if ui.button("Back to results").clicked() {
                    view.source = None;
                }
            } else {
                view.filter(ui);
                view.results(ui);
                ui.separator();
                locate = view.detail(ui, &self.doc);
            }
        });
        if close || response.should_close() || locate.is_some() {
            self.usages.0 = None;
        }
        if let Some(source) = locate {
            self.locate_use(&source);
        }
    }
}
