//! Lexical bindings for the visible draft. Collect declarations and writes
//! before propagating facts, so a hoist or a later assignment cannot turn
//! an ordinary JS value into a Unified target. No evaluator is involved.
use super::{
    facts::{Facts, Kind},
    *,
};
use std::ops::Range;
use tree_sitter::Node;

type Span = Range<usize>;
#[derive(Clone, Debug)]
pub(super) struct Type {
    pub name: String,
    pub target: Option<String>,
}
impl Type {
    fn named(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            target: None,
        }
    }
    pub fn primitive(&self) -> Option<&'static str> {
        match self.name.as_str() {
            "string" => Some("string"),
            "number" => Some("number"),
            "boolean" => Some("boolean"),
            _ => None,
        }
    }
}

pub(super) fn primitive(tag: &str) -> Option<&'static str> {
    match tag.trim_start_matches("Hmi") {
        "Bool" => Some("boolean"),
        "String" | "WString" => Some("string"),
        "SInt" | "Int" | "DInt" | "LInt" | "USInt" | "UInt" | "UDInt" | "ULInt" | "Byte"
        | "Word" | "DWord" | "LWord" | "Real" | "LReal" => Some("number"),
        _ => None,
    }
}

pub(super) fn ungroup(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_expression" {
        let Some(value) = node
            .named_children(&mut node.walk())
            .find(|n| n.kind() != "comment")
        else {
            break;
        };
        node = value;
    }
    node
}

// Ignore a branch only when the condition is a literal boolean. Never
// evaluate project code or guess a tag's current value from its initial value.
pub(super) fn branches(node: Node<'_>) -> Option<impl Iterator<Item = Node<'_>>> {
    let test = ungroup(node.child_by_field_name("condition")?).kind();
    let yes = node.child_by_field_name("consequence")?;
    let no = node.child_by_field_name("alternative")?;
    Some(
        [
            (test != "false").then_some(yes),
            (test != "true").then_some(no),
        ]
        .into_iter()
        .flatten(),
    )
}

fn js_member(path: &str) -> Option<&'static str> {
    let (receiver, member) = path.split_once('.')?;
    api::js_members(receiver)
        .iter()
        .find(|(name, _)| *name == member)
        .map(|(_, signature)| *signature)
}

#[derive(Default)]
pub(super) struct Binding {
    pub declaration: Option<Span>,
    pub namespace: bool,
    pub signature: Option<String>,
    ty: Option<Type>,
    pub changed: bool,
    ready: usize,
}

#[derive(Default)]
struct Frame {
    parent: Option<usize>,
    range: Span,
    function: bool,
    names: BTreeMap<String, Binding>,
}

#[derive(Default)]
pub(super) struct Index {
    frames: Vec<Frame>,
    offset: usize,
    len: usize,
}

struct Builder<'a, 'tree> {
    index: Index,
    src: &'a str,
    initializers: Vec<(usize, String, Node<'tree>)>,
    writes: Vec<(usize, String)>,
    remaining: usize,
}

fn function(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "generator_function"
            | "arrow_function"
            | "method_definition"
    )
}

impl<'tree> Builder<'_, 'tree> {
    fn declare(&mut self, frame: usize, n: Node<'tree>, namespace: bool) -> Option<String> {
        let span = self.index.span(n);
        if span.is_empty()
            || n.kind() != "identifier" && n.kind() != "shorthand_property_identifier_pattern"
        {
            return None;
        }
        let id = module_name(n, self.src);
        if id.len() > 1024 {
            return None;
        }
        self.index.frames[frame]
            .names
            .entry(id.clone())
            .and_modify(|previous| {
                *previous = Binding {
                    changed: true,
                    ..Default::default()
                }
            })
            .or_insert(Binding {
                declaration: Some(span),
                namespace,
                ..Default::default()
            });
        Some(id)
    }

    fn pattern(
        &mut self,
        frame: usize,
        node: Node<'tree>,
        declaration: bool,
        depth: usize,
    ) -> Option<()> {
        if depth > 80 {
            return None;
        }
        match node.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => {
                if declaration {
                    self.declare(frame, node, false);
                } else {
                    self.writes.push((frame, module_name(node, self.src)));
                }
            }
            "object_pattern" | "array_pattern" | "rest_pattern" | "formal_parameters" => {
                for child in node.named_children(&mut node.walk()) {
                    self.pattern(frame, child, declaration, depth + 1)?;
                }
            }
            "assignment_pattern" | "object_assignment_pattern" | "pair_pattern" => {
                let field = if node.kind() == "pair_pattern" {
                    "value"
                } else {
                    "left"
                };
                if let Some(name) = node.child_by_field_name(field) {
                    self.pattern(frame, name, declaration, depth + 1)?;
                }
            }
            _ => {}
        }
        Some(())
    }

    fn signature(&mut self, frame: usize, id: &str, function: Node<'tree>) {
        let Some(params) = function
            .child_by_field_name("parameters")
            .or_else(|| function.child_by_field_name("parameter"))
        else {
            return;
        };
        if params.byte_range().len() > 1024 {
            return;
        }
        let text = &self.src[params.byte_range()];
        let binding = self.index.frames[frame].names.get_mut(id).unwrap();
        binding.signature = Some(if params.kind() == "identifier" {
            format!("({text})")
        } else {
            text.into()
        });
    }

    fn walk(&mut self, node: Node<'tree>, mut frame: usize, depth: usize) -> Option<()> {
        if depth > 80 || self.remaining == 0 {
            return None;
        }
        self.remaining -= 1;
        let kind = node.kind();
        let alias = matches!(
            kind,
            "function_declaration" | "generator_function_declaration" | "class_declaration"
        );
        if alias
            && let Some(n) = node.child_by_field_name("name")
            && let Some(id) = self.declare(frame, n, false)
        {
            self.signature(frame, &id, node);
        }
        let fun = function(kind);
        if fun
            || matches!(
                kind,
                "statement_block"
                    | "switch_body"
                    | "catch_clause"
                    | "for_statement"
                    | "for_in_statement"
                    | "class"
            )
        {
            let range = self.index.span(node);
            self.index.frames.push(Frame {
                parent: Some(frame),
                range,
                function: fun,
                ..Default::default()
            });
            frame = self.index.frames.len() - 1;
        }
        if fun || kind == "catch_clause" {
            if let Some(params) = node
                .child_by_field_name("parameters")
                .or_else(|| node.child_by_field_name("parameter"))
            {
                self.pattern(frame, params, true, 0)?;
            }
            if !alias && let Some(n) = node.child_by_field_name("name") {
                self.declare(frame, n, false);
            }
        }
        match kind {
            "variable_declarator" => {
                let mut owner = frame;
                if node
                    .parent()
                    .is_some_and(|p| p.kind() == "variable_declaration")
                {
                    while !self.index.frames[owner].function {
                        owner = self.index.frames[owner].parent?;
                    }
                }
                if let Some(name) = node.child_by_field_name("name") {
                    if name.kind() == "identifier" {
                        if let Some(id) = self.declare(owner, name, false)
                            && let Some(value) = node.child_by_field_name("value")
                        {
                            if function(value.kind()) {
                                self.signature(owner, &id, value);
                            }
                            self.initializers.push((owner, id, value));
                        }
                    } else {
                        self.pattern(owner, name, true, 0)?;
                    }
                }
            }
            "assignment_expression"
            | "augmented_assignment_expression"
            | "update_expression"
            | "for_in_statement" => {
                if let Some(name) = node
                    .child_by_field_name("left")
                    .or_else(|| node.child_by_field_name("argument"))
                {
                    let declaration =
                        kind == "for_in_statement" && node.child_by_field_name("kind").is_some();
                    self.pattern(frame, name, declaration, 0)?;
                }
            }
            "import_specifier" => {
                if let Some(name) = node
                    .child_by_field_name("alias")
                    .or_else(|| node.child_by_field_name("name"))
                {
                    self.declare(frame, name, false);
                }
            }
            "identifier" => match node.parent().map(|n| n.kind()) {
                Some("namespace_import") => {
                    self.declare(frame, node, true);
                }
                Some("import_clause") => {
                    self.declare(frame, node, false);
                }
                _ => {}
            },
            _ => {}
        }
        for child in node.named_children(&mut node.walk()) {
            self.walk(child, frame, depth + 1)?;
        }
        Some(())
    }
}

impl Index {
    pub fn read(
        root: Node<'_>,
        src: &str,
        visible: Span,
        params: Option<&str>,
        facts: Option<&Facts>,
    ) -> Option<Self> {
        let mut global = Frame {
            function: true,
            range: 0..visible.len(),
            ..Default::default()
        };
        for id in params.into_iter().flat_map(|p| p.split(',')).map(str::trim) {
            global.names.insert(
                id.to_owned(),
                Binding {
                    ty: (id == "item").then(|| Type::named("Item")),
                    ..Default::default()
                },
            );
        }
        let mut builder = Builder {
            index: Self {
                offset: visible.start,
                len: visible.len(),
                frames: vec![global],
            },
            src,
            initializers: vec![],
            writes: vec![],
            remaining: 40_000,
        };
        builder.walk(root, 0, 0)?;
        let mut index = builder.index;
        for (frame, name) in builder.writes {
            if let Some(owner) = index.owner(frame, &name) {
                let binding = index.frames[owner].names.get_mut(&name)?;
                binding.changed = true;
                binding.signature = None;
            }
        }
        for (frame, name, value) in builder.initializers {
            let ty = index.infer(value, src, facts, 0);
            let ready = index.span(value).end;
            let binding = index.frames[frame].names.get_mut(&name)?;
            if !binding.changed {
                binding.ty = ty;
                binding.ready = ready;
            }
        }
        Some(index)
    }
    fn span(&self, node: Node<'_>) -> Span {
        let pos = |n: usize| n.saturating_sub(self.offset).min(self.len);
        pos(node.start_byte())..pos(node.end_byte())
    }
    pub fn symbols(&self) -> BTreeMap<String, Vec<Span>> {
        let mut out = BTreeMap::<String, Vec<Span>>::new();
        for frame in &self.frames {
            for (id, binding) in &frame.names {
                if let Some(span) = &binding.declaration {
                    out.entry(id.clone()).or_default().push(span.clone());
                }
            }
        }
        out
    }
    fn frame(&self, pos: usize) -> Option<usize> {
        let mut at = self
            .frames
            .partition_point(|f| f.range.start <= pos)
            .checked_sub(1)?;
        loop {
            let f = &self.frames[at];
            if f.range.contains(&pos)
                || (pos == self.len && f.range.end == pos)
                || f.parent.is_none()
            {
                return Some(at);
            }
            at = f.parent?;
        }
    }
    fn owner(&self, mut frame: usize, id: &str) -> Option<usize> {
        loop {
            let current = &self.frames[frame];
            if current.names.contains_key(id) {
                return Some(frame);
            }
            frame = current.parent?;
        }
    }
    pub fn get(&self, id: &str, pos: usize) -> Option<&Binding> {
        let owner = self.owner(self.frame(pos)?, id)?;
        self.frames[owner].names.get(id)
    }
    pub fn visible(&self, pos: usize) -> impl Iterator<Item = &str> {
        std::iter::successors(self.frame(pos), |i| self.frames[*i].parent)
            .flat_map(|i| self.frames[i].names.keys().map(String::as_str))
    }
    pub fn value(&self, id: &str, pos: usize, facts: Option<&Facts>) -> Option<Type> {
        if let Some(binding) = self.get(id, pos) {
            if binding.changed || binding.ready > pos {
                return None;
            }
            return binding.ty.clone();
        }
        if facts.is_some_and(|f| f.aliases.contains_key(id)) {
            return None;
        }
        matches!(
            id,
            "Tags" | "HMIRuntime" | "UI" | "Screen" | "Date" | "Number" | "String" | "Boolean"
        )
        .then(|| Type::named(id))
    }
    pub fn infer(
        &self,
        node: Node<'_>,
        src: &str,
        facts: Option<&Facts>,
        depth: usize,
    ) -> Option<Type> {
        if depth > 12 || node.has_error() {
            return None;
        }
        let recurse = |n| self.infer(n, src, facts, depth + 1);
        let tag_type = |ty: &Type| {
            let tag = facts?
                .find(Kind::Tag, ty.target.as_deref()?)
                .filter(|t| !t.ambiguous)?;
            Some(Type::named(primitive(&tag.detail)?))
        };
        match node.kind() {
            "identifier" => self.value(&module_name(node, src), self.span(node).start, facts),
            "true" | "false" => Some(Type::named("boolean")),
            "number" if !src[node.byte_range()].ends_with('n') => Some(Type::named("number")),
            "string" | "template_string" => Some(Type::named("string")),
            "parenthesized_expression" => recurse(ungroup(node)),
            "ternary_expression" => {
                let mut arms = branches(node)?;
                let first = recurse(arms.next()?)?.primitive()?;
                for arm in arms {
                    if recurse(arm)?.primitive()? != first {
                        return None;
                    }
                }
                Some(Type::named(first))
            }
            "unary_expression" => Some(Type::named(
                match &src[node.child_by_field_name("operator")?.byte_range()] {
                    "!" => "boolean",
                    "+" | "-" | "~" => "number",
                    "typeof" => "string",
                    _ => return None,
                },
            )),
            "binary_expression" => {
                let op = &src[node.child_by_field_name("operator")?.byte_range()];
                if matches!(
                    op,
                    "==" | "===" | "!=" | "!==" | "<" | ">" | "<=" | ">=" | "in" | "instanceof"
                ) {
                    return Some(Type::named("boolean"));
                }
                let left = recurse(node.child_by_field_name("left")?);
                let right = recurse(node.child_by_field_name("right")?);
                let (l, r) = (
                    left.as_ref().and_then(Type::primitive),
                    right.as_ref().and_then(Type::primitive),
                );
                if matches!(op, "&&" | "||" | "??") {
                    return l.filter(|kind| Some(*kind) == r).map(Type::named);
                }
                if op == "+" && (l == Some("string") || r == Some("string")) {
                    return Some(Type::named("string"));
                }
                if l == Some("number") && r == l {
                    return Some(Type::named("number"));
                }
                None
            }
            "member_expression" | "subscript_expression" => {
                let mut ty = recurse(node.child_by_field_name("object")?)?;
                let member = node.child_by_field_name("property").or_else(|| {
                    node.child_by_field_name("index")
                        .filter(|n| n.kind() == "string")
                })?;
                if member.byte_range().len() > 256 {
                    return None;
                }
                let name = module_name(member, src);
                if ty.name == "Tag" && name == "Value" {
                    return tag_type(&ty);
                }
                let full = format!("{}.{name}", ty.name);
                if full.len() > 256 {
                    return None;
                }
                let path = api::canonical(&full);
                if let Some(entry) = api::lookup(path)
                    && entry.args.is_none()
                {
                    return Some(Type::named(entry.signature.strip_prefix(": ")?));
                }
                if let Some(field) = js_member(path).and_then(|s| s.strip_prefix(": ")) {
                    return Some(Type::named(field));
                }
                ty.name = path.into();
                Some(ty)
            }
            "call_expression" | "new_expression" => {
                let call = recurse(
                    node.child_by_field_name("function")
                        .or_else(|| node.child_by_field_name("constructor"))?,
                )?;
                if call.name == "Tag.Read" {
                    return tag_type(&call);
                }
                if let Some(kind) = api::handle(&call.name) {
                    let tag = node
                        .child_by_field_name("arguments")
                        .and_then(|a| {
                            a.named_children(&mut a.walk())
                                .find(|n| n.kind() != "comment")
                        })
                        .filter(|a| a.kind() == "string" && a.byte_range().len() <= 1024)
                        .map(|a| module_name(a, src));
                    return Some(Type {
                        name: kind.into(),
                        target: tag,
                    });
                }
                let kind = match call.name.as_str() {
                    "Boolean" => "boolean",
                    "String" => "string",
                    "Number" => "number",
                    "Date" if node.kind() == "new_expression" => "date",
                    path => {
                        api::lookup(path)
                            .map(|entry| entry.signature)
                            .or_else(|| js_member(path))?
                            .split_once(" → ")?
                            .1
                    }
                };
                Some(Type::named(kind))
            }
            _ => None,
        }
    }
}
