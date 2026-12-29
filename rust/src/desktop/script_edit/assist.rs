use super::{
    completion::{Choice, Context},
    facts::Facts,
    syntax::{Analysis, Style},
    *,
};
use egui::text::{CCursor, CCursorRange, LayoutJob, TextFormat};
use std::ops::Range;
use std::sync::Arc;

#[derive(Default, Clone)]
struct State {
    context: Option<egui::Id>,
    navigation: navigation::Navigation,
    facts: Arc<Facts>,
    draft: Option<String>,
    analysis: Arc<Analysis>,
    open: bool,
    selected: usize,
    jump: Option<usize>,
}

impl State {
    fn layout(
        &mut self,
        ui: &egui::Ui,
        scope: &Scope<'_>,
        source: &str,
        width: f32,
    ) -> Arc<egui::Galley> {
        if self.draft.as_deref() != Some(source) {
            self.navigation.changed();
            self.analysis = Arc::new(Analysis::check(source, scope, &self.facts));
            self.draft = Some(source.to_owned());
            self.selected = 0;
        }
        let mut job = LayoutJob::default();
        job.wrap.max_width = width;
        let mut append = |text: &str, color| {
            if !text.is_empty() {
                job.append(
                    text,
                    0.,
                    TextFormat {
                        font_id: egui::TextStyle::Monospace.resolve(ui.style()),
                        color,
                        ..Default::default()
                    },
                );
            }
        };
        let mut start = 0;
        for (span, style) in &self.analysis.spans {
            append(&source[start..span.start], ui.visuals().text_color());
            append(
                &source[span.clone()],
                match style {
                    Style::Comment => muted(ui),
                    Style::Keyword if ui.visuals().dark_mode => Color::from_rgb(220, 159, 255),
                    Style::Number if ui.visuals().dark_mode => Color::from_rgb(255, 195, 120),
                    Style::Member if ui.visuals().dark_mode => Color::from_rgb(136, 194, 255),
                    Style::Api if ui.visuals().dark_mode => Color::from_rgb(255, 148, 183),
                    Style::String => accent(ui),
                    Style::Keyword => Color::from_rgb(125, 52, 157),
                    Style::Number => Color::from_rgb(154, 68, 17),
                    Style::Member => Color::from_rgb(31, 83, 159),
                    Style::Api => Color::from_rgb(149, 46, 87),
                },
            );
            start = span.end;
        }
        append(&source[start..], ui.visuals().text_color());
        ui.fonts_mut(|f| f.layout_job(job))
    }
}

fn byte_at(source: &str, index: usize) -> usize {
    source
        .char_indices()
        .nth(index)
        .map_or(source.len(), |(i, _)| i)
}

pub(super) fn location(source: &str, offset: usize) -> String {
    let prefix = &source[..offset];
    let row = 1 + prefix.matches('\n').count();
    let col = 1 + prefix.rsplit('\n').next().unwrap_or("").chars().count();
    format!("Ln {row}, Col {col}")
}

fn references(ui: &mut egui::Ui, ctx: &Context<'_>, source: &str) -> Option<Range<usize>> {
    let analysis = ctx.analysis;
    let mut jump = None;
    if analysis.limited || ctx.facts.clipped || analysis.review.limited {
        ui.small(
            "Analysis limits reached or references unavailable. Use Check changes for validation.",
        );
    }
    for (range, message) in analysis.issues.iter().take(3) {
        if ui
            .link(
                Text::new(format!("{} · {message}", location(source, range.start)))
                    .color(ui.visuals().error_fg_color),
            )
            .clicked()
        {
            jump = Some(range.clone());
        }
    }
    let refs = &analysis.references;
    if !refs.is_empty() {
        let missing = refs
            .iter()
            .filter(|r| ctx.facts.find(r.kind, &r.name).is_none_or(|t| t.ambiguous))
            .count();
        let mut title = format!("References ({})", refs.len());
        if missing > 0 {
            title.push_str(&format!(" · {missing} unresolved"))
        }
        ui.collapsing(title,|ui|{
            ui.small("Select a literal to reveal it in the draft. Only this device and screen are indexed.");
            egui::ScrollArea::vertical().id_salt("refs").max_height(130.).show(ui,|ui|{
                for r in refs.iter().take(100){
                    let detail=match ctx.facts.find(r.kind,&r.name){
                        Some(t) if t.ambiguous=>"Ambiguous name".into(),
                        Some(t)=>format!("{} · {}",t.detail,t.path),
                        None=>"Not found in this context".into(),
                    };
                    let label=format!("{} · {:?} · {} · {detail}",location(source,r.range.start),r.kind,r.name);
                    if ui.link(label).clicked(){jump=Some(r.range.clone());}
                }
                if refs.len()>100 {ui.small("Showing the first 100 references.");}
            });
        });
    }
    jump
}

pub(super) fn modules(ui: &egui::Ui) -> Vec<String> {
    let id = ui.make_persistent_id("javascript editor");
    ui.data_mut(|d| {
        d.get_temp_mut_or_default::<State>(id)
            .facts
            .entries(facts::Kind::Module)
            .filter(|(_, m)| !m.ambiguous)
            .take(1000)
            .map(|(name, _)| name.clone())
            .collect()
    })
}

pub(super) fn code(
    ui: &mut egui::Ui,
    doc: &Document,
    source: &mut Value,
    label: &str,
    scope: Scope<'_>,
) {
    let Value::String(source) = source else {
        return;
    };
    ui.colored_label(muted(ui), label);
    // Each modal has a fresh ID. Keep analysis and symbol caches per draft,
    // including edits to the directory or imports in the same modal.
    let id = ui.make_persistent_id("javascript editor");
    let mut state = ui
        .data_mut(|d| d.remove_temp::<State>(id))
        .unwrap_or_default();
    let context = id.with((
        scope.path,
        scope.item,
        scope.params,
        scope.expected,
        scope.imports.to_string(),
        &scope.drafts,
        scope.kept.map(|(_, drafts)| drafts.generation()),
    ));
    if state.context != Some(context) {
        state = State {
            context: Some(context),
            facts: Arc::new(Facts::read(doc, &scope)),
            ..State::default()
        };
    }

    let mut accept = false;
    if ui.memory(|m| m.has_focus(id)) {
        ui.input_mut(|input| {
            use egui::{Key, Modifiers};
            if input.consume_key(Modifiers::COMMAND, Key::Space)
                || input.consume_key(Modifiers::CTRL, Key::Space)
            {
                state.open = true;
                state.selected = 0;
            }
            if state.navigation.input(input) {
                state.open = false;
            }
            if state.open {
                if input.consume_key(Modifiers::NONE, Key::Escape) {
                    state.open = false
                }
                if input.consume_key(Modifiers::NONE, Key::ArrowDown) {
                    state.selected = state.selected.saturating_add(1);
                }
                if input.consume_key(Modifiers::NONE, Key::ArrowUp) {
                    state.selected = state.selected.saturating_sub(1);
                }
                accept = input.consume_key(Modifiers::NONE, Key::Enter)
                    || input.consume_key(Modifiers::NONE, Key::Tab);
            }
        });
    }
    let mut out = egui::ScrollArea::vertical()
        .id_salt("javascript")
        .max_height(240.)
        .show(ui, |ui| {
            let mut layouter = |ui: &egui::Ui, buf: &dyn egui::TextBuffer, width: f32| {
                state.layout(ui, &scope, buf.as_str(), width)
            };
            let out = egui::TextEdit::multiline(source)
                .id(id)
                .desired_width(f32::INFINITY)
                .desired_rows(9)
                .code_editor()
                .layouter(&mut layouter)
                .show(ui);
            if let Some(pos) = state.jump.take() {
                let rect = out
                    .galley
                    .pos_from_cursor(CCursor::new(pos))
                    .translate(out.galley_pos.to_vec2());
                ui.scroll_to_rect(rect, Some(egui::Align::Center));
            }
            out
        })
        .inner;
    if state.draft.as_deref() != Some(source) {
        // An IME change may arrive after layout. Never apply stale offsets.
        ui.ctx().request_repaint();
        return;
    }
    let cursor = out
        .state
        .cursor
        .char_range()
        .map(|r| r.as_sorted_char_range());
    let selection = cursor.map_or(source.len()..source.len(), |r| {
        byte_at(source, r.start.0)..byte_at(source, r.end.0)
    });
    let ctx = Context {
        facts: &state.facts,
        analysis: &state.analysis,
        scope: &scope,
    };
    let mut prefs = profiles::Settings::session(ui);
    let mut insert: Option<Choice> = None;
    ui.horizontal_wrapped(|ui| {
        if ui
            .button("Complete")
            .on_hover_text("Ctrl+Space · arrows to choose · Enter to insert · Esc to close")
            .clicked()
        {
            state.open = !state.open;
            state.selected = 0;
            out.response.request_focus();
        }
        ui.menu_button("Snippets", |ui| {
            for snippet in ctx.snippets(selection.clone()) {
                if ui.button(&snippet.label).clicked() {
                    insert = Some(snippet);
                    ui.close();
                }
            }
        });
        prefs.menu(ui);
        state.navigation.toolbar(
            ui,
            ctx.analysis.issues.len() + prefs.visible(&ctx.analysis.review).len(),
        );
        ui.small(location(source, selection.end));
        if let Some(sig) = ctx.signature(source, selection.end) {
            ui.monospace(sig);
            if let Some(index) = ctx.argument(selection.end) {
                ui.small(format!("Argument {index}"));
            }
        }
    });
    if out.response.changed()
        && selection.is_empty()
        && source[..selection.end].ends_with('.')
        && !ctx.choices(source, selection.clone()).is_empty()
    {
        state.open = true;
        state.selected = 0;
    }
    if state.open {
        let options = ctx.choices(source, selection.clone());
        state.selected = state.selected.min(options.len().saturating_sub(1));
        if options.is_empty() {
            if out.response.changed() {
                state.open = false;
            } else {
                ui.small("No matching completions here.");
            }
        } else {
            let first = state.selected.saturating_sub(3);
            egui::ScrollArea::vertical()
                .id_salt("choices")
                .max_height(122.)
                .show(ui, |ui| {
                    for (i, option) in options.into_iter().enumerate().skip(first) {
                        let active = i == state.selected;
                        let row = ui.selectable_label(
                            active,
                            format!("{}  {}", option.label, option.detail),
                        );
                        if active && accept || row.clicked() {
                            insert = Some(option);
                        }
                    }
                });
        }
        if accept || !out.response.has_focus() && !ui.input(|i| i.pointer.any_down()) {
            state.open = false;
        }
    }
    if let Some((_, entry)) = ctx
        .analysis
        .review
        .help
        .iter()
        .find(|(span, _)| span.start <= selection.end && selection.end <= span.end)
    {
        ui.small(format!(
            "{}{} · {}",
            entry.path, entry.signature, entry.description
        ));
    }
    if let Some(finding) = prefs.visible(&ctx.analysis.review).first() {
        let line = location(source, finding.range.start);
        if ui.link(format!("{line} · {}", finding.message)).clicked() {
            state.navigation.problems();
        }
    }
    let mut jump = references(ui, &ctx, source);
    match state.navigation.panel(ui, &ctx, source, &selection) {
        Some(navigation::Change::Select(span)) => jump = Some(span),
        Some(navigation::Change::Edit(choice)) => insert = Some(choice),
        None => {}
    }
    let select = insert.map(|choice| choice.apply(source)).or(jump);
    if let Some(select) = select {
        let index = |i| CCursor::new(source[..i].chars().count());
        let positions = CCursorRange::two(index(select.start), index(select.end));
        state.jump = Some(positions.primary.index.0);
        state.open = false;
        out.state.cursor.set_char_range(Some(positions));
        out.state.store(ui.ctx(), id);
        out.response.request_focus();
        ui.ctx().request_repaint();
    }
    ui.small("Ctrl+Space for suggestions. Check changes validates the draft without running it.");
    ui.data_mut(|d| d.insert_temp(id, state));
}
