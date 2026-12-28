//! Static ES module walk. Discover functions before binding names, then
//! invalidate reassigned aliases before counting any references.
use super::{
    Counts,
    rules::{Api, Class, Context, Op},
};
use anyhow::{Result, ensure};
use deifinu::edits::{module_name, parse_module};
use std::collections::{BTreeSet, HashMap};
use tree_sitter::Node;

#[derive(Default)]
pub(super) struct Function {
    pub name: Option<String>,
    pub exports: Vec<String>,
    pub uses: Counts,
    pub stops: bool,
    calls: BTreeSet<usize>,
    imported_call: bool,
    awaits: bool,
}

#[derive(Default)]
struct Scope<'a> {
    parent: Option<usize>,
    hoist: usize,
    function: usize,
    receiver: bool,
    names: HashMap<String, Binding<'a>>,
}

#[derive(Clone, Copy)]
enum Resolved {
    Runtime(Api),
    Function(usize),
    Imported,
    Namespace,
}

#[derive(Default)]
struct Binding<'a> {
    resolved: Option<Resolved>,
    value: Option<Node<'a>>,
    members: Vec<Node<'a>>,
    mutable: bool,
}

struct Module<'a> {
    context: Context,
    source: &'a str,
    functions: Vec<Function>,
    indices: HashMap<usize, usize>,
    scopes: Vec<Scope<'a>>,
    scope_at: HashMap<usize, usize>,
}

fn children(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut walk = node.walk();
    let mut started = false;
    std::iter::from_fn(move || {
        let found = if !started {
            started = true;
            walk.goto_first_child()
        } else {
            walk.goto_next_sibling()
        };
        found.then(|| walk.node())
    })
    .filter(|n| n.is_named() && !n.is_extra())
}

fn token(node: Node<'_>, kind: &str) -> bool {
    node.children(&mut node.walk()).any(|n| n.kind() == kind)
}

fn function(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "generator_function"
            | "arrow_function"
            | "method_definition"
    )
}

fn declaration(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "function_declaration" | "generator_function_declaration"
    )
}

fn field<'a>(node: Node<'a>, name: &str) -> Option<Node<'a>> {
    node.child_by_field_name(name)
}

fn unwrapped(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_expression" {
        let Some(child) = children(node).next() else {
            break;
        };
        node = child;
    }
    node
}

fn member_op(mut node: Node<'_>, terminal: bool) -> Option<Op> {
    while let Some(parent) = node.parent() {
        match parent.kind() {
            "parenthesized_expression" => node = parent,
            "member_expression" | "subscript_expression"
                if field(parent, "object") == Some(node) =>
            {
                return terminal.then_some(Op::Read);
            }
            "call_expression" if field(parent, "function") == Some(node) => {
                return terminal.then_some(Op::Read);
            }
            "new_expression" if field(parent, "constructor") == Some(node) => {
                return terminal.then_some(Op::Read);
            }
            "assignment_expression" | "augmented_assignment_expression"
                if field(parent, "left") == Some(node) =>
            {
                return Some(Op::Write);
            }
            "update_expression" => return Some(Op::Write),
            "unary_expression" if token(parent, "delete") => return Some(Op::Write),
            _ => break,
        }
    }
    Some(Op::Read)
}

// Keep AST handles instead of copying computed keys into each nested binding.
fn pattern<'a>(node: Node<'a>, mut visit: impl FnMut(Node<'a>, Option<Vec<Node<'a>>>)) {
    let mut pending = vec![(node, Some(Vec::new()))];
    while let Some((part, mut keys)) = pending.pop() {
        match part.kind() {
            "identifier" => visit(part, keys),
            "shorthand_property_identifier_pattern" => {
                if let Some(keys) = &mut keys {
                    keys.push(part);
                }
                visit(part, keys);
            }
            "object_pattern" => pending.extend(children(part).map(|child| (child, keys.clone()))),
            "pair_pattern" => {
                if let Some((key, value)) = field(part, "key").zip(field(part, "value")) {
                    if let Some(keys) = &mut keys {
                        keys.push(key);
                    }
                    pending.push((value, keys));
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = field(part, "left") {
                    pending.push((left, None));
                }
            }
            "array_pattern" | "rest_pattern" => {
                pending.extend(children(part).map(|child| (child, None)))
            }
            _ => {}
        }
    }
}

impl<'a> Module<'a> {
    fn name(&self, n: Node<'_>) -> String {
        module_name(n, self.source)
    }

    fn discover(&mut self, nodes: &[Node<'a>]) {
        let mut top = HashMap::new();
        // Keep module declarations in source order, then nested helpers.
        for outer in [true, false] {
            for &node in nodes.iter().filter(|n| function(**n)) {
                let Some(mut statement) = node.parent() else {
                    continue;
                };
                while statement.kind() == "parenthesized_expression" {
                    statement = statement.parent().unwrap();
                }
                let name = if declaration(node) {
                    field(node, "name")
                } else if statement.kind() == "variable_declarator" {
                    let name = field(statement, "name").filter(|n| n.kind() == "identifier");
                    statement = statement.parent().and_then(|n| n.parent()).unwrap();
                    name
                } else {
                    None
                };
                let exported = statement.kind() == "export_statement";
                let default = exported && token(statement, "default");
                if outer != (exported || statement.kind() == "program")
                    || (name.is_none() && !default)
                {
                    continue;
                }
                let name = name
                    .map(|n| self.name(n))
                    .unwrap_or_else(|| "default".into());
                let index = self.functions.len();
                if outer {
                    top.insert(name.clone(), index);
                }
                let exports = match (default, exported) {
                    (true, _) => vec!["default".into()],
                    (_, true) => vec![name.clone()],
                    _ => vec![],
                };
                self.indices.insert(node.id(), index);
                self.functions.push(Function {
                    name: Some(name),
                    exports,
                    ..Default::default()
                });
            }
        }
        for &n in nodes.iter().filter(|n| n.kind() == "export_specifier") {
            if n.parent()
                .and_then(|p| p.parent())
                .and_then(|s| field(s, "source"))
                .is_none()
                && let Some(local) = field(n, "name")
                && let Some(&index) = top.get(&self.name(local))
            {
                let public = self.name(field(n, "alias").unwrap_or(local));
                self.functions[index].exports.push(public);
            }
        }
    }

    fn find(&self, mut scope: usize, name: &str) -> Option<usize> {
        loop {
            let here = &self.scopes[scope];
            if here.names.contains_key(name) {
                return Some(scope);
            }
            scope = here.parent?;
        }
    }

    fn define(&mut self, scope: usize, node: Node<'a>, value: Binding<'a>) {
        let key = self.name(node);
        self.scopes[scope].names.insert(key, value);
    }

    fn bind(&mut self, scope: usize, param: Node<'a>, resolved: Option<Resolved>) {
        pattern(param, |n, _| {
            self.define(
                scope,
                n,
                Binding {
                    resolved,
                    ..Default::default()
                },
            )
        });
    }

    fn declare(&mut self, nodes: &[Node<'a>]) {
        let mut writes = vec![];
        for &node in nodes {
            let parent = node.parent();
            let outer = parent.map_or(0, |p| self.scope_at[&p.id()]);
            let kind = node.kind();
            let mut here = outer;
            if function(node)
                || matches!(
                    kind,
                    "statement_block"
                        | "for_statement"
                        | "for_in_statement"
                        | "catch_clause"
                        | "switch_body"
                        | "class_static_block"
                        | "class"
                        | "class_declaration"
                )
            {
                here = self.scopes.len();
                let inherited = &self.scopes[outer];
                let owner = self.indices.get(&node.id()).copied();
                self.scopes.push(Scope {
                    parent: Some(outer),
                    hoist: if kind == "class_static_block"
                        || kind == "statement_block" && parent.is_some_and(function)
                    {
                        here
                    } else {
                        inherited.hoist
                    },
                    function: owner.unwrap_or(inherited.function),
                    receiver: if function(node) && kind != "arrow_function" {
                        self.context == Context::Screen
                            && owner.is_some_and(|i| !self.functions[i].exports.is_empty())
                    } else {
                        inherited.receiver
                    },
                    ..Default::default()
                });
            }
            self.scope_at.insert(node.id(), here);
            match kind {
                "variable_declarator" => {
                    let Some(name) = field(node, "name") else {
                        continue;
                    };
                    let parent = parent.unwrap();
                    let var = parent.kind() == "variable_declaration";
                    let scope = if var { self.scopes[here].hoist } else { here };
                    let mutable = !token(parent, "const");
                    let value = field(node, "value").map(unwrapped);
                    pattern(name, |n, keys| {
                        let resolved = value
                            .and_then(|v| self.indices.get(&v.id()))
                            .copied()
                            .map(Resolved::Function);
                        self.define(
                            scope,
                            n,
                            Binding {
                                resolved,
                                mutable,
                                value: value.filter(|_| !var && keys.is_some()),
                                members: keys.unwrap_or_default(),
                            },
                        );
                    });
                }
                "assignment_expression"
                | "augmented_assignment_expression"
                | "for_in_statement"
                | "update_expression" => {
                    if let Some(target) = field(node, "left").or_else(|| field(node, "argument")) {
                        if kind == "for_in_statement"
                            && (token(node, "let") || token(node, "const") || token(node, "var"))
                        {
                            self.bind(
                                if token(node, "var") {
                                    self.scopes[here].hoist
                                } else {
                                    here
                                },
                                target,
                                None,
                            );
                        } else {
                            writes.push((here, unwrapped(target)));
                        }
                    }
                }
                "catch_clause" => {
                    if let Some(param) = field(node, "parameter") {
                        self.bind(here, param, None);
                    }
                }
                "class" | "class_declaration" => {
                    if let Some(name) = field(node, "name") {
                        self.bind(here, name, None);
                        if kind == "class_declaration" {
                            self.bind(outer, name, None);
                        }
                    }
                }
                "import_clause" | "namespace_import" | "import_specifier" => {
                    let name = match kind {
                        "import_specifier" => field(node, "alias").or_else(|| field(node, "name")),
                        _ => children(node).find(|n| n.kind() == "identifier"),
                    };
                    if let Some(name) = name {
                        self.bind(
                            here,
                            name,
                            Some(if kind == "namespace_import" {
                                Resolved::Namespace
                            } else {
                                Resolved::Imported
                            }),
                        );
                    }
                }
                _ if function(node) => {
                    let index = self.indices.get(&node.id()).copied();
                    if kind != "method_definition"
                        && let Some(name) = field(node, "name")
                    {
                        self.bind(here, name, index.map(Resolved::Function));
                        if declaration(node) {
                            self.bind(outer, name, index.map(Resolved::Function));
                        }
                    }
                    let eligible = self.context != Context::Global
                        && index.is_some_and(|i| !self.functions[i].exports.is_empty());
                    let params = field(node, "parameter")
                        .into_iter()
                        .chain(field(node, "parameters").into_iter().flat_map(children));
                    for (pos, param) in params.enumerate() {
                        let runtime = if eligible && pos == 0 && param.kind() == "identifier" {
                            match self.name(param).as_str() {
                                "item" => Some(Api::known("Item")),
                                "triggerDataSet" => Some(Api::known("TriggerDataSet")),
                                _ => None,
                            }
                        } else {
                            None
                        };
                        self.bind(here, param, runtime.map(Resolved::Runtime));
                    }
                }
                _ => {}
            }
        }
        for (scope, target) in writes {
            pattern(target, |n, _| {
                let name = self.name(n);
                if let Some(scope) = self.find(scope, &name)
                    && let Some(binding) = self.scopes[scope].names.get_mut(&name)
                    && binding.mutable
                {
                    *binding = Binding::default();
                }
            });
        }
    }

    fn key(&self, node: Node<'a>) -> String {
        match node.kind() {
            "property_identifier" | "shorthand_property_identifier_pattern" | "string"
                if node.byte_range().len() <= 256 =>
            {
                self.name(node)
            }
            "computed_property_name" => children(node)
                .next()
                .filter(|n| n.kind() == "string")
                .map(|n| self.key(n))
                .unwrap_or_default(),
            _ => String::new(),
        }
    }

    fn member(&self, origin: Resolved, key: Node<'a>) -> Option<Resolved> {
        match origin {
            Resolved::Runtime(api) => Some(Resolved::Runtime(api.member(&self.key(key))?)),
            Resolved::Namespace if !self.key(key).is_empty() => Some(Resolved::Imported),
            _ => None,
        }
    }

    fn resolve(&self, node: Node<'a>, budget: usize) -> Option<Resolved> {
        let next = budget.checked_sub(1)?;
        let node = unwrapped(node);
        let scope = self.scope_at[&node.id()];
        match node.kind() {
            "identifier" => {
                let name = self.name(node);
                let Some(owner) = self.find(scope, &name) else {
                    return Api::root(&name).map(Resolved::Runtime);
                };
                let binding = &self.scopes[owner].names[&name];
                let mut value = binding
                    .resolved
                    .or_else(|| self.resolve(binding.value?, next))?;
                for &key in &binding.members {
                    value = self.member(value, key)?;
                }
                Some(value)
            }
            "this" if self.scopes[scope].receiver => Some(Resolved::Runtime(Api::known("Screen"))),
            "call_expression" => {
                if let Resolved::Runtime(api) = self.resolve(field(node, "function")?, next)? {
                    return Some(Resolved::Runtime(api.result()?));
                }
                None
            }
            "member_expression" | "subscript_expression" => {
                let root = self.resolve(field(node, "object")?, next)?;
                self.member(
                    root,
                    field(node, "property").or_else(|| field(node, "index"))?,
                )
            }
            _ => None,
        }
    }

    fn count(&mut self, nodes: &[Node<'a>]) {
        for &node in nodes {
            let owner = self.scopes[self.scope_at[&node.id()]].function;
            let callee = match node.kind() {
                "call_expression" => field(node, "function"),
                "new_expression" => field(node, "constructor"),
                "member_expression" | "subscript_expression" => None,
                _ if self.context != Context::Screen => {
                    let kind = match node.kind() {
                        "await_expression" => "await",
                        "for_in_statement" if token(node, "await") => "for await",
                        "using_declaration" if token(node, "await") => "await using",
                        _ => continue,
                    };
                    let report = &mut self.functions[owner];
                    report.awaits = true;
                    if self.context == Context::Faceplate {
                        *report
                            .uses
                            .entry((kind.to_string(), Class::Gap))
                            .or_default() += 1;
                    }
                    continue;
                }
                _ => continue,
            };
            // Limit alias traversal even in modules with cyclic references.
            match self.resolve(callee.unwrap_or(node), 64) {
                Some(Resolved::Function(i)) if callee.is_some() => {
                    self.functions[owner].calls.insert(i);
                }
                Some(Resolved::Imported) if callee.is_some() => {
                    self.functions[owner].imported_call = true
                }
                Some(Resolved::Runtime(api)) => {
                    let op = if callee.is_some() {
                        (!api.terminal()).then_some(Op::Call)
                    } else {
                        member_op(node, api.terminal())
                    };
                    if let Some(key) = op.and_then(|op| api.usage(op, self.context)) {
                        *self.functions[owner].uses.entry(key).or_default() += 1;
                    }
                }
                _ => {}
            }
        }
    }

    fn finish(mut self) -> Vec<Function> {
        // Propagate stopping through the local call graph without copying
        // callees' counts or counting an unused helper in its parent.
        let mut callers = vec![vec![]; self.functions.len()];
        let mut pending = vec![];
        for (i, f) in self.functions.iter().enumerate() {
            if f.uses.keys().any(|(_, class)| class.stops()) {
                pending.push(i);
            }
            for &callee in &f.calls {
                callers[callee].push(i);
            }
        }
        while let Some(index) = pending.pop() {
            if !self.functions[index].stops {
                self.functions[index].stops = true;
                pending.extend_from_slice(&callers[index]);
            }
        }
        if self.functions[0].stops {
            for f in &mut self.functions {
                f.stops = true;
            }
        }
        self.functions.retain(|f| {
            !f.exports.is_empty()
                || !f.uses.is_empty()
                || !f.calls.is_empty()
                || f.awaits
                || f.imported_call
        });
        self.functions
    }
}

pub(super) fn analyze(
    source: &str,
    context: Context,
    remaining: &mut usize,
) -> Result<Vec<Function>> {
    let tree = parse_module(source)?;
    let mut cursor = tree.walk();
    let mut nodes = vec![];
    loop {
        let node = cursor.node();
        if node.is_named() && !node.is_extra() {
            ensure!(
                nodes.len() < 250_000 && cursor.depth() < 128 && *remaining > 0,
                "Inventory analysis limit reached."
            );
            *remaining -= 1;
            nodes.push(node);
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                let mut module = Module {
                    source,
                    context,
                    functions: vec![Function::default()],
                    indices: HashMap::new(),
                    scopes: vec![Scope::default()],
                    scope_at: HashMap::new(),
                };
                module.discover(&nodes);
                module.declare(&nodes);
                module.count(&nodes);
                return Ok(module.finish());
            }
        }
    }
}
