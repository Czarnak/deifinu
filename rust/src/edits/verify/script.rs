//! Compare module syntax without evaluating project code. A bound export is
//! identified by its first YAML path, so a renumbered name can be ignored
//! only when all references are known direct calls to the same declaration.
use crate::edits::js;
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use tree_sitter::{Node, Tree};

pub(super) type Shape = [u8; 32];

pub(super) struct Handler {
    binding: RefCell<String>,
    shape: Cell<Shape>,
}
impl Handler {
    pub fn shape(&self) -> Shape {
        self.shape.get()
    }
    pub fn binding(&self) -> String {
        self.binding.borrow().clone()
    }
}

pub(super) struct Module<'a> {
    name: &'static str,
    source: &'a str,
    tree: Tree,
    declarations: HashMap<&'a str, usize>,
    handlers: HashMap<&'a str, Rc<Handler>>,
    paths: HashSet<String>,
}

fn children(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut cursor = node.walk();
    let mut next = cursor.goto_first_child();
    std::iter::from_fn(move || {
        while next {
            let item = cursor.node();
            next = cursor.goto_next_sibling();
            if !matches!(item.kind(), "comment" | "hash_bang_line") {
                return Some(item);
            }
        }
        None
    })
}

fn exported(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() != "export_statement" || children(node).any(|n| n.kind() == "default") {
        return None;
    }
    let decl = node.child_by_field_name("declaration")?;
    if !matches!(
        decl.kind(),
        "function_declaration" | "generator_function_declaration"
    ) {
        return None;
    }
    decl.child_by_field_name("name")
}

impl<'a> Module<'a> {
    pub fn parse(name: &'static str, source: &'a str) -> Result<Self> {
        let tree = js::parse(source)?;
        let mut declarations = HashMap::new();
        for statement in children(tree.root_node()) {
            ensure!(
                !matches!(
                    statement.kind(),
                    "return_statement" | "break_statement" | "continue_statement"
                ),
                "Invalid module statement"
            );
            if let Some(id) = exported(statement) {
                let key = &source[id.byte_range()];
                ensure!(
                    declarations.insert(key, id.id()).is_none(),
                    "Duplicate export"
                );
            }
        }
        Ok(Self {
            name,
            source,
            tree,
            declarations,
            handlers: HashMap::new(),
            paths: HashSet::new(),
        })
    }

    pub fn empty(&self) -> bool {
        children(self.tree.root_node()).next().is_none()
    }

    pub fn bind(&mut self, name: &str, path: &str) -> Option<Rc<Handler>> {
        let (&declared, _) = self.declarations.get_key_value(name)?;
        if !self.paths.insert(path.to_owned()) {
            return None;
        }
        let key = format!("{}:{path}", self.name);
        let handler = self.handlers.entry(declared).or_insert_with(|| {
            Rc::new(Handler {
                binding: RefCell::new(key.clone()),
                shape: Cell::default(),
            })
        });
        if key
            .encode_utf16()
            .lt(handler.binding.borrow().encode_utf16())
        {
            handler.binding.replace(key);
        }
        Some(handler.clone())
    }

    pub fn finish(&self) -> Result<Option<Shape>> {
        let root = self.tree.root_node();
        let mut names = Names::default();
        for &name in self.handlers.keys() {
            names.references.insert(self.declarations[name], name);
        }
        if !self.handlers.is_empty() {
            let mut scopes = Scopes::default();
            walk(root, &mut vec![], &mut |node, ancestors| {
                scopes.collect(node, ancestors, self.source)
            })?;
            walk(root, &mut vec![], &mut |node, ancestors| {
                names.reference(self, &scopes, node, ancestors);
                Ok(())
            })?;
        }
        let mut context = Sha256::new();
        let mut has_context = false;
        for statement in children(root) {
            if let Some(handler) =
                exported(statement).and_then(|id| self.handlers.get(&self.source[id.byte_range()]))
            {
                let mut shape = Sha256::new();
                self.write_node(statement, &names, &mut shape, 0)?;
                handler.shape.set(shape.finalize().into());
            } else {
                has_context = true;
                self.write_node(statement, &names, &mut context, 0)?;
            }
        }
        Ok(has_context.then(|| context.finalize().into()))
    }

    // Hash a length-delimited syntax tree. The digest stays internal and
    // diagnostics never include a handler's source or parsed body.
    fn write_node(
        &self,
        node: Node<'_>,
        names: &Names,
        hash: &mut Sha256,
        depth: usize,
    ) -> Result<()> {
        ensure!(depth < 180, "JavaScript nesting is too deep.");
        let kind = node.kind();
        if kind == "parenthesized_expression"
            && let Some(inner) = children(node).find(|n| n.is_named())
        {
            return self.write_node(inner, names, hash, depth + 1);
        }
        let text = &self.source[node.byte_range()];
        if let Some(&symbol) = names.references.get(&node.id()) {
            block(hash, b"bound-export");
            block(hash, self.handlers[symbol].binding.borrow().as_bytes());
            if names.dynamic || names.observed.contains(symbol) {
                block(hash, symbol.as_bytes());
            }
        } else {
            block(hash, kind.as_bytes());
            match kind {
                "string" => block(
                    hash,
                    string_value(text).as_deref().unwrap_or(text.as_bytes()),
                ),
                "number" => block(hash, number_value(text).as_bytes()),
                _ if node.child_count() == 0 => block(hash, text.as_bytes()),
                _ => {
                    for child in children(node) {
                        if child.kind() == ";"
                            && !matches!(kind, "for_statement" | "empty_statement")
                        {
                            continue;
                        }
                        self.write_node(child, names, hash, depth + 1)?;
                    }
                }
            }
        }
        block(hash, b"");
        Ok(())
    }
}

fn block(hash: &mut Sha256, data: &[u8]) {
    hash.update((data.len() as u64).to_be_bytes());
    hash.update(data);
}

fn walk<'a>(
    node: Node<'a>,
    ancestors: &mut Vec<Node<'a>>,
    visit: &mut impl FnMut(Node<'a>, &[Node<'a>]) -> Result<()>,
) -> Result<()> {
    ensure!(ancestors.len() < 180, "JavaScript nesting is too deep.");
    visit(node, ancestors)?;
    ancestors.push(node);
    for child in children(node).filter(Node::is_named) {
        walk(child, ancestors, visit)?;
    }
    ancestors.pop();
    Ok(())
}

#[derive(Default)]
struct Scopes<'a> {
    declarations: HashSet<usize>,
    locals: HashMap<usize, HashSet<&'a str>>,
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

impl<'a> Scopes<'a> {
    fn collect(&mut self, node: Node<'_>, ancestors: &[Node<'_>], source: &'a str) -> Result<()> {
        let local = || {
            ancestors.iter().rev().copied().find(|n| {
                function(n.kind())
                    || matches!(
                        n.kind(),
                        "program"
                            | "statement_block"
                            | "class_static_block"
                            | "catch_clause"
                            | "switch_body"
                            | "for_statement"
                            | "for_in_statement"
                            | "class_declaration"
                            | "class"
                    )
            })
        };
        match node.kind() {
            "lexical_declaration" | "variable_declaration" => {
                let owner = if node.kind() == "variable_declaration" {
                    ancestors
                        .iter()
                        .rev()
                        .find(|n| {
                            function(n.kind())
                                || matches!(n.kind(), "program" | "class_static_block")
                        })
                        .map(|&n| n.child_by_field_name("body").unwrap_or(n))
                } else {
                    local()
                };
                for decl in children(node).filter(|n| n.kind() == "variable_declarator") {
                    self.pattern(owner, decl.child_by_field_name("name"), source, 0)?;
                }
            }
            "for_in_statement" if node.child_by_field_name("kind").is_some() => {
                self.pattern(Some(node), node.child_by_field_name("left"), source, 0)?
            }
            "catch_clause" => {
                self.pattern(Some(node), node.child_by_field_name("parameter"), source, 0)?
            }
            "class" | "class_declaration" => {
                self.pattern(Some(node), node.child_by_field_name("name"), source, 0)?;
                if node.kind() == "class_declaration" {
                    self.pattern(local(), node.child_by_field_name("name"), source, 0)?;
                }
            }
            kind if function(kind) => {
                let owner = if matches!(kind, "function_expression" | "generator_function") {
                    Some(node)
                } else {
                    local()
                };
                self.pattern(owner, node.child_by_field_name("name"), source, 0)?;
                self.pattern(
                    Some(node),
                    node.child_by_field_name("parameters")
                        .or_else(|| node.child_by_field_name("parameter")),
                    source,
                    0,
                )?;
            }
            _ => {}
        }
        Ok(())
    }

    fn pattern(
        &mut self,
        scope: Option<Node<'_>>,
        pattern: Option<Node<'_>>,
        source: &'a str,
        depth: usize,
    ) -> Result<()> {
        let (Some(scope), Some(pattern)) = (scope, pattern) else {
            return Ok(());
        };
        ensure!(depth < 100, "JavaScript pattern nesting is too deep.");
        match pattern.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => {
                self.declarations.insert(pattern.id());
                self.locals
                    .entry(scope.id())
                    .or_default()
                    .insert(&source[pattern.byte_range()]);
            }
            "formal_parameters" | "object_pattern" | "array_pattern" | "rest_pattern" => {
                for part in children(pattern).filter(Node::is_named) {
                    self.pattern(Some(scope), Some(part), source, depth + 1)?;
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => self.pattern(
                Some(scope),
                pattern.child_by_field_name("left"),
                source,
                depth + 1,
            )?,
            "pair_pattern" => self.pattern(
                Some(scope),
                pattern.child_by_field_name("value"),
                source,
                depth + 1,
            )?,
            _ => {}
        }
        Ok(())
    }
}

#[derive(Default)]
struct Names<'a> {
    references: HashMap<usize, &'a str>,
    observed: HashSet<&'a str>,
    dynamic: bool,
}

impl<'a> Names<'a> {
    fn reference(
        &mut self,
        module: &Module<'a>,
        scopes: &Scopes,
        node: Node<'_>,
        ancestors: &[Node<'_>],
    ) {
        if node.kind() == "subscript_expression"
            || node.kind() == "call_expression"
                && node
                    .child_by_field_name("function")
                    .is_some_and(|n| n.kind() == "import")
        {
            self.dynamic = true;
        }
        if !matches!(node.kind(), "identifier" | "shorthand_property_identifier")
            || scopes.declarations.contains(&node.id())
        {
            return;
        }
        let name = &module.source[node.byte_range()];
        if matches!(name, "eval" | "Function") {
            self.dynamic = true;
        }
        if !module.handlers.contains_key(name)
            || ancestors
                .iter()
                .skip(1)
                .any(|n| scopes.locals.get(&n.id()).is_some_and(|s| s.contains(name)))
        {
            return;
        }
        let mut callee = node.id();
        let mut parents = ancestors.iter().rev();
        for p in parents.by_ref() {
            if p.kind() == "parenthesized_expression" {
                callee = p.id();
                continue;
            }
            if p.kind() != "call_expression"
                || p.child_by_field_name("function")
                    .is_none_or(|n| n.id() != callee)
            {
                self.observed.insert(name);
            }
            break;
        }
        self.references.insert(node.id(), name);
    }
}

fn number_value(text: &str) -> String {
    let clean = text.replace('_', "");
    let digits = clean.trim_end_matches('n');
    let (radix, body) = if let Some(s) = digits
        .strip_prefix("0x")
        .or_else(|| digits.strip_prefix("0X"))
    {
        (16, s)
    } else if let Some(s) = digits
        .strip_prefix("0o")
        .or_else(|| digits.strip_prefix("0O"))
    {
        (8, s)
    } else if let Some(s) = digits
        .strip_prefix("0b")
        .or_else(|| digits.strip_prefix("0B"))
    {
        (2, s)
    } else {
        (10, digits)
    };
    if text.ends_with('n') {
        return u128::from_str_radix(body, radix)
            .map(|n| format!("{n}n"))
            .unwrap_or(clean);
    }
    let decimal = if radix == 10 {
        body.parse::<f64>().ok()
    } else {
        u128::from_str_radix(body, radix).ok().map(|n| n as f64)
    };
    decimal.map(|n| n.to_string()).unwrap_or(clean)
}

// Quote style and ordinary string escapes are not observable. Template
// fragments, on the other hand, retain their raw spelling in write_node.
pub(in crate::edits) fn js_string(text: &str) -> Option<String> {
    let bytes = string_value(text)?;
    let (pairs, _) = bytes.as_chunks::<2>();
    let units: Vec<_> = pairs.iter().copied().map(u16::from_be_bytes).collect();
    String::from_utf16(&units).ok()
}

fn string_value(text: &str) -> Option<Vec<u8>> {
    let quote = text.as_bytes().first()?;
    if text.len() < 2 || !matches!(quote, b'\'' | b'"') || text.as_bytes().last() != Some(quote) {
        return None;
    }
    let mut chars = text[1..text.len() - 1].chars();
    let mut decoded = Vec::new();
    while let Some(c) = chars.next() {
        let value = if c != '\\' {
            c
        } else {
            match chars.next() {
                Some('b') => '\x08',
                Some('t') => '\t',
                Some('n') => '\n',
                Some('v') => '\x0b',
                Some('f') => '\x0c',
                Some('r') => '\r',
                Some('0') => '\0',
                Some('\n' | '\u{2028}' | '\u{2029}') => continue,
                Some('\r') => {
                    if chars.as_str().starts_with('\n') {
                        chars.next();
                    }
                    continue;
                }
                Some(kind @ ('x' | 'u')) => {
                    let digits: String = if kind == 'u' && chars.as_str().starts_with('{') {
                        chars.next();
                        chars.by_ref().take_while(|c| *c != '}').collect()
                    } else {
                        chars
                            .by_ref()
                            .take(if kind == 'x' { 2 } else { 4 })
                            .collect()
                    };
                    let Ok(code) = u32::from_str_radix(&digits, 16) else {
                        return None;
                    };
                    if let Ok(unit) = u16::try_from(code) {
                        decoded.extend(unit.to_be_bytes());
                        continue;
                    }
                    char::from_u32(code)?
                }
                Some(other) => other,
                None => return None,
            }
        };
        for unit in value.encode_utf16(&mut [0; 2]) {
            decoded.extend(unit.to_be_bytes());
        }
    }
    Some(decoded)
}
