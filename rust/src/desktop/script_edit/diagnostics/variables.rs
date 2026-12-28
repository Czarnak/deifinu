//! Local checks use the editor's existing lexical index. A declaration's
//! visible byte offset identifies it even when a nested scope reuses a name.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

fn local(name: Node<'_>) -> bool {
    let Some(parent) = name.parent() else {
        return false;
    };
    match parent.kind() {
        "variable_declarator" => {
            parent.child_by_field_name("name") == Some(name)
                && parent
                    .parent()
                    .and_then(|d| d.parent())
                    .is_none_or(|p| p.kind() != "export_statement")
        }
        "formal_parameters" => true,
        "arrow_function" => parent.child_by_field_name("parameter") == Some(name),
        _ => false,
    }
}

// Limit temporal-dead-zone warnings to eagerly evaluated uses in the
// declaration's own statement list. In particular, closures and class fields
// can run long after the declaration even if they precede it in the source.
fn premature(reference: Node<'_>, name: Node<'_>, source: &str) -> bool {
    let Some(declarator) = name.parent().filter(|n| n.kind() == "variable_declarator") else {
        return false;
    };
    let Some(block) = declarator
        .parent()
        .filter(|n| n.kind() == "lexical_declaration")
        .and_then(|n| n.parent())
        .filter(|n| matches!(n.kind(), "program" | "statement_block"))
    else {
        return false;
    };
    if reference.start_byte() >= declarator.end_byte() {
        return false;
    }
    let mut node = reference;
    while let Some(parent) = node.parent() {
        if parent == block {
            return true;
        }
        match parent.kind() {
            "expression_statement"
            | "return_statement"
            | "throw_statement"
            | "parenthesized_expression"
            | "variable_declarator"
            | "variable_declaration"
            | "lexical_declaration"
            | "update_expression"
            | "assignment_expression"
            | "unary_expression"
            | "arguments"
            | "object"
            | "pair"
            | "array"
            | "template_substitution"
            | "template_string" => {}
            // Optional chaining can short-circuit an outer call/index even
            // when the optional token belongs to an inner member expression.
            "call_expression" | "member_expression" | "subscript_expression"
                if parent.byte_range().len() <= 1024
                    && !source[parent.byte_range()].contains("?.") => {}
            "binary_expression"
                if parent
                    .child_by_field_name("operator")
                    .is_some_and(|op| !matches!(op.kind(), "&&" | "||" | "??")) => {}
            _ => return false,
        }
        node = parent;
    }
    false
}

impl Checker<'_> {
    fn duplicate_keys(&mut self, object: Node<'_>) {
        let mut keys = BTreeSet::new();
        for property in object.named_children(&mut object.walk()) {
            if self.out.limited {
                return;
            }
            // Ignore dynamic keys, spreads and accessors. Getter/setter pairs
            // deliberately share one property name.
            let key = match property.kind() {
                "pair" => property.child_by_field_name("key"),
                "shorthand_property_identifier" => Some(property),
                _ => None,
            };
            let Some(key) = key.filter(|n| n.byte_range().len() <= 1024) else {
                continue;
            };
            let text = match key.kind() {
                "property_identifier" | "shorthand_property_identifier" | "string" => {
                    module_name(key, self.wrapped)
                }
                "number" => {
                    let raw = &self.wrapped[key.byte_range()];
                    if !raw.bytes().all(|b| b.is_ascii_digit())
                        || raw.len() > 15
                        || raw.len() > 1 && raw.starts_with('0')
                    {
                        continue;
                    }
                    raw.to_owned()
                }
                _ => continue,
            };
            if text != "__proto__" && !keys.insert(text) {
                self.advise(
                    "js.duplicate",
                    self.span(key),
                    "This key replaces an earlier property of the same object.",
                );
            }
        }
    }

    // Only check an adjacent, unambiguous JSDoc primitive annotation and a
    // literal initializer. JavaScript variables need not retain inferred types.
    fn primitive_annotation(&mut self, name: Node<'_>) {
        let Some(declarator) = name.parent().filter(|n| n.kind() == "variable_declarator") else {
            return;
        };
        let Some(declaration) = declarator.parent().filter(|n| n.named_child_count() == 1) else {
            return;
        };
        let Some(comment) = declaration
            .prev_named_sibling()
            .filter(|n| n.kind() == "comment")
        else {
            return;
        };
        let Some(ty) = self.wrapped[comment.byte_range()]
            .strip_prefix("/**")
            .and_then(|s| s.strip_suffix("*/"))
            .and_then(|s| s.trim().strip_prefix("@type"))
            .and_then(|s| s.trim().strip_prefix('{'))
            .and_then(|s| s.strip_suffix('}'))
            .map(str::trim)
            .filter(|s| matches!(*s, "boolean" | "number" | "string"))
        else {
            return;
        };
        let Some(value) = declarator.child_by_field_name("value") else {
            return;
        };
        let actual = match value.kind() {
            "number" if !self.wrapped[value.byte_range()].ends_with('n') => "number",
            "string" | "template_string" => "string",
            "true" | "false" => "boolean",
            _ => return,
        };
        if actual != ty {
            self.advise(
                "js.type",
                self.span(value),
                format!("The declared type is {ty}, but this value is a {actual}."),
            );
        }
    }

    pub(super) fn variables(&mut self, root: Node<'_>) {
        let mut locals = BTreeMap::new();
        let mut uses = BTreeMap::<usize, Vec<Node<'_>>>::new();
        let mut unknown_updates = Vec::new();
        let mut dynamic = false;
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            if self.out.limited {
                return;
            }
            let span = self.span(node);
            if span.is_empty() {
                continue;
            }
            stack.extend(node.named_children(&mut node.walk()));
            match node.kind() {
                "object" => self.duplicate_keys(node),
                "with_statement" => dynamic = true,
                "identifier"
                | "shorthand_property_identifier"
                | "shorthand_property_identifier_pattern" => {
                    let name = module_name(node, self.wrapped);
                    if name == "eval" {
                        dynamic = true;
                    }
                    if let Some(binding) = self.analysis.bindings.get(&name, span.start) {
                        let Some(declaration) = &binding.declaration else {
                            continue;
                        };
                        if *declaration != span {
                            uses.entry(declaration.start).or_default().push(node);
                        } else if local(node) {
                            self.primitive_annotation(node);
                            locals.insert(span.start, (node, name));
                        }
                    } else if node
                        .parent()
                        .is_some_and(|p| p.kind() == "update_expression")
                        && !self.facts.aliases.contains_key(&name)
                    {
                        unknown_updates.push((span, name));
                    }
                }
                _ => {}
            }
        }
        // Direct eval and with can use names absent from the syntax tree.
        if dynamic {
            return;
        }
        let mut budget = 25_000usize;
        for (start, (node, name)) in locals {
            if self.out.limited {
                return;
            }
            if self
                .analysis
                .symbols
                .get(&name)
                .is_some_and(|v| v.len() > 1)
                && self
                    .analysis
                    .bindings
                    .visible(start)
                    .take_while(|_| {
                        budget = budget.saturating_sub(1);
                        budget > 0
                    })
                    .filter(|id| *id == name)
                    .nth(1)
                    .is_some()
            {
                self.advise(
                    "quality.shadow",
                    self.span(node),
                    "This declaration hides a name from an outer scope.",
                );
            }
            if let Some(references) = uses.get(&start) {
                for &reference in references {
                    if premature(reference, node, self.wrapped) {
                        self.advise(
                            "js.initialization",
                            self.span(reference),
                            "This block-scoped name is used before initialization.",
                        );
                    }
                }
            } else if !name.starts_with('_') {
                self.advise(
                    "quality.unused",
                    self.span(node),
                    "This local declaration is never used.",
                );
            }
        }
        // Unknown host globals and imports cannot generally be disproven.
        // Warn only for a bare increment/decrement with a unique close local.
        for (span, name) in unknown_updates {
            if budget == 0 || self.out.limited {
                return;
            }
            if !name.starts_with(|c: char| c.is_ascii_lowercase())
                || matches!(
                    name.as_str(),
                    "arguments"
                        | "undefined"
                        | "globalThis"
                        | "window"
                        | "document"
                        | "console"
                        | "navigator"
                        | "localStorage"
                        | "sessionStorage"
                        | "fetch"
                        | "process"
                        | "require"
                        | "exports"
                        | "module"
                )
                || self.facts.clipped
            {
                continue;
            }
            let candidates = self.analysis.bindings.visible(span.start).take_while(|_| {
                budget = budget.saturating_sub(1);
                budget > 0
            });
            if let Some(candidate) = spelling(&name, candidates)
                && budget > 0
                && candidate.len() <= 128
            {
                self.advise(
                    "js.name",
                    span,
                    format!("No local declaration for this update. Did you mean {candidate}?"),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hits<'a>(source: &'a str, rule: &str) -> Vec<&'a str> {
        let scope = Scope::handler(None, "", "item, x", &Value::Null);
        let checked = Analysis::check(source, &scope, &Facts::default());
        assert!(
            !checked.limited && checked.issues.is_empty(),
            "{:?}",
            checked.issues
        );
        checked
            .review
            .advisories
            .iter()
            .filter(|f| f.rule == rule)
            .map(|f| &source[f.range.clone()])
            .collect()
    }

    #[test]
    fn lexical_reads_are_attached_to_the_correct_declaration() {
        let source = "let n = 1; { let n = 2; item.Text = String(n); }";
        assert_eq!(hits(source, "quality.shadow"), ["n"]);
        assert_eq!(hits(source, "quality.unused"), ["n"]);
        let source =
            "const caption = '温度'; const show = value => ({ caption, value }); return show(x);";
        assert!(hits(source, "quality.unused").is_empty());
        assert!(hits("{ let n; } { let n; }", "quality.shadow").is_empty());
        assert_eq!(
            hits(
                "function f(used, other) { return used; } f(x);",
                "quality.unused"
            ),
            ["other"]
        );
        assert!(hits("const n = 1; eval('n');", "quality.unused").is_empty());
        let module = Analysis::check(
            "export const n = 1; let v = 2; export { v };",
            &Scope::module("Module.hmi.yml"),
            &Facts::default(),
        );
        assert!(
            !module
                .review
                .advisories
                .iter()
                .any(|f| f.rule == "quality.unused")
        );
    }

    #[test]
    fn duplicate_data_keys_are_decoded_and_scoped_to_one_object() {
        let source = r#"const μ = 1; return { μ, "\u03bc":2, x:{x:1}, 12:3, "12":4 };"#;
        let mut keys = hits(source, "js.duplicate");
        keys.sort();
        assert_eq!(keys, [r#""12""#, r#""\u03bc""#]);
        assert!(
            hits(
                "return { get a(){}, set a(v){}, [x]: 0, x:1 };",
                "js.duplicate"
            )
            .is_empty()
        );
    }

    #[test]
    fn direct_tdz_reads_do_not_cross_delayed_execution_or_hoisted_var() {
        assert_eq!(
            hits("let copy = count; let count = 1;", "js.initialization"),
            ["count"]
        );
        assert_eq!(hits("const x1 = x1 + 1;", "js.initialization"), ["x1"]);
        assert_eq!(
            hits(
                "const n = 1; { item.Left = n; let n = 2; }",
                "js.initialization"
            ),
            ["n"]
        );
        for source in [
            "let copy = count; var count = 1;",
            "const callback = () => n; const n = 2; return callback();",
            "class Later { field = n; } let n = 1;",
            "let value = false && n; let n = 1;",
            "const a = null; a?.(n); let n = 1;",
            "const a = null; a?.method(n); let n = 1;",
            "let a = true; a ||= n; let n = 1;",
            "const a = 1, b = a;",
        ] {
            assert!(hits(source, "js.initialization").is_empty(), "{source}");
        }
    }

    #[test]
    fn primitive_contracts_and_bare_update_typos_are_narrow() {
        assert_eq!(
            hits("/** @type {number} */ const n = false;", "js.type"),
            ["false"]
        );
        for source in [
            "/** @type {number} */ const n = 1;",
            "/** @type {string|number} */ let n = 1;",
            "let n = 2; n = 'ok';",
        ] {
            assert!(hits(source, "js.type").is_empty());
        }
        assert_eq!(hits("const count = 2; countt++;", "js.name"), ["countt"]);
        for source in [
            "let count=1; obj.countt++;",
            "let count=1; typeof countt;",
            "let count=1; countt++; let countt=0;",
        ] {
            assert!(hits(source, "js.name").is_empty());
        }
    }
}
