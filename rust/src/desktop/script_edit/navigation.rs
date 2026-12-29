//! Draft-local editor commands. External definitions are always read-only
//! previews of same-device modules and their matching kept edits.
use super::{
    completion::{Choice, Context},
    facts::Kind,
    *,
};
use egui::{Key, Modifiers};
use std::ops::Range;
type Span = Range<usize>;

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum Tool {
    #[default]
    Closed,
    Find,
    Replace,
    Line,
    Symbols,
    Modules,
    Api,
    Peek,
    Problems,
}
#[derive(Clone, Copy)]
enum Command {
    Show(Tool),
    Definition,
    Back,
    Forward,
    Comment,
}

const COMMANDS: &[(&str, Modifiers, Key, Command)] = &[
    (
        "Definition   F12",
        Modifiers::NONE,
        Key::F12,
        Command::Definition,
    ),
    (
        "Back   Alt+←",
        Modifiers::ALT,
        Key::ArrowLeft,
        Command::Back,
    ),
    (
        "Forward   Alt+→",
        Modifiers::ALT,
        Key::ArrowRight,
        Command::Forward,
    ),
    (
        "Symbols   Ctrl+Shift+O",
        Modifiers::COMMAND.plus(Modifiers::SHIFT),
        Key::O,
        Command::Show(Tool::Symbols),
    ),
    (
        "Modules   Ctrl+P",
        Modifiers::COMMAND,
        Key::P,
        Command::Show(Tool::Modules),
    ),
    (
        "Go to line   Ctrl+G",
        Modifiers::COMMAND,
        Key::G,
        Command::Show(Tool::Line),
    ),
    (
        "Find   Ctrl+F",
        Modifiers::COMMAND,
        Key::F,
        Command::Show(Tool::Find),
    ),
    (
        "Replace   Ctrl+H",
        Modifiers::COMMAND,
        Key::H,
        Command::Show(Tool::Replace),
    ),
    (
        "Toggle line comments   Ctrl+/",
        Modifiers::COMMAND,
        Key::Slash,
        Command::Comment,
    ),
    (
        "Problems and fixes   Ctrl+.",
        Modifiers::COMMAND,
        Key::Period,
        Command::Show(Tool::Problems),
    ),
    (
        "Unified API   F1",
        Modifiers::NONE,
        Key::F1,
        Command::Show(Tool::Api),
    ),
];

#[derive(Default, Clone)]
pub(super) struct Navigation {
    tool: Tool,
    command: Option<Command>,
    focus: bool,
    query: String,
    replace: String,
    peek: String,
    back: Vec<Span>,
    forward: Vec<Span>,
}

pub(super) enum Change {
    Select(Span),
    Edit(Choice),
}

fn word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$')
}
fn identifier(s: &str, cursor: usize) -> Span {
    s[..cursor].trim_end_matches(word).len()..s.len() - s[cursor..].trim_start_matches(word).len()
}

pub(super) fn comment(source: &str, selection: &Span) -> Choice {
    let start = source[..selection.start].rfind('\n').map_or(0, |i| i + 1);
    let mut end = selection.end;
    if end > selection.start && source[..end].ends_with('\n') {
        end -= 1;
    }
    end += source[end..].find('\n').unwrap_or(source.len() - end);
    let lines = &source[start..end];
    let uncomment = lines
        .split('\n')
        .all(|line| line.trim_start().starts_with("//") || line.trim().is_empty());
    let updated = lines
        .split('\n')
        .map(|s| {
            let rest = s.trim_start();
            let indent = &s[..s.len() - rest.len()];
            if let Some(after) = rest.strip_prefix("//").filter(|_| uncomment) {
                format!("{indent}{}", after.strip_prefix(' ').unwrap_or(after))
            } else if rest.is_empty() {
                s.into()
            } else {
                format!("{indent}// {rest}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    Choice::new(start..end, &updated, "").select_all()
}

pub(super) fn find(source: &str, query: &str, current: &Span, reverse: bool) -> Option<Span> {
    if query.is_empty() {
        return None;
    }
    let start = if reverse {
        source[..current.start]
            .rfind(query)
            .or_else(|| source.rfind(query))
    } else {
        source[current.end..]
            .find(query)
            .map(|pos| pos + current.end)
            .or_else(|| source.find(query))
    }?;
    Some(start..start + query.len())
}
pub(super) fn line(source: &str, number: usize) -> Option<Span> {
    let pos = if number == 1 {
        0
    } else {
        source.match_indices('\n').nth(number.checked_sub(2)?)?.0 + 1
    };
    Some(pos..pos)
}

fn module_preview(scope: &Scope<'_>, module: &facts::Target, member: &str) -> String {
    let preview = |js: &str| syntax::preview(js, member);
    let applied = module.source.as_deref().and_then(preview);
    let mut text = format!(
        "{}\nApplied source\n{}",
        module.path,
        applied
            .as_deref()
            .unwrap_or("Exported function unavailable.")
    );
    if let Some((doc, drafts)) = scope.kept
        && let Some(source) = drafts.module_source(doc, &module.path)
    {
        text.push_str("\n\nUnapplied draft · read only\n");
        text.push_str(
            preview(&source)
                .as_deref()
                .unwrap_or("Exported function unavailable."),
        );
    }
    text
}

impl Navigation {
    pub fn problems(&mut self) {
        self.tool = Tool::Problems;
    }

    pub fn changed(&mut self) {
        self.back.clear();
        self.forward.clear();
        if self.tool == Tool::Peek {
            self.tool = Tool::Closed;
        }
    }
    pub fn input(&mut self, input: &mut egui::InputState) -> bool {
        for (_, modifiers, key, command) in COMMANDS {
            if input.consume_key(*modifiers, *key) {
                self.command = Some(*command);
                return true;
            }
        }
        if self.tool != Tool::Closed && input.consume_key(Modifiers::NONE, Key::Escape) {
            self.tool = Tool::Closed;
        }
        false
    }
    pub fn toolbar(&mut self, ui: &mut egui::Ui, problems: usize) {
        if ui
            .selectable_label(
                self.tool == Tool::Problems,
                format!("Problems ({problems})"),
            )
            .clicked()
        {
            self.command = Some(Command::Show(Tool::Problems));
        }
        if ui.button("API help").clicked() {
            self.command = Some(Command::Show(Tool::Api));
        }
        ui.menu_button("Tools", |ui| {
            for (label, _, _, command) in COMMANDS {
                if ui.button(*label).clicked() {
                    self.command = Some(*command);
                    ui.close();
                }
            }
        });
    }

    fn definition(&mut self, ctx: &Context<'_>, source: &str, cursor: usize) -> Option<Span> {
        let id = identifier(source, cursor);
        let name = &source[id.clone()];
        self.tool = Tool::Peek;
        if let Some(r) = ctx
            .analysis
            .references
            .iter()
            .find(|r| r.range.contains(&cursor))
        {
            self.peek = ctx
                .facts
                .find(r.kind, &r.name)
                .filter(|t| !t.ambiguous)
                .map_or_else(
                    || "No unique target in this capture.".into(),
                    |t| format!("{} · {}\n{}", r.name, t.detail, t.path),
                );
        } else if let Some(receiver) = ctx.analysis.receivers.get(&id.start)
            && let Some(module) = ctx.module(receiver, id.start)
        {
            self.peek = module_preview(ctx.scope, module, name);
        } else if let Some((_, entry)) = ctx
            .analysis
            .review
            .help
            .iter()
            .find(|(r, _)| r.start <= cursor && cursor <= r.end)
        {
            self.peek = format!("{}{}\n{}", entry.path, entry.signature, entry.description);
        } else if !source[..id.start].ends_with('.')
            && let Some(span) = ctx
                .analysis
                .bindings
                .get(name, cursor)
                .and_then(|b| b.declaration.as_ref())
        {
            self.tool = Tool::Closed;
            return Some(span.clone());
        } else {
            self.peek = "No unique definition in this draft or its imported modules.".into();
        }
        None
    }

    pub fn panel(
        &mut self,
        ui: &mut egui::Ui,
        ctx: &Context<'_>,
        source: &str,
        selection: &Span,
    ) -> Option<Change> {
        let mut jump = None;
        let mut edit = None;
        let review = &ctx.analysis.review;
        match self.command.take() {
            Some(Command::Comment) => return Some(Change::Edit(comment(source, selection))),
            Some(Command::Definition) => jump = self.definition(ctx, source, selection.end),
            Some(Command::Back) => {
                if let Some(span) = self.back.pop() {
                    self.forward.push(selection.clone());
                    return Some(Change::Select(span));
                }
            }
            Some(Command::Forward) => {
                if let Some(span) = self.forward.pop() {
                    self.back.push(selection.clone());
                    return Some(Change::Select(span));
                }
            }
            Some(Command::Show(tool)) => {
                self.tool = if self.tool == tool {
                    Tool::Closed
                } else {
                    tool
                };
                self.focus = true;
                self.query.clear();
                if matches!(tool, Tool::Find | Tool::Replace) && selection.len() < 256 {
                    self.query = source[selection.clone()].into();
                }
            }
            None => {}
        }
        let mut enter = false;
        if self.tool != Tool::Closed {
            ui.horizontal_wrapped(|ui| {
                if ui.small_button("Close tool").clicked() {
                    self.tool = Tool::Closed
                }
                let hint = match self.tool {
                    Tool::Find | Tool::Replace => "Find text",
                    Tool::Line => "Line number",
                    Tool::Api => "Search Unified API",
                    Tool::Symbols => "Find symbol",
                    Tool::Modules => "Find module",
                    _ => return,
                };
                let input = ui.add(
                    egui::TextEdit::singleline(&mut self.query)
                        .desired_width(185.)
                        .hint_text(hint),
                );
                if self.focus {
                    input.request_focus();
                    self.focus = false;
                }
                enter = input.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
                if input.lost_focus() && ui.input(|i| i.key_pressed(Key::Escape)) {
                    self.tool = Tool::Closed
                }
            });
        }
        match self.tool {
            Tool::Find | Tool::Replace => {
                ui.horizontal_wrapped(|ui| {
                    let previous = ui.button("Previous").clicked();
                    if previous || ui.button("Next").clicked() || enter {
                        jump = find(source, &self.query, selection, previous);
                    }
                    if !self.query.is_empty() {
                        ui.small(format!("{} matches", source.matches(&self.query).count()));
                    }
                    if self.tool == Tool::Replace {
                        ui.add(
                            egui::TextEdit::singleline(&mut self.replace)
                                .desired_width(150.)
                                .hint_text("Replace with"),
                        );
                        if ui
                            .add_enabled(
                                !self.query.is_empty() && source[selection.clone()] == self.query,
                                egui::Button::new("Replace"),
                            )
                            .clicked()
                        {
                            edit = Some(Choice::new(selection.clone(), &self.replace, ""));
                        }
                    }
                });
            }
            Tool::Line => {
                let pos = self.query.parse().ok().and_then(|n| line(source, n));
                if ui
                    .add_enabled(pos.is_some(), egui::Button::new("Go"))
                    .clicked()
                    || enter
                {
                    jump = pos;
                }
            }
            Tool::Closed => {}
            tool => {
                let query = self.query.to_lowercase();
                egui::ScrollArea::vertical().id_salt(("editor tool",tool as u8)).max_height(155.).show(ui,|ui|{
                    match tool {
                        Tool::Peek=>{ui.monospace(&self.peek);}
                        Tool::Api=>for entry in api::ENTRIES{
                            if !entry.path.to_lowercase().contains(&query){continue}
                            ui.monospace(format!("{}{}",entry.path,entry.signature));
                            ui.small(entry.description);
                        }
                        Tool::Problems=>{
                            let findings = profiles::Settings::session(ui).visible(review);
                            if findings.is_empty() && ctx.analysis.issues.is_empty(){ui.small("No findings match these settings. Check changes validates the full operation.");}
                            for (span,message) in &ctx.analysis.issues{
                                if ui.link(format!("{} · {message}",assist::location(source,span.start))).clicked(){jump=Some(span.clone());}
                            }
                            for finding in findings{
                                let location=assist::location(source,finding.range.start);
                                if ui.link(format!("{} · {location} · {}",finding.rule,finding.message)).clicked(){jump=Some(finding.range.clone());}
                                ui.push_id((finding.rule, finding.range.start), |ui| profiles::explain(ui, finding.rule));
                                if let Some(fix)=&finding.replacement
                                    && ui.small_button(if finding.range.is_empty(){format!("Insert {fix}")}else{format!("Replace with {fix}")}).clicked(){
                                    edit=Some(Choice::new(finding.range.clone(),fix,""));
                                }
                            }
                        }
                        Tool::Symbols=>for (name,ranges) in ctx.analysis.symbols.iter().filter(|(name,_)|name.to_lowercase().contains(&query)).take(100){
                            for span in ranges.iter().take(10){
                                if ui.link(format!("{name} · {}",assist::location(source,span.start))).clicked(){jump=Some(span.clone());}
                            }
                        }
                        Tool::Modules=>for (name,module) in ctx.facts.entries(Kind::Module).filter(|(name,m)|!m.ambiguous && name.to_lowercase().contains(&query)).take(100){
                            ui.label(format!("{name} · {}",module.path));
                            for (member,signature) in module.members.iter().take(50){
                                if ui.link(format!("{member}{signature}")).clicked(){
                                    self.peek=module_preview(ctx.scope, module, member);
                                    self.tool=Tool::Peek;
                                }
                            }
                        },
                        _=>{}
                    }
                });
            }
        }
        if let Some(edit) = edit {
            return Some(Change::Edit(edit));
        }
        jump.map(|range| {
            if self.back.len() >= 64 {
                self.back.remove(0);
            }
            self.back.push(selection.clone());
            self.forward.clear();
            Change::Select(range)
        })
    }
}
