//! Inspect project JavaScript without running it. Tree-sitter accepts
//! fragments and JSX. Retained SIMATIC companion files are ES modules,
//! so also check strict bindings, export names and statement context.
use anyhow::{Result, bail, ensure};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use tree_sitter::{Node, Tree};

pub(super) fn parse(source: &str) -> Result<Tree> {
    parse_with_diagnostic(source, |_| "Invalid source syntax".into())
}

pub(super) fn parse_with_diagnostic(
    source: &str,
    describe: impl FnOnce(Node<'_>) -> String,
) -> Result<Tree> {
    let tree = super::syntax_tree(source, tree_sitter_javascript::LANGUAGE.into())?;
    if tree.root_node().has_error() {
        bail!("{}", describe(tree.root_node()));
    }
    check_shape(tree.root_node())?;
    validate_module(tree.root_node(), source)?;
    Ok(tree)
}

pub(super) fn valid(source: &str) -> bool {
    parse(source).is_ok()
}
pub(super) fn nodes(root: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut walk = root.walk();
    let mut done = false;
    std::iter::from_fn(move || {
        if done {
            return None;
        }
        let current = walk.node();
        if !walk.goto_first_child() {
            while !walk.goto_next_sibling() {
                if !walk.goto_parent() {
                    done = true;
                    break;
                }
            }
        }
        Some(current)
    })
    .filter(|n| n.is_named() && !n.is_extra())
}

pub(super) fn children(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut walk = node.walk();
    let mut started = false;
    std::iter::from_fn(move || {
        if !started {
            started = true;
            walk.goto_first_child().then(|| walk.node())
        } else {
            walk.goto_next_sibling().then(|| walk.node())
        }
    })
    .filter(|n| n.is_named() && !n.is_extra())
}

pub(super) fn name(node: Node<'_>, source: &str) -> String {
    let raw = &source[node.byte_range()];
    if node.kind() == "string" {
        return super::verify::js_string(raw).unwrap_or_else(|| raw.to_string());
    }
    if raw.contains('\\') {
        // Escaped identifiers have the same Unicode escape grammar as
        // string literals. Surrogate pairs must decode as a single name.
        return super::verify::js_string(&format!(r#""{raw}""#)).unwrap_or_else(|| raw.to_string());
    }
    raw.to_string()
}

pub(super) fn function(kind: &str) -> bool {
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

pub(super) fn identifier(name: &str) -> bool {
    static IDENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[$_\p{ID_Start}][$\x{200c}\x{200d}\p{ID_Continue}]*$").unwrap()
    });
    IDENT.is_match(name)
}
pub(super) fn binding_identifier(name: &str) -> bool {
    identifier(name)
        && !matches!(
            name,
            "arguments"
                | "eval"
                | "await"
                | "break"
                | "case"
                | "catch"
                | "class"
                | "const"
                | "continue"
                | "debugger"
                | "default"
                | "delete"
                | "do"
                | "else"
                | "enum"
                | "export"
                | "extends"
                | "false"
                | "finally"
                | "for"
                | "function"
                | "if"
                | "implements"
                | "import"
                | "in"
                | "instanceof"
                | "interface"
                | "let"
                | "new"
                | "null"
                | "package"
                | "private"
                | "protected"
                | "public"
                | "return"
                | "static"
                | "super"
                | "switch"
                | "this"
                | "throw"
                | "true"
                | "try"
                | "typeof"
                | "var"
                | "void"
                | "while"
                | "with"
                | "yield"
        )
}

fn check_shape(root: Node<'_>) -> Result<()> {
    // Limit traversal cost independently of tree-sitter's parser budget.
    let mut walk = root.walk();
    let mut count = 0;
    loop {
        count += 1;
        ensure!(
            count <= 2_000_000 && walk.depth() < 512,
            "JavaScript nesting is too deep to check safely."
        );
        if !walk.goto_first_child() {
            while !walk.goto_next_sibling() {
                if !walk.goto_parent() {
                    return Ok(());
                }
            }
        }
    }
}

fn token(node: Node<'_>, kind: &str) -> bool {
    node.children(&mut node.walk())
        .any(|child| child.kind() == kind)
}

fn parents(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    std::iter::successors(node.parent(), |n| n.parent())
}

fn control(node: Node<'_>, source: &str) -> bool {
    let label = node.child_by_field_name("label").map(|n| name(n, source));
    let is_break = node.kind() == "break_statement";
    for ancestor in parents(node) {
        let kind = ancestor.kind();
        if function(kind) || kind == "class_static_block" {
            return false;
        }
        if let Some(label) = &label {
            if kind == "labeled_statement"
                && ancestor
                    .child_by_field_name("label")
                    .is_some_and(|id| name(id, source) == *label)
            {
                return true;
            }
        } else if matches!(
            kind,
            "for_statement" | "for_in_statement" | "while_statement" | "do_statement"
        ) || (is_break && kind == "switch_statement")
        {
            return true;
        }
    }
    false
}

fn owner(node: Node<'_>) -> Option<Node<'_>> {
    parents(node).find(|n| {
        function(n.kind())
            || matches!(
                n.kind(),
                "program" | "class_static_block" | "formal_parameters"
            )
    })
}

fn can_await(node: Node<'_>) -> bool {
    owner(node).is_some_and(|scope| scope.kind() == "program" || token(scope, "async"))
}

fn context(node: Node<'_>, source: &str) -> Result<()> {
    let target = match node.kind() {
        "assignment_expression" | "augmented_assignment_expression" => {
            node.child_by_field_name("left")
        }
        "update_expression" => node.child_by_field_name("argument"),
        "for_in_statement" if node.child_by_field_name("kind").is_none() => {
            node.child_by_field_name("left")
        }
        _ => None,
    };
    if let Some(target) = target {
        for id in pattern_ids(target) {
            let ident = name(id, source);
            ensure!(
                !matches!(ident.as_str(), "eval" | "arguments"),
                "Assigning to {ident} in strict mode"
            );
        }
    }
    match node.kind() {
        "import_statement" | "export_statement" => ensure!(
            node.parent().is_some_and(|p| p.kind() == "program"),
            "Imports and exports must be at the top level"
        ),
        "return_statement" => ensure!(
            owner(node).is_some_and(|scope| function(scope.kind())),
            "Invalid function context"
        ),
        "yield_expression" => ensure!(
            owner(node).is_some_and(|scope| token(scope, "*")),
            "Invalid function context"
        ),
        "await_expression" => ensure!(can_await(node), "Invalid function context"),
        "for_in_statement" if token(node, "await") => {
            ensure!(can_await(node) && token(node, "of"), "Unexpected token");
        }
        "binary_expression" if token(node, "??") => {
            // Parentheses introduce their own node. Only a directly adjacent
            // logical expression violates the coalescing grammar.
            for adjacent in [
                node.parent(),
                node.child_by_field_name("left"),
                node.child_by_field_name("right"),
            ]
            .into_iter()
            .flatten()
            .filter(|n| n.kind() == "binary_expression")
            {
                ensure!(
                    !token(adjacent, "||") && !token(adjacent, "&&"),
                    "Logical expressions and coalesce expressions cannot be mixed. Wrap either by parentheses"
                );
            }
        }
        "break_statement" | "continue_statement" => {
            ensure!(control(node, source), "Invalid control flow statement")
        }
        "with_statement" => bail!("'with' in strict mode"),
        "unary_expression"
            if token(node, "delete")
                && node
                    .child_by_field_name("argument")
                    .is_some_and(|n| n.kind() == "identifier") =>
        {
            bail!("Deleting local variable in strict mode")
        }
        "variable_declarator"
            if node
                .parent()
                .and_then(|p| p.child_by_field_name("kind"))
                .is_some_and(|kind| kind.kind() == "const")
                && node.child_by_field_name("value").is_none() =>
        {
            bail!("Missing initializer in const declaration")
        }
        "number" => {
            let raw = source[node.byte_range()].as_bytes();
            ensure!(
                raw.first() != Some(&b'0') || !raw.get(1).is_some_and(u8::is_ascii_digit),
                "Legacy number literal in strict mode"
            );
        }
        kind if kind.starts_with("jsx_") || kind == "decorator" => bail!("Unexpected token"),
        _ => (),
    }
    Ok(())
}

pub(super) fn pattern_ids(pattern: Node<'_>) -> Vec<Node<'_>> {
    let mut names = vec![];
    let mut stack = vec![pattern];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => names.push(node),
            "array_pattern"
            | "object_pattern"
            | "formal_parameters"
            | "rest_pattern"
            | "parenthesized_expression" => stack.extend(children(node)),
            "assignment_pattern" | "object_assignment_pattern" => {
                stack.extend(node.child_by_field_name("left"))
            }
            "pair_pattern" => stack.extend(node.child_by_field_name("value")),
            _ => (),
        }
    }
    names
}

fn binding_scope(node: Node<'_>, var: bool) -> Option<Node<'_>> {
    parents(node).find(|p| {
        function(p.kind())
            || matches!(p.kind(), "program" | "class_static_block")
            || (!var
                && matches!(
                    p.kind(),
                    "statement_block"
                        | "switch_body"
                        | "for_statement"
                        | "for_in_statement"
                        | "catch_clause"
                ))
    })
}

#[derive(Default)]
struct Module<'tree> {
    // Each binding records whether another var declaration can reuse it.
    declarations: HashMap<usize, HashMap<String, bool>>,
    // Hoisted declarations must be checked against lexical bindings that can
    // appear later in an enclosing block. Keep only the original syntax nodes.
    vars: Vec<(Node<'tree>, Node<'tree>)>,
    exports: HashSet<String>,
    local_exports: HashSet<String>,
}

impl<'tree> Module<'tree> {
    fn export(&mut self, ident: String) -> Result<()> {
        ensure!(self.exports.insert(ident), "Duplicate export");
        Ok(())
    }

    fn bind(&mut self, scope: Node<'_>, ident: String, var: bool) -> Result<()> {
        ensure!(
            !matches!(ident.as_str(), "eval" | "arguments"),
            "Binding {ident} in strict mode"
        );
        ensure!(binding_identifier(&ident), "Invalid JavaScript binding");
        if !var
            && scope.kind() == "statement_block"
            && let Some(parent) = scope
                .parent()
                .filter(|n| function(n.kind()) || n.kind() == "catch_clause")
        {
            ensure!(
                !self
                    .declarations
                    .get(&parent.id())
                    .is_some_and(|set| set.contains_key(&ident)),
                "Identifier '{ident}' has already been declared"
            );
        }
        let entries = self.declarations.entry(scope.id()).or_default();
        ensure!(
            entries.get(&ident).is_none_or(|prior| *prior && var),
            "Identifier '{ident}' has already been declared"
        );
        entries.insert(ident, var);
        Ok(())
    }

    fn local(&mut self, decl: Node<'_>, pattern: Node<'_>, source: &str, var: bool) -> Result<()> {
        let Some(scope) = binding_scope(decl, var) else {
            bail!("Invalid declaration")
        };
        let exported = decl
            .parent()
            .is_some_and(|p| p.kind() == "export_statement" && !token(p, "default"));
        for ident in pattern_ids(pattern).into_iter().map(|n| name(n, source)) {
            if exported {
                self.export(ident.clone())?;
            }
            if var {
                for block in parents(decl).take_while(|block| *block != scope) {
                    // The single identifier form of a catch parameter permits
                    // a var redeclaration. Destructured catch bindings do not.
                    if block.kind() == "catch_clause"
                        && block
                            .child_by_field_name("parameter")
                            .is_some_and(|parameter| parameter.kind() == "identifier")
                    {
                        continue;
                    }
                    ensure!(
                        !self
                            .declarations
                            .get(&block.id())
                            .is_some_and(|set| set.contains_key(&ident)),
                        "Identifier '{ident}' has already been declared"
                    );
                }
            }
            self.bind(scope, ident, var)?;
        }
        Ok(())
    }

    fn parameters(&mut self, node: Node<'_>, pattern: Node<'_>, source: &str) -> Result<()> {
        let mut seen = HashSet::new();
        for ident in pattern_ids(pattern).into_iter().map(|n| name(n, source)) {
            ensure!(seen.insert(ident.clone()), "Duplicate parameter");
            self.bind(node, ident, true)?;
        }
        Ok(())
    }

    fn inspect(&mut self, root: Node<'tree>, node: Node<'tree>, source: &str) -> Result<()> {
        let field = |k: &str| node.child_by_field_name(k);
        match node.kind() {
            "import_clause" | "namespace_import" | "import_specifier" => {
                let local = if node.kind() == "import_specifier" {
                    field("alias").or_else(|| field("name"))
                } else {
                    children(node).find(|n| n.kind() == "identifier")
                };
                if let Some(local) = local {
                    ensure!(local.kind() == "identifier", "Invalid import binding");
                    self.bind(root, name(local, source), false)?;
                }
            }
            "export_statement" => {
                if token(node, "default") {
                    self.export("default".into())?;
                }
                if let Some(namespace) = children(node).find(|n| n.kind() == "namespace_export")
                    && let Some(id) = children(namespace).next()
                {
                    self.export(name(id, source))?;
                }
            }
            "export_specifier" => {
                if let Some(local) = field("name") {
                    self.export(name(field("alias").unwrap_or(local), source))?;
                    if parents(node)
                        .find(|n| n.kind() == "export_statement")
                        .is_some_and(|p| p.child_by_field_name("source").is_none())
                    {
                        self.local_exports.insert(name(local, source));
                    }
                }
            }
            "variable_declarator" => {
                if let (Some(decl), Some(pattern)) = (node.parent(), field("name")) {
                    if decl.kind() == "variable_declaration" {
                        self.vars.push((decl, pattern));
                    } else {
                        self.local(decl, pattern, source, false)?;
                    }
                }
            }
            "for_in_statement" => {
                if let (Some(kind), Some(left)) = (field("kind"), field("left")) {
                    if kind.kind() == "var" {
                        self.vars.push((node, left));
                    } else {
                        for ident in pattern_ids(left).into_iter().map(|n| name(n, source)) {
                            self.bind(node, ident, false)?;
                        }
                    }
                }
            }
            "catch_clause" => {
                if let Some(pattern) = field("parameter") {
                    self.parameters(node, pattern, source)?;
                }
            }
            "class_declaration" => {
                if let Some(id) = field("name") {
                    self.local(node, id, source, false)?;
                }
            }
            k if function(k) => {
                if let Some(id) = field("name")
                    && k != "method_definition"
                {
                    if k.ends_with("declaration") {
                        let hoisted = node
                            .parent()
                            .filter(|body| body.kind() == "statement_block")
                            .and_then(|body| body.parent())
                            .is_some_and(|owner| {
                                function(owner.kind()) || owner.kind() == "class_static_block"
                            });
                        self.local(node, id, source, hoisted)?;
                    } else {
                        ensure!(
                            binding_identifier(&name(id, source)),
                            "Invalid function expression name"
                        );
                    }
                }
                if let Some(pattern) = field("parameters").or_else(|| field("parameter")) {
                    self.parameters(node, pattern, source)?;
                }
            }
            _ => (),
        }
        Ok(())
    }
}

fn validate_module(root: Node<'_>, source: &str) -> Result<()> {
    let mut module = Module::default();
    for node in nodes(root) {
        context(node, source)?;
        module.inspect(root, node, source)?;
    }
    for (decl, pattern) in std::mem::take(&mut module.vars) {
        module.local(decl, pattern, source, true)?;
    }
    let bindings = module.declarations.get(&root.id());
    ensure!(
        module
            .local_exports
            .iter()
            .all(|id| bindings.is_some_and(|b| b.contains_key(id))),
        "Export is not defined"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalescing_and_logical_operators_require_an_explicit_group() {
        for expression in ["a ?? b || c", "a || b ?? c", "a ?? b && c", "a && b ?? c"] {
            let source = format!("export function read(a,b,c){{ return {expression}; }}");
            let error = parse(&source).unwrap_err();
            assert_eq!(
                error.to_string(),
                "Logical expressions and coalesce expressions cannot be mixed. Wrap either by parentheses",
                "{source}"
            );
        }
        for expression in [
            "(a ?? b) || c",
            "a || (b ?? c)",
            "a ?? (b && c)",
            "(a && b) ?? c",
            "a ?? b ?? c",
            "a && b || c",
            "a ?? b | c",
            "a ? b ?? c : b || c",
        ] {
            let source = format!("export function read(a,b,c){{ return {expression}; }}");
            assert!(valid(&source), "Rejected {source}");
        }
    }

    #[test]
    fn for_await_requires_an_async_owner_or_module_and_an_of_loop() {
        for source in [
            "export function read(rows){ for await (const row of rows) {} }",
            "async function outer(){ function inner(){ for await (item of items) {} } }",
            "async function read(rows){ for await (const row in rows) {} }",
            "class Reader { static { for await (const row of rows) {} } }",
        ] {
            assert!(!valid(source), "Accepted {source}");
        }
        for source in [
            "export async function read(rows){ for await (const row of rows) {} }",
            "const read = async rows => { for await (let row of rows) {} };",
            "for await (const row of rows) {}",
            "function read(rows){ for (const row of rows) {} }",
        ] {
            assert!(valid(source), "Rejected {source}");
        }
    }

    #[test]
    fn var_declarations_conflict_with_every_enclosing_lexical_scope_in_either_order() {
        for body in [
            "let x=0; var x=1; return x;",
            "var x=1; let x=0; return x;",
            "{const x=1; if (ready) {var x;}}",
            "{{var x;} let x;}",
            "for (let x=0; x<2; x++) {var x;}",
            "let x; for (var x of values) {}",
            "try {} catch ({x}) { var x; }",
        ] {
            let source = format!("export function read(){{ {body} }}");
            let error = parse(&source).unwrap_err();
            assert_eq!(
                error.to_string(),
                "Identifier 'x' has already been declared",
                "{source}"
            );
        }
        for body in [
            "var x; {let x;}",
            "{let x;} var x;",
            "let x; function inner(){var x;}",
            "var x; if (ready) {var x;}",
            "var x; function x() {}",
            "try {} catch (x) { var x; }",
            "{let x;} {var x;}",
        ] {
            let source = format!("export function read(){{ {body} }}");
            assert!(valid(&source), "Rejected {source}");
        }
    }

    #[test]
    fn strict_assignment_checks_include_patterns_and_updates_but_allow_properties() {
        for (target, body) in [
            ("eval", "eval = 3;"),
            ("eval", r"\u0065val += 1;"),
            ("eval", "++eval;"),
            ("arguments", "(arguments) = [];"),
            ("arguments", "({ x: arguments } = data);"),
            ("eval", "[eval] = data;"),
            ("eval", "for (eval of values) {}"),
        ] {
            let source = format!("export function read(){{ {body} }}");
            let error = parse(&source).unwrap_err();
            assert_eq!(
                error.to_string(),
                format!("Assigning to {target} in strict mode"),
                "{source}"
            );
        }
        assert!(valid(
            "export function read(obj) { obj.eval = 3; arguments[0]++; obj[eval] = 4; }"
        ));
    }

    #[test]
    fn rejects_fragments_and_inconsistent_modules() {
        for src in [
            "return false;",
            "if (x) { return x; }",
            "continue;",
            "break;",
            "const button = <Button />;",
            "export function f(a, a) {}",
            "function nested(){ import * as x from 'y'; }",
            "export function f(){ await work(); }",
            "let n = 01;",
            "const n;",
            "with (obj) { x = 1; }",
            "let eval=1;",
            "export { missing };",
            "export const x = 1; export { x };",
            "let x=1; let x=2;",
            "import { x } from 'lib'; const x=1;",
            "function f(a) { const a=0; }",
            "export function f() {} export function f() {}",
        ] {
            assert!(!valid(src), "Accepted {src}");
        }
    }
    #[test]
    fn escaped_bindings_reserve_their_decoded_names() {
        let text = r#"import * as \u0044emo from "Panel\uD83D\uDCA1";"#;
        let tree = parse(text).unwrap();
        let names = nodes(tree.root_node())
            .filter(|n| matches!(n.kind(), "identifier" | "string"))
            .map(|n| name(n, text))
            .collect::<Vec<_>>();
        assert_eq!(names, ["Demo", "Panel💡"]);
        assert!(!valid(r#"const \u0044emo = 1; function Demo() {}"#));
    }

    #[test]
    fn accepts_complete_javascript_modules() {
        for src in [
            "export async function f(){ await work(); return 1; }",
            "function* f(){ yield 1; } export {f as x};",
            "export { x } from 'lib';",
            "export * as helpers from 'lib';",
            "import d, { x as y } from 'lib'; export { d,y };",
            "import * as helpers from 'lib'; export {helpers};",
            "for(const x of xs){ if (x) continue; else break; }",
            "function f(x) { var x = 3; return x; }",
            "export const fn = ({ n: x = 2 }) => x;",
            "const result = await import('Shared');",
            "export default async function f(){ try { return await g(); } catch(e) { return e; } }",
            "var n=1;var n=2;export {n};",
            "export class Demo { async run(x) { return await x; } }",
        ] {
            assert!(valid(src), "Rejected {src}: {:?}", parse(src).err());
        }
    }
}
