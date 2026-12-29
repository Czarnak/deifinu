//! Error-tolerant JavaScript analysis. All ranges exposed to the UI are byte
//! positions in the visible source, never in the generated function wrapper.
use super::{facts::Kind, *};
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
    pub signatures: Vec<Call>,
    pub punctuation: Vec<(usize, u8)>,
    pub aliases: BTreeMap<String, String>,
    pub receivers: BTreeMap<usize, String>,
    pub symbols: BTreeMap<String, Vec<Range<usize>>>,
    pub bindings: lexical::Index,
    pub review: diagnostics::Review,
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
    // A module may export a locally declared function through an alias, even
    // above its declaration. Do not follow re-exports into other modules.
    let mut locals = BTreeMap::new();
    let mut aliases = Vec::new();
    for node in root.named_children(&mut root.walk()) {
        let export = node.kind() == "export_statement";
        if export
            && (node.child_by_field_name("source").is_some()
                || node
                    .children(&mut node.walk())
                    .any(|n| n.kind() == "default"))
        {
            continue;
        }
        let decl = if export {
            for clause in node
                .named_children(&mut node.walk())
                .filter(|n| n.kind() == "export_clause")
            {
                for specifier in clause.named_children(&mut clause.walk()) {
                    if let Some(local) = specifier.child_by_field_name("name") {
                        let alias = specifier.child_by_field_name("alias").unwrap_or(local);
                        aliases.push((module_name(local, source), module_name(alias, source)));
                    }
                }
            }
            node.child_by_field_name("declaration")
        } else {
            Some(node)
        };
        if let Some(decl) = decl
            && matches!(
                decl.kind(),
                "function_declaration" | "generator_function_declaration"
            )
            && let Some(name) = decl.child_by_field_name("name")
            && let Some(params) = decl.child_by_field_name("parameters")
        {
            let name = module_name(name, source);
            let signature = &source[params.byte_range()];
            locals.insert(name.clone(), signature);
            if export {
                out.insert(name, signature.into());
            }
        }
    }
    for (name, alias) in aliases {
        if let Some(params) = locals.get(&name) {
            out.insert(alias, (*params).into());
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
        "Tags" | "Tags.Item" | "TagSet.Item" | "TagSet.Add" | "TagSet.Remove" => {
            ("Tags(name)", Some(Kind::Tag))
        }
        "Tags.CreateTagSet" => ("Tags.CreateTagSet(names)", Some(Kind::Tag)),
        "Tags.SysFct.SetBitInTag"
        | "Tags.SysFct.ResetBitInTag"
        | "Tags.SysFct.InvertBitInTag"
        | "Tags.SysFct.IncreaseTag"
        | "Tags.SysFct.DecreaseTag" => ("Tag operation", Some(Kind::Tag)),
        "Tags.SysFct.SetTagValue" => ("Tags.SysFct.SetTagValue(tag, value)", Some(Kind::Tag)),
        "UI.SysFct.ChangeScreen" => ("UI.SysFct.ChangeScreen(screen, path)", Some(Kind::Screen)),
        "UI.SysFct.OpenScreenInPopup" => (
            "UI.SysFct.OpenScreenInPopup(instance, screen, ...)",
            Some(Kind::Screen),
        ),
        "Screen.Items" | "Screen.Items.Item" | "Screen.FindItem" => {
            ("Screen.Items(name)", Some(Kind::Item))
        }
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

pub(super) struct Call {
    pub arguments: Range<usize>,
    pub path: String,
    pub api: Option<String>,
    pub result: Option<lexical::Type>,
}

impl Analysis {
    #[cfg(test)]
    pub fn read(source: &str, params: Option<&str>) -> Self {
        Self::inspect(source, params, None)
    }
    pub fn check(source: &str, scope: &Scope<'_>, facts: &facts::Facts) -> Self {
        Self::inspect(source, scope.params, Some((scope, facts)))
    }
    fn inspect(
        source: &str,
        params: Option<&str>,
        context: Option<(&Scope<'_>, &facts::Facts)>,
    ) -> Self {
        let mut out = Self::default();
        let qualifier = if context.is_some_and(|(scope, _)| !scope.property()) {
            "async "
        } else {
            ""
        };
        let prefix = params.map_or(String::new(), |p| {
            format!("{qualifier}function __handler({p}) {{\n")
        });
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
        let facts = context.map(|(_, facts)| facts);
        let Some(bindings) = lexical::Index::read(
            tree.root_node(),
            &wrapped,
            prefix.len()..prefix.len() + source.len(),
            params,
            facts,
        ) else {
            out.limited = true;
            return out;
        };
        out.bindings = bindings;
        out.symbols = out.bindings.symbols();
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
                if matches!(kind, "(" | ")" | "[" | "]" | "{" | "}" | "," | ";" | "${") {
                    out.punctuation
                        .push((span.start, kind.as_bytes()[kind.len() - 1]));
                }
                if !node.has_error()
                    && let Some(style) = token(kind, raw)
                {
                    out.spans.push((span.clone(), style));
                    descend = false;
                }
                let mut reference = |n: Node<'_>, kind: Kind| {
                    if n.kind() == "string" && !n.has_error() && !range(n).is_empty() {
                        out.references.push(Reference {
                            kind,
                            name: module_name(n, &wrapped),
                            range: range(n),
                        });
                    }
                };
                if kind == "member_expression"
                    && let Some(object) = node.child_by_field_name("object")
                    && object.kind() == "identifier"
                    && let Some(property) = node.child_by_field_name("property")
                    && property.kind() == "property_identifier"
                {
                    out.receivers
                        .insert(range(property).start, module_name(object, &wrapped));
                } else if kind == "import_statement" {
                    if let Some((id, name)) = alias(node, &wrapped) {
                        out.aliases.insert(id, name);
                    }
                    if let Some(spec) = node.child_by_field_name("source") {
                        reference(spec, Kind::Module);
                    }
                } else if kind == "call_expression"
                    && let Some(function) = node.child_by_field_name("function")
                    && let Some(args) = node.child_by_field_name("arguments")
                    && function.end_byte() - function.start_byte() <= 1024
                {
                    let api = out
                        .bindings
                        .infer(function, &wrapped, facts, 0)
                        .map(|t| t.name);
                    if let Some(path) = api.as_deref()
                        && let Some((_, Some(kind))) = call(path)
                        && let Some(arg) = args
                            .named_children(&mut args.walk())
                            .filter(|n| n.kind() != "comment")
                            .nth(usize::from(path.ends_with("OpenScreenInPopup")))
                    {
                        if matches!(path, "Tags.CreateTagSet" | "TagSet.Add" | "TagSet.Remove")
                            && arg.kind() == "array"
                        {
                            for n in arg.named_children(&mut arg.walk()) {
                                reference(n, kind);
                            }
                        } else {
                            reference(arg, kind);
                        }
                    }
                    out.signatures.push(Call {
                        arguments: range(args),
                        path: wrapped[function.byte_range()].into(),
                        api,
                        result: out.bindings.infer(node, &wrapped, facts, 0),
                    });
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
        if let Some((scope, facts)) = context
            && !out.limited
        {
            out.review = diagnostics::review(
                &out,
                scope,
                facts,
                &wrapped,
                prefix.len()..prefix.len() + source.len(),
                tree.root_node(),
            );
        }
        out
    }

    pub fn token_at(&self, cursor: usize) -> Option<Style> {
        self.spans
            .iter()
            .find(|(span, _)| span.start < cursor && cursor <= span.end)
            .map(|(_, style)| *style)
    }
}

/// A read-only peek at the exact exported function and its adjacent JSDoc.
pub(super) fn preview(source: &str, name: &str) -> Option<String> {
    let tree = parse(source)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut matched = None;
    for export in root.named_children(&mut root.walk()) {
        if export.kind() == "export_statement"
            && !export
                .children(&mut export.walk())
                .any(|n| n.kind() == "default")
            && let Some(decl) = export.child_by_field_name("declaration")
            && decl.kind() == "function_declaration"
            && module_name(decl.child_by_field_name("name")?, source) == name
        {
            if matched.is_some() {
                return None;
            }
            let start = export
                .prev_named_sibling()
                .filter(|n| n.kind() == "comment" && source[n.byte_range()].starts_with("/**"))
                .map_or(export.start_byte(), |n| n.start_byte());
            matched = Some(format!(
                "Line {}\n{}",
                export.start_position().row + 1,
                &source[start..export.end_byte()]
            ));
        }
    }
    matched
}
