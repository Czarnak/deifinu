//! JavaScript names and lexical scopes used by the static module refactor.
//! Track binding identifiers separately from references, including destructured
//! parameters. No engineering source is executed during inspection.
use crate::edits::js::{children, function, name, nodes};
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

fn owner(node: Node<'_>, var: bool) -> Option<Node<'_>> {
    let mut current = node.parent();
    while let Some(scope) = current {
        let kind = scope.kind();
        if function(kind) {
            return if var {
                scope.child_by_field_name("body")
            } else {
                Some(scope)
            };
        }
        if matches!(kind, "program" | "class_static_block")
            || (!var
                && matches!(
                    kind,
                    "statement_block"
                        | "catch_clause"
                        | "switch_statement"
                        | "for_statement"
                        | "for_in_statement"
                        | "class"
                        | "class_declaration"
                ))
        {
            return Some(scope);
        }
        current = scope.parent();
    }
    None
}

#[derive(Default)]
pub(super) struct Scopes {
    names: HashMap<usize, HashSet<String>>,
    declarations: HashSet<usize>,
}

impl Scopes {
    fn bind(&mut self, scope: Option<Node<'_>>, pattern: Option<Node<'_>>, source: &str) {
        let (Some(scope), Some(pattern)) = (scope, pattern) else {
            return;
        };
        for n in crate::edits::js::pattern_ids(pattern) {
            self.names
                .entry(scope.id())
                .or_default()
                .insert(name(n, source));
            self.declarations.insert(n.id());
        }
    }

    pub(super) fn collect(root: Node<'_>, source: &str) -> Self {
        let mut result = Self::default();
        for n in nodes(root) {
            let field = |key: &str| n.child_by_field_name(key);
            match n.kind() {
                "variable_declarator" => {
                    let var = n
                        .parent()
                        .is_some_and(|p| p.kind() == "variable_declaration");
                    result.bind(owner(n, var), field("name"), source);
                }
                "for_in_statement" => {
                    if let Some(kind) = field("kind") {
                        let scope = if kind.kind() == "var" {
                            owner(n, true)
                        } else {
                            Some(n)
                        };
                        result.bind(scope, field("left"), source);
                    }
                }
                k if function(k) => {
                    if k != "arrow_function" {
                        result
                            .names
                            .entry(n.id())
                            .or_default()
                            .insert("arguments".into());
                        if k != "method_definition" {
                            let scope = if k.ends_with("declaration") {
                                owner(n, false)
                            } else {
                                Some(n)
                            };
                            result.bind(scope, field("name"), source);
                        }
                    }
                    result.bind(
                        Some(n),
                        field("parameters").or_else(|| field("parameter")),
                        source,
                    );
                }
                "catch_clause" => result.bind(Some(n), field("parameter"), source),
                "class_declaration" | "class" => {
                    result.bind(Some(n), field("name"), source);
                    if n.kind() == "class_declaration" {
                        result.bind(owner(n, false), field("name"), source);
                    }
                }
                "namespace_import" | "import_clause" => result.bind(
                    Some(root),
                    children(n).find(|c| c.kind() == "identifier"),
                    source,
                ),
                "import_specifier" => {
                    result.bind(Some(root), field("alias").or_else(|| field("name")), source)
                }
                _ => (),
            }
        }
        result
    }

    pub(super) fn contains(&self, scope: Node<'_>, ident: &str) -> bool {
        self.names
            .get(&scope.id())
            .is_some_and(|set| set.contains(ident))
    }
    pub(super) fn shadowed(&self, node: Node<'_>, ident: &str) -> bool {
        let mut child = node;
        while let Some(parent) = child.parent() {
            if parent.kind() == "program" {
                return false;
            }
            if self.contains(parent, ident) {
                let except = match parent.kind() {
                    "for_in_statement" => parent.child_by_field_name("right"),
                    "switch_statement" => parent.child_by_field_name("value"),
                    _ => None,
                };
                if except != Some(child) {
                    return true;
                }
            }
            child = parent;
        }
        false
    }

    pub(super) fn reference(&self, node: Node<'_>) -> bool {
        matches!(
            node.kind(),
            "identifier"
                | "shorthand_property_identifier"
                | "shorthand_property_identifier_pattern"
        ) && !self.declarations.contains(&node.id())
            && !node.parent().is_some_and(|p| {
                matches!(
                    p.kind(),
                    "export_specifier"
                        | "import_specifier"
                        | "namespace_export"
                        | "namespace_import"
                        | "import_clause"
                )
            })
    }
}
