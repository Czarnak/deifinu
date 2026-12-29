//! Bounded advisory checks over the same tolerant syntax tree as the editor.
//! This is deliberately separate from mandatory validation of the full batch.
use super::{
    facts::{Facts, Kind},
    syntax::Analysis,
    *,
};
use std::ops::Range;
use tree_sitter::Node;
mod advice;
mod variables;

pub(super) struct Finding {
    pub rule: &'static str,
    pub message: String,
    pub range: Range<usize>,
    pub replacement: Option<String>,
}
#[derive(Default)]
pub(super) struct Review {
    pub findings: Vec<Finding>,
    pub advisories: Vec<Finding>,
    pub help: Vec<(Range<usize>, &'static api::Entry)>,
    pub limited: bool,
}

impl Review {
    fn add(
        &mut self,
        rule: &'static str,
        range: Range<usize>,
        message: impl Into<String>,
        replacement: Option<String>,
    ) {
        if self.findings.len() >= 100 {
            self.limited = true;
            return;
        }
        self.findings.push(Finding {
            rule,
            message: message.into(),
            range,
            replacement,
        });
    }
}

// One edit or an adjacent transposition. Never change an array subscript or
// choose between multiple similar spellings.
fn near(a: &str, b: &str) -> bool {
    if a.len() > 128 || b.len() > 128 || !a.is_ascii() || !b.is_ascii() {
        return false;
    }
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    let (a, b) = if a.len() <= b.len() {
        (a.as_bytes(), b.as_bytes())
    } else {
        (b.as_bytes(), a.as_bytes())
    };
    let i = a.iter().zip(b).take_while(|(a, b)| a == b).count();
    match b.len() - a.len() {
        0 => {
            a[i + 1..] == b[i + 1..]
                || i + 1 < a.len()
                    && a[i] == b[i + 1]
                    && a[i + 1] == b[i]
                    && a[i + 2..] == b[i + 2..]
        }
        1 => a[i..] == b[i + 1..],
        _ => false,
    }
}
fn spelling<'a>(name: &str, names: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    if name.contains(['[', ']']) || name.len() < 2 {
        return None;
    }
    let mut candidates = names.filter(|candidate| near(name, candidate));
    let first = candidates.next()?;
    candidates.next().is_none().then_some(first)
}

type Span = Range<usize>;
struct Checker<'a> {
    analysis: &'a Analysis,
    facts: &'a Facts,
    scope: &'a Scope<'a>,
    wrapped: &'a str,
    visible: Span,
    out: Review,
}

fn first(node: Node<'_>) -> Option<Node<'_>> {
    node.named_children(&mut node.walk())
        .find(|n| n.kind() != "comment")
}
// A complete exit is proven for direct returns, throws and if/else pairs.
// Leave complex loop, switch and exception flow to the final validator.
fn falls_through(node: Node<'_>, depth: usize) -> Option<bool> {
    if depth > 64 {
        return None;
    }
    let recurse = |n| falls_through(n, depth + 1);
    match node.kind() {
        "return_statement" | "throw_statement" => Some(false),
        "statement_block" => {
            for child in node.named_children(&mut node.walk()) {
                if !recurse(child)? {
                    return Some(false);
                }
            }
            Some(true)
        }
        "if_statement" => Some(
            recurse(node.child_by_field_name("consequence")?)?
                || match node.child_by_field_name("alternative") {
                    Some(alt) => recurse(first(alt)?)?,
                    None => true,
                },
        ),
        "try_statement" | "switch_statement" | "for_statement" | "do_statement"
        | "while_statement" => None,
        _ => Some(true),
    }
}

impl Checker<'_> {
    fn advise(&mut self, rule: &'static str, range: Span, message: impl Into<String>) {
        if self.out.advisories.len() >= 100 {
            self.out.limited = true;
            return;
        }
        if !range.is_empty() {
            self.out.advisories.push(Finding {
                rule,
                range,
                message: message.into(),
                replacement: None,
            });
        }
    }

    fn span(&self, n: Node<'_>) -> Span {
        let pos = |x: usize| x.clamp(self.visible.start, self.visible.end) - self.visible.start;
        pos(n.start_byte())..pos(n.end_byte())
    }

    fn references(&mut self) {
        let mut budget = 25_000usize;
        for r in &self.analysis.references {
            if self.out.limited {
                return;
            }
            if let Some(target) = self.facts.find(r.kind, &r.name) {
                if target.pending && !target.ambiguous {
                    self.advise("project.draft",r.range.clone(),"An imported module or one of its dependencies has an unapplied draft. This check uses the applied source.");
                }
                if target.ambiguous {
                    self.out.add(
                        "project.uncertain",
                        r.range.clone(),
                        "Several resources have this name on the current device.",
                        None,
                    );
                }
                continue;
            }
            if self.facts.clipped
                || r.kind == Kind::Item && self.scope.screen.is_none()
                || r.name.starts_with('@')
                || r.name.contains('[')
            {
                self.out.add(
                    "project.uncertain",
                    r.range.clone(),
                    "This context cannot establish the exact target.",
                    None,
                );
                continue;
            }
            let candidate = spelling(
                &r.name,
                self.facts
                    .entries(r.kind)
                    .take_while(|_| {
                        budget = budget.saturating_sub(1);
                        budget > 0
                    })
                    .filter(|(_, t)| !t.ambiguous)
                    .map(|(name, _)| name.as_str()),
            );
            let fix = candidate
                .filter(|_| budget > 0)
                .map(|s| serde_json::to_string(s).unwrap());
            self.out.add(
                if r.kind == Kind::Module {
                    "project.import"
                } else {
                    "project.reference"
                },
                r.range.clone(),
                format!("No matching {:?} in this capture.", r.kind),
                fix,
            );
        }
    }

    fn inferred(&self, value: Node<'_>) -> Option<lexical::Type> {
        self.analysis
            .bindings
            .infer(value, self.wrapped, Some(self.facts), 0)
    }

    fn actual(&self, value: Node<'_>) -> Option<&'static str> {
        self.inferred(value)?.primitive()
    }

    fn expected(&self) -> Option<&'static str> {
        match self.scope.expected {
            Some(
                "Visible" | "Enabled" | "Font.Italic" | "Font.Bold" | "Font.Underline"
                | "Font.Strikeout",
            ) => Some("boolean"),
            Some("BackColor" | "ForeColor" | "Left" | "Top" | "Width" | "Height" | "Font.Size") => {
                Some("number")
            }
            Some("Text" | "AlternateText") => Some("string"),
            _ => None,
        }
    }

    // Only offer the insertion when the final expression is itself a
    // compatible value. Never move a comment, directive or preceding line.
    fn return_fix(&self, body: Node<'_>) -> Option<usize> {
        let statement = body
            .named_children(&mut body.walk())
            .filter(|n| n.kind() != "comment")
            .last()?;
        if statement.kind() != "expression_statement" {
            return None;
        }
        let value = first(statement)?;
        if matches!(
            value.kind(),
            "string" | "assignment_expression" | "sequence_expression"
        ) || self.actual(value)? != self.expected()?
        {
            return None;
        }
        if value.kind() == "call_expression" {
            let callee = self.inferred(value.child_by_field_name("function")?)?;
            if !matches!(
                callee.name.as_str(),
                "Tag.Read" | "Number" | "String" | "Boolean"
            ) {
                return None;
            }
        }
        Some(self.span(value).start)
    }

    fn member(&mut self, node: Node<'_>) {
        let Some(object) = node.child_by_field_name("object") else {
            return;
        };
        let Some(member) = node.child_by_field_name("property") else {
            return;
        };
        let raw = &self.wrapped[object.byte_range()];
        let name = module_name(member, self.wrapped);
        let at = self.span(object).start;
        let module = match self.analysis.bindings.get(raw, at) {
            Some(binding) if binding.namespace => self.analysis.aliases.get(raw),
            Some(_) => None,
            None => self.facts.aliases.get(raw),
        };
        if let Some(module) = module {
            if self.scope.params.is_some()
                && self
                    .facts
                    .find(Kind::Module, module)
                    .is_some_and(|t| t.pending && !t.ambiguous)
            {
                self.advise("project.draft",self.span(object),"This module or a dependency has an unapplied draft. This check uses the applied source.");
            }
            if let Some(target) = self
                .facts
                .find(Kind::Module, module)
                .filter(|m| !m.ambiguous && !m.members.is_empty())
                && !target.members.contains_key(&name)
            {
                self.out.add(
                    "project.export",
                    self.span(member),
                    format!("No exported function {name} found in {module}."),
                    spelling(&name, target.members.keys().map(String::as_str)).map(str::to_owned),
                );
            }
            return;
        }
        let Some(ty) = self.inferred(object) else {
            return;
        };
        let receiver = ty.name.as_str();
        let full = format!("{receiver}.{name}");
        if receiver == "string"
            && name.starts_with("get")
            && api::js_members("date")
                .iter()
                .any(|(getter, _)| *getter == name)
        {
            self.out.add(
                "js.member",
                self.span(member),
                "This expression is text. Date getters require a Date object.",
                None,
            );
            return;
        }
        let Some(entry) = api::lookup(&full) else {
            if !api::members(&full).any(|_| true)
                && let Some(suggested) = spelling(&name, api::members(receiver).map(|(n, _)| n))
            {
                self.out.add(
                    "api.member",
                    self.span(member),
                    format!("Check this member of {receiver}."),
                    Some(suggested.into()),
                );
            }
            return;
        };
        let span = self.span(member);
        self.out.help.push((span.clone(), entry));
        let Some(parent) = node.parent() else { return };
        if entry.read_only
            && matches!(
                parent.kind(),
                "assignment_expression" | "augmented_assignment_expression" | "update_expression"
            )
            && parent.start_byte() == node.start_byte()
        {
            self.out.add(
                "api.readonly",
                span.clone(),
                format!("{} is read-only.", entry.path),
                None,
            );
        }
        if entry.args.is_some()
            && (parent.kind() == "expression_statement"
                || parent.kind() == "return_statement" && self.scope.property()
                || parent.kind() == "ternary_expression"
                    && parent.child_by_field_name("condition") == Some(node)
                || parent.kind() == "parenthesized_expression"
                    && parent
                        .parent()
                        .is_some_and(|p| matches!(p.kind(), "if_statement" | "while_statement")))
        {
            self.out.add(
                "quality.method",
                span.clone(),
                "This expression refers to a method without calling it.",
                (entry.path == "Tag.Read").then(|| "Read()".into()),
            );
        }
        if parent.kind() == "call_expression"
            && parent.child_by_field_name("function") == Some(node)
        {
            if entry.path.starts_with("HMIRuntime.FileSystem.") {
                self.out.add(
                    "simulation.gap",
                    span,
                    "File operations are unavailable in the offline simulator.",
                    None,
                );
            }
            self.arguments(parent, entry);
            if entry.path == "Tag.Write"
                && let Some(value) = parent.child_by_field_name("arguments").and_then(first)
            {
                let tag = ty.target;
                if let Some(target) = tag
                    .as_deref()
                    .and_then(|name| self.facts.find(Kind::Tag, name))
                    .filter(|t| !t.ambiguous)
                {
                    self.write(value, &target.detail);
                }
            }
        }
    }

    fn arguments(&mut self, node: Node<'_>, entry: &api::Entry) {
        let Some(args) = node.child_by_field_name("arguments") else {
            return;
        };
        let mut count = 0;
        for n in args.named_children(&mut args.walk()) {
            if n.kind() == "spread_element" {
                return;
            }
            if n.kind() != "comment" {
                count += 1;
            }
        }
        if !entry
            .args
            .is_some_and(|(min, max)| (min..=max).contains(&count))
        {
            self.out.add(
                "api.call",
                self.span(args),
                format!(
                    "Check the argument count for {}{}.",
                    entry.path, entry.signature
                ),
                None,
            );
        }
    }

    fn write(&mut self, value: Node<'_>, ty: &str) {
        let data = ty.trim_start_matches("Hmi");
        let text = &self.wrapped[value.byte_range()];
        let bounds = match data {
            "SInt" => (-128, 127),
            "USInt" | "Byte" => (0, 255),
            "Int" => (-32768, 32767),
            "UInt" | "Word" => (0, 65535),
            "DInt" => (i32::MIN as i128, i32::MAX as i128),
            "UDInt" | "DWord" => (0, u32::MAX as i128),
            "LInt" => (i64::MIN as i128, i64::MAX as i128),
            "ULInt" | "LWord" => (0, u64::MAX as i128),
            _ => (0, 0),
        };
        let Some(expected) = lexical::primitive(data) else {
            return;
        };
        if let Some(actual) = self.actual(value)
            && actual != expected
        {
            self.out.add(
                "api.call",
                self.span(value),
                format!("A {data} tag expects a {expected} value."),
                None,
            );
        } else if bounds.0 != bounds.1
            && let Ok(v) = text.parse::<i128>()
        {
            if !(bounds.0..=bounds.1).contains(&v) {
                self.out.add(
                    "project.range",
                    self.span(value),
                    format!("{data} accepts {} to {}.", bounds.0, bounds.1),
                    None,
                );
            } else if v.unsigned_abs() > 9_007_199_254_740_991 {
                self.out.add(
                    "project.precision",
                    self.span(value),
                    "This integer exceeds JavaScript's safe integer range.",
                    None,
                );
            }
        }
    }

    fn result(&mut self, node: Node<'_>) {
        let Some(value) = first(node) else {
            self.out.add(
                "property.return",
                self.span(node),
                "Return an immediate value for this property.",
                None,
            );
            return;
        };
        let mut pending = vec![value];
        while let Some(expr) = pending.pop() {
            if self.out.limited {
                break;
            }
            let expr = lexical::ungroup(expr);
            if expr.kind() == "ternary_expression" {
                if let Some(arms) = lexical::branches(expr) {
                    pending.extend(arms);
                }
            } else {
                self.result_value(expr);
            }
        }
    }

    fn result_value(&mut self, value: Node<'_>) {
        let raw = &self.wrapped[value.byte_range()];
        if value.kind() == "await_expression"
            || (raw.starts_with("Promise.") || raw.starts_with("new Promise("))
                && self.unbound(value, "Promise")
        {
            self.out.add(
                "property.async",
                self.span(value),
                "A property needs a synchronous result.",
                None,
            );
        }
        let Some(expected) = self.expected() else {
            return;
        };
        if let Some(actual) = self.actual(value)
            && actual != expected
        {
            self.out.add(
                "property.type",
                self.span(value),
                format!("This property expects a {expected} result."),
                None,
            );
        }
    }

    fn visit(&mut self, node: Node<'_>, depth: usize, nested: bool) {
        if depth > 80 {
            self.out.limited = true;
            return;
        }
        let span = self.span(node);
        if span.is_empty() || self.out.limited {
            return;
        }
        let inner = nested
            || node.start_byte() >= self.visible.start
                && matches!(
                    node.kind(),
                    "function_declaration"
                        | "function_expression"
                        | "arrow_function"
                        | "method_definition"
                        | "generator_function_declaration"
                        | "generator_function"
                );
        match node.kind() {
            "member_expression" if node.end_byte() - node.start_byte() <= 1024 => self.member(node),
            "call_expression"
                if node
                    .child_by_field_name("function")
                    .is_some_and(|n| self.wrapped[n.byte_range()] == *"Tags")
                    && self
                        .inferred(node.child_by_field_name("function").unwrap())
                        .is_some_and(|ty| ty.name == "Tags") =>
            {
                let entry = api::lookup("Tags").unwrap();
                self.arguments(node, entry);
                self.out.help.push((span.start..span.start + 4, entry));
            }
            "return_statement" if self.scope.property() && !nested => self.result(node),
            "empty_statement"
                if node.parent().is_some_and(|p| {
                    matches!(
                        p.kind(),
                        "if_statement" | "while_statement" | "for_statement"
                    )
                }) =>
            {
                self.out.add(
                    "quality.empty",
                    span,
                    "This semicolon makes the control statement empty.",
                    None,
                );
            }
            "assignment_expression"
                if node.parent().is_some_and(|p| {
                    p.kind() == "parenthesized_expression"
                        && p.parent()
                            .is_some_and(|n| matches!(n.kind(), "if_statement" | "while_statement"))
                }) =>
            {
                self.out.add(
                    "quality.assignment",
                    span,
                    "This condition assigns a value. Check whether a comparison was intended.",
                    None,
                );
            }
            _ => {}
        }
        for child in node.named_children(&mut node.walk()) {
            self.visit(child, depth + 1, inner);
        }
    }
}

pub(super) fn review(
    analysis: &Analysis,
    scope: &Scope<'_>,
    facts: &Facts,
    wrapped: &str,
    visible: Span,
    root: Node<'_>,
) -> Review {
    let mut check = Checker {
        analysis,
        scope,
        facts,
        wrapped,
        visible,
        out: Review::default(),
    };
    check.references();
    if !root.has_error() {
        check.visit(root, 0, false);
        check.variables(root);
        check.advice(root, 0);
        check.feedback(root);
        if scope.property()
            && let Some(body) = root
                .named_child(0)
                .and_then(|n| n.child_by_field_name("body"))
            && falls_through(body, 0) == Some(true)
        {
            let fix = check.return_fix(body);
            let end = fix.unwrap_or(check.visible.len());
            check.out.add(
                "property.return",
                end..end,
                "A path through this property body ends without a result.",
                fix.map(|_| "return ".into()),
            );
        }
    }
    check.out.findings.sort_by_key(|f| f.range.start);
    check.out
}
