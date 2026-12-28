//! Static calls only. A computed argument, shadowed host, invalid module or
//! unsupported call is never given a link to a guessed project resource.
use super::index::*;
use deifinu::edits::{module_name, parse_module};
use std::collections::{BTreeMap, BTreeSet};
use tree_sitter::Node;

fn host(name: &str) -> Option<(Kind, usize)> {
    Some(match name.strip_prefix("HMIRuntime.").unwrap_or(name) {
        "Tags"
        | "Tags.Item"
        | "Tags.CreateTagSet"
        | "Tags.SysFct.SetTagValue"
        | "Tags.SysFct.InvertBitInTag"
        | "Tags.SysFct.SetBitInTag"
        | "Tags.SysFct.ResetBitInTag"
        | "Tags.SysFct.IncreaseTag"
        | "Tags.SysFct.DecreaseTag"
        | "Tags.SysFct.UpdateTag" => (Kind::Tag, 0),
        "UI.SysFct.ChangeScreen"
        | "UI.SysFct.ChangeScreenNext"
        | "UI.SysFct.ChangeScreenPrevious" => (Kind::Screen, 0),
        "UI.SysFct.OpenScreenInPopup" => (Kind::Screen, 1),
        "Screen.Items" | "Screen.Items.Item" | "UI.SysFct.SetFocusOnElement" => (Kind::Item, 0),
        "import" => (Kind::Script, 0),
        _ => return None,
    })
}

fn walk(root: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut cursor = root.walk();
    let mut done = false;
    std::iter::from_fn(move || {
        if done {
            return None;
        }
        let node = cursor.node();
        if !cursor.goto_first_child() {
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    done = true;
                    break;
                }
            }
        }
        Some(node)
    })
}

fn at(origin: &Source, node: Node<'_>, code: &str) -> Source {
    let excerpt = code[node.byte_range()]
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(240)
        .collect();
    Source {
        line: Some(node.start_position().row + 1),
        excerpt,
        ..origin.clone()
    }
}

fn path(node: Node<'_>, source: &str) -> Option<String> {
    match node.kind() {
        "identifier" | "property_identifier" | "import" => Some(module_name(node, source)),
        "member_expression" => {
            let left = path(node.child_by_field_name("object")?, source)?;
            let right = module_name(node.child_by_field_name("property")?, source);
            Some(format!("{left}.{right}"))
        }
        _ => None,
    }
}

fn qualify(module: &str, name: &str) -> String {
    if module.is_empty() {
        name.into()
    } else {
        format!("{module}.{name}")
    }
}

impl Index {
    pub fn module(&mut self, source: &Source, module: &str, code: &str) {
        self.parsed = self.parsed.saturating_add(code.len());
        if code.len() > 256 * 1024 || self.parsed > 4 * 1024 * 1024 {
            self.limited = true;
            return;
        }
        let Ok(tree) = parse_module(code) else {
            self.add(
                source,
                Kind::Script,
                Role::Uncertain,
                module,
                "Cannot parse JavaScript module",
            );
            return;
        };
        let root = tree.root_node();
        let mut aliases = BTreeMap::<String, String>::new();
        let mut shadow = BTreeSet::new();
        // Treat any local declaration of a host API as potentially shadowing
        // calls in this file. This is intentionally conservative across scopes.
        for n in walk(root) {
            if n.kind() == "import_statement"
                && let Some(literal) = n.child_by_field_name("source")
            {
                let name = module_name(literal, code);
                self.add(
                    &at(source, n, code),
                    Kind::Script,
                    Role::Use,
                    &name,
                    "Import",
                );
                for ns in walk(n).filter(|child| child.kind() == "namespace_import") {
                    if let Some(alias) = ns.named_child(0) {
                        aliases.insert(module_name(alias, code), name.clone());
                    }
                }
            }
            if matches!(
                n.kind(),
                "identifier" | "shorthand_property_identifier_pattern"
            ) && let Some(parent) = n.parent()
                && (matches!(
                    parent.kind(),
                    "formal_parameters"
                        | "object_pattern"
                        | "array_pattern"
                        | "import_clause"
                        | "import_specifier"
                        | "namespace_import"
                        | "rest_pattern"
                ) || ["name", "parameter", "left"]
                    .iter()
                    .any(|key| parent.child_by_field_name(key) == Some(n)))
            {
                shadow.insert(module_name(n, code));
            }
        }
        // Associate a handler with an item only when one placement owns it.
        for statement in root.named_children(&mut root.walk()) {
            let mut here = source.clone();
            if statement.kind() == "export_statement"
                && let Some(decl) = statement.child_by_field_name("declaration")
                && decl.kind() == "function_declaration"
                && let Some(id) = decl.child_by_field_name("name")
            {
                let name = qualify(module, &module_name(id, code));
                if let Some(screen) = source.screen
                    && let Some(Some(owner)) = self.handlers.get(&(screen, name.clone()))
                {
                    here.id = owner.id.clone();
                    here.object = owner.object.clone();
                }
                self.add(
                    &at(&here, statement, code),
                    Kind::Script,
                    Role::Definition,
                    &name,
                    "Exported function",
                );
            }
            for call in walk(statement).filter(|n| n.kind() == "call_expression") {
                let Some(function) = call.child_by_field_name("function") else {
                    continue;
                };
                if function.end_byte() - function.start_byte() > 1024 {
                    self.limited = true;
                    continue;
                }
                let Some(name) = path(function, code) else {
                    continue;
                };
                let origin = at(&here, call, code);
                if let Some((alias, member)) = name.split_once('.')
                    && let Some(module) = aliases.get(alias)
                {
                    self.add(
                        &origin,
                        Kind::Script,
                        Role::Use,
                        &qualify(module, member),
                        &name,
                    );
                    continue;
                }
                let Some((kind, index)) = host(&name) else {
                    continue;
                };
                let uncertain = shadow.contains(name.split('.').next().unwrap_or(""));
                let arg = call.child_by_field_name("arguments").and_then(|args| {
                    args.named_children(&mut args.walk())
                        .filter(|n| n.kind() != "comment")
                        .nth(index)
                });
                let Some(arg) = arg else {
                    self.add(&origin, kind, Role::Dynamic, "Computed target", &name);
                    continue;
                };
                let mut record = |arg: Node<'_>| {
                    let (role, value) = if uncertain {
                        (Role::Uncertain, code[arg.byte_range()].into())
                    } else if arg.kind() == "string" {
                        (Role::Use, module_name(arg, code))
                    } else {
                        (Role::Dynamic, code[arg.byte_range()].into())
                    };
                    let at_arg = Source {
                        line: Some(arg.start_position().row + 1),
                        ..origin.clone()
                    };
                    self.add(&at_arg, kind, role, &value, &name);
                };
                if name.ends_with("CreateTagSet") && arg.kind() == "array" {
                    for item in arg
                        .named_children(&mut arg.walk())
                        .filter(|n| n.kind() != "comment")
                    {
                        record(item);
                    }
                } else {
                    record(arg);
                }
            }
        }
    }
}
