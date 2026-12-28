//! Error-tolerant JavaScript analysis. All ranges exposed to the UI are byte
//! positions in the visible source, never in the generated function wrapper.
use super::{facts::Kind, *};
use std::collections::BTreeSet;
use std::ops::{ControlFlow, Range};
use tree_sitter::{Node, ParseOptions, Parser, Tree};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Style {
    Comment,
    String,
    Number,
    Keyword,
    Member,
    Api,
}
pub(super) struct Reference {
    pub kind: Kind,
    pub name: String,
    pub range: Range<usize>,
}

#[derive(Default)]
pub(super) struct Analysis {
    pub spans: Vec<(Range<usize>, Style)>,
    pub issues: Vec<(Range<usize>, String)>,
    pub references: Vec<Reference>,
    pub signatures: Vec<(Range<usize>, String)>,
    pub aliases: BTreeMap<String, String>,
    pub locals: BTreeSet<String>,
    pub limited: bool,
}

fn parse(source: &str) -> Option<Tree> {
    if source.len() > 128 * 1024 || source.contains('\0') {
        return None;
    }
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_javascript::LANGUAGE.into())
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(55);
    let mut check = |_: &tree_sitter::ParseState| {
        if Instant::now() < deadline {
            ControlFlow::Continue(())
        } else {
            ControlFlow::Break(())
        }
    };
    parser.parse_with_options(
        &mut |offset, _| source.as_bytes().get(offset..).unwrap_or_default(),
        None,
        Some(ParseOptions::new().progress_callback(&mut check)),
    )
}

pub(super) fn exports(source: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(tree) = parse(source) else {
        return out;
    };
    let root = tree.root_node();
    if root.has_error() {
        return out;
    }
    for node in root.named_children(&mut root.walk()) {
        if node.kind() == "export_statement"
            && let Some(decl) = node.child_by_field_name("declaration")
            && decl.kind() == "function_declaration"
            && let Some(name) = decl.child_by_field_name("name")
            && let Some(params) = decl.child_by_field_name("parameters")
        {
            out.insert(
                module_name(name, source),
                source[params.byte_range()].into(),
            );
        }
    }
    out
}

fn alias(node: Node<'_>, source: &str) -> Option<(String, String)> {
    let module = node.child_by_field_name("source")?;
    let clause = node.named_child(0)?;
    let ns = clause.named_child(0)?;
    (ns.kind() == "namespace_import").then(|| {
        Some((
            module_name(ns.named_child(0)?, source),
            module_name(module, source),
        ))
    })?
}

pub(super) fn aliases(source: &str) -> BTreeMap<String, String> {
    let Some(tree) = parse(source) else {
        return BTreeMap::new();
    };
    let root = tree.root_node();
    root.named_children(&mut root.walk())
        .filter(|n| n.kind() == "import_statement")
        .filter_map(|n| alias(n, source))
        .collect()
}

pub(super) fn call(path: &str) -> Option<(&'static str, Option<Kind>)> {
    let name = path.strip_prefix("HMIRuntime.").unwrap_or(path);
    Some(match name {
        "Tags" | "Tags.Item" => ("Tags(name)", Some(Kind::Tag)),
        "Tags.CreateTagSet" => ("Tags.CreateTagSet(names)", Some(Kind::Tag)),
        "Tags.SysFct.SetTagValue" => ("Tags.SysFct.SetTagValue(tag, value)", Some(Kind::Tag)),
        "UI.SysFct.ChangeScreen" => ("UI.SysFct.ChangeScreen(screen, path)", Some(Kind::Screen)),
        "UI.SysFct.OpenScreenInPopup" => (
            "UI.SysFct.OpenScreenInPopup(instance, screen, ...)",
            Some(Kind::Screen),
        ),
        "Screen.Items" | "Screen.Items.Item" => ("Screen.Items(name)", Some(Kind::Item)),
        "Trace" if path == "HMIRuntime.Trace" => ("HMIRuntime.Trace(message)", None),
        _ => return None,
    })
}

pub(super) fn root(path: &str) -> &str {
    path.split('.').next().unwrap_or_default()
}

fn token(kind: &str, raw: &str) -> Option<Style> {
    Some(match kind {
        "comment" | "hash_bang_line" => Style::Comment,
        "string" | "string_fragment" | "regex" | "escape_sequence" => Style::String,
        "number" | "true" | "false" | "null" | "undefined" => Style::Number,
        "const" | "let" | "var" | "function" | "class" | "async" | "await" | "yield" | "if"
        | "else" | "new" | "switch" | "case" | "default" | "break" | "continue" | "do"
        | "while" | "for" | "of" | "in" | "return" | "try" | "catch" | "finally" | "throw"
        | "typeof" | "instanceof" | "this" | "delete" | "import" | "as" | "export" | "from" => {
            Style::Keyword
        }
        "property_identifier" => Style::Member,
        "identifier"
            if matches!(
                raw,
                "Tags" | "Screen" | "HMIRuntime" | "UI" | "item" | "triggerDataSet"
            ) =>
        {
            Style::Api
        }
        _ => return None,
    })
}

impl Analysis {
    pub fn read(source: &str, params: Option<&str>) -> Self {
        let mut out = Self::default();
        let prefix = params.map_or(String::new(), |p| format!("function __handler({p}) {{\n"));
        let wrapped = if params.is_some() {
            format!("{prefix}{source}\n}}")
        } else {
            source.into()
        };
        let Some(tree) = parse(&wrapped) else {
            out.limited = true;
            return out;
        };
        let pos = |n: usize| n.saturating_sub(prefix.len()).min(source.len());
        let range = |n: Node<'_>| pos(n.start_byte())..pos(n.end_byte());
        let mut cursor = tree.walk();
        let mut refs = vec![];
        let mut count = 0;
        'nodes: loop {
            count += 1;
            if count > 40_000 {
                out.limited = true;
                break;
            }
            let node = cursor.node();
            let kind = node.kind();
            let span = range(node);
            if (node.is_missing() || node.is_error()) && out.issues.len() < 20 {
                let message = if node.is_missing() {
                    format!("Expected {kind}")
                } else {
                    "Unexpected or incomplete syntax".into()
                };
                out.issues.push((span.clone(), message));
            }
            let mut descend = true;
            if !span.is_empty() {
                let raw = &source[span.clone()];
                if !node.has_error()
                    && let Some(style) = token(kind, raw)
                {
                    out.spans.push((span.clone(), style));
                    descend = false;
                }
                let declared = match kind {
                    "variable_declarator"
                    | "function_declaration"
                    | "class_declaration"
                    | "function_expression" => node.child_by_field_name("name"),
                    "import_specifier" => node
                        .child_by_field_name("alias")
                        .or_else(|| node.child_by_field_name("name")),
                    "catch_clause" | "arrow_function" => node.child_by_field_name("parameter"),
                    "identifier"
                        if node.parent().is_some_and(|p| {
                            matches!(
                                p.kind(),
                                "formal_parameters" | "import_clause" | "namespace_import"
                            )
                        }) =>
                    {
                        Some(node)
                    }
                    _ => None,
                };
                if let Some(name) =
                    declared.filter(|n| n.kind() == "identifier" && !range(*n).is_empty())
                {
                    out.locals.insert(module_name(name, &wrapped));
                }
                let mut reference = |n: Node<'_>, kind: Kind, host: &str| {
                    if n.kind() == "string" && !n.has_error() && !range(n).is_empty() {
                        refs.push((
                            host.to_owned(),
                            Reference {
                                kind,
                                name: module_name(n, &wrapped),
                                range: range(n),
                            },
                        ));
                    }
                };
                if kind == "import_statement" {
                    if let Some((id, name)) = alias(node, &wrapped) {
                        out.aliases.insert(id, name);
                    }
                    if let Some(spec) = node.child_by_field_name("source") {
                        reference(spec, Kind::Module, "");
                    }
                } else if kind == "call_expression"
                    && let Some(function) = node.child_by_field_name("function")
                    && let Some(args) = node.child_by_field_name("arguments")
                    && function.end_byte() - function.start_byte() < 128
                {
                    let path = &wrapped[function.byte_range()];
                    if let Some((_, Some(kind))) = call(path)
                        && let Some(arg) = args
                            .named_children(&mut args.walk())
                            .filter(|n| n.kind() != "comment")
                            .nth(usize::from(path.ends_with("OpenScreenInPopup")))
                    {
                        if path.ends_with("CreateTagSet") && arg.kind() == "array" {
                            for n in arg.named_children(&mut arg.walk()) {
                                reference(n, kind, root(path));
                            }
                        } else {
                            reference(arg, kind, root(path));
                        }
                    }
                    out.signatures.push((range(args), path.into()));
                }
            }
            if descend && cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break 'nodes;
                }
            }
        }
        // If a script shadows a host identifier, be conservative throughout
        // this draft instead of attributing calls to the wrong HMI resource.
        out.references = refs
            .into_iter()
            .filter(|(host, _)| !out.locals.contains(host))
            .map(|(_, r)| r)
            .collect();
        out
    }

    pub fn token_at(&self, cursor: usize) -> Option<Style> {
        self.spans
            .iter()
            .find(|(span, _)| span.start < cursor && cursor <= span.end)
            .map(|(_, style)| *style)
    }
}
