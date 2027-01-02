//! Static global-script refactoring. Only exact, unambiguous same-device
//! imports are writable. Dynamic links and read-only embedded code require
//! review for function changes and block module deletion or relocation.
use super::{
    Files,
    ast::Scopes,
    at, error,
    scripts::{self, Package, checked},
};
use crate::edits::js::{self, children, name, nodes};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use tree_sitter::Node;

#[derive(Clone, Copy)]
pub(super) enum Change<'a> {
    Function { from: &'a str, to: &'a str },
    Module(Option<&'a str>),
}

fn namespace<'a>(node: Node<'a>) -> Option<Node<'a>> {
    children(node).find(|n| n.kind() == "identifier")
}

pub(super) fn namespace_imports(source: &str) -> Files {
    let mut imports = Files::new();
    if let Ok(tree) = js::parse(source) {
        for statement in children(tree.root_node()).filter(|n| n.kind() == "import_statement") {
            let Some(module) = statement.child_by_field_name("source") else {
                continue;
            };
            for binding in nodes(statement)
                .filter(|n| n.kind() == "namespace_import")
                .filter_map(namespace)
            {
                imports.insert(name(binding, source), Value::String(name(module, source)));
            }
        }
    }
    imports
}

#[derive(Default)]
struct Patches {
    entries: BTreeMap<usize, (usize, String)>,
    bytes: usize,
}
impl Patches {
    fn replace(&mut self, n: Node<'_>, text: impl Into<String>) -> Result<()> {
        // A long destination name can be repeated at thousands of call
        // sites. Enforce the budget while planning as well as when emitting.
        let text = text.into();
        if let Some((_, previous)) = self.entries.get(&n.start_byte()) {
            self.bytes -= previous.len();
        }
        self.bytes += text.len();
        ensure!(
            self.bytes <= 32 * 1024 * 1024,
            error(
                "invalid_global_script",
                "The complete JavaScript module exceeds the 32 MiB UTF-8 file limit."
            )
        );
        self.entries.insert(n.start_byte(), (n.end_byte(), text));
        Ok(())
    }
    fn finish(self, source: &str, path: &str) -> Result<Option<String>> {
        if self.entries.is_empty() {
            return Ok(None);
        }
        let mut out = String::new();
        let mut cursor = 0;
        for (start, (end, text)) in self.entries {
            ensure!(
                start >= cursor && out.len() + start - cursor + text.len() <= 32 * 1024 * 1024,
                at(
                    "invalid_global_script",
                    "The complete JavaScript module exceeds the 32 MiB UTF-8 file limit.",
                    path
                )
            );
            out.push_str(&source[cursor..start]);
            out.push_str(&text);
            cursor = end;
        }
        out.push_str(&source[cursor..]);
        checked(&out, path)?;
        Ok(Some(out))
    }
}

fn rename_definition(
    root: Node<'_>,
    source: &str,
    path: &str,
    from: &str,
    to: &str,
    patches: &mut Patches,
) -> Result<()> {
    let mut functions = HashSet::new();
    let mut exports = HashSet::new();
    let mut direct = None;
    let mut specifiers = Vec::new();
    for statement in children(root) {
        let export = statement.kind() == "export_statement";
        if export {
            if statement.child_by_field_name("source").is_some()
                || statement
                    .children(&mut statement.walk())
                    .any(|n| n.kind() == "default")
            {
                continue;
            }
            specifiers.extend(nodes(statement).filter(|n| n.kind() == "export_specifier"));
        }
        let declaration = if export {
            statement.child_by_field_name("declaration")
        } else {
            Some(statement)
        };
        if let Some(function) = declaration.filter(|n| {
            matches!(
                n.kind(),
                "function_declaration" | "generator_function_declaration"
            )
        }) && let Some(id) = function.child_by_field_name("name")
        {
            let ident = name(id, source);
            if export {
                if ident == from {
                    direct = Some(id);
                }
                exports.insert(ident.clone());
            }
            functions.insert(ident);
        }
    }
    for specifier in &specifiers {
        let Some(local) = specifier.child_by_field_name("name") else {
            continue;
        };
        let alias = specifier.child_by_field_name("alias").unwrap_or(local);
        if functions.contains(&name(local, source)) {
            exports.insert(name(alias, source));
        }
        if name(alias, source) == from {
            patches.replace(
                alias,
                if alias == local {
                    format!("{} as {to}", name(local, source))
                } else {
                    to.into()
                },
            )?;
        }
    }
    ensure!(
        exports.contains(from),
        at(
            "global_function_not_found",
            format!("There is no exported function '{from}'."),
            path
        )
    );
    if from == to {
        return Ok(());
    }
    ensure!(
        !exports.contains(to),
        at(
            "global_function_exists",
            format!("The function '{to}' is already exported."),
            path
        )
    );
    let Some(direct) = direct else { return Ok(()) };
    let collision = || {
        at(
            "global_function_rename_collision",
            format!(
                "Renaming '{from}' to '{to}' would change how another identifier resolves in this script."
            ),
            path,
        )
    };
    let scopes = Scopes::collect(root, source);
    ensure!(!scopes.contains(root, to), collision());
    patches.replace(direct, to)?;
    for ident in nodes(root).filter(|n| scopes.reference(*n)) {
        let id = name(ident, source);
        if id == to && !scopes.shadowed(ident, to) {
            return Err(collision());
        }
        if id != from || scopes.shadowed(ident, from) {
            continue;
        }
        ensure!(!scopes.shadowed(ident, to), collision());
        if ident.kind().starts_with("shorthand_property_identifier") {
            patches.replace(ident, format!("{from}: {to}"))?;
        } else {
            patches.replace(ident, to)?;
        }
    }
    for specifier in specifiers {
        if let Some(local) = specifier.child_by_field_name("name")
            && name(local, source) == from
        {
            patches.replace(local, to)?;
        }
    }
    Ok(())
}

fn matches_module(specifier: &str, target: &str) -> bool {
    let base = specifier
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_lowercase();
    base.strip_suffix(".hmi.js")
        .or_else(|| base.strip_suffix(".js"))
        .unwrap_or(&base)
        == target.to_lowercase()
}

fn dynamic(n: Node<'_>, source: &str, target: &str) -> bool {
    if n.kind() != "call_expression"
        || n.child_by_field_name("function")
            .is_none_or(|f| f.kind() != "import")
    {
        return false;
    }
    let first = n
        .child_by_field_name("arguments")
        .and_then(|a| children(a).next());
    first.is_none_or(|arg| arg.kind() != "string" || matches_module(&name(arg, source), target))
}

fn embedded(value: &Value, target: &str) -> bool {
    let Some(source) = value.as_str().filter(|s| !s.trim().is_empty()) else {
        return false;
    };
    let Ok(tree) = js::parse(source) else {
        return source.to_lowercase().contains(&target.to_lowercase()) || source.contains("import");
    };
    nodes(tree.root_node()).any(|node| {
        dynamic(node, source, target)
            || matches!(node.kind(), "import_statement" | "export_statement")
                && node
                    .child_by_field_name("source")
                    .is_some_and(|s| matches_module(&name(s, source), target))
    })
}

fn values<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    match v.get(key) {
        None => &[],
        Some(Value::Array(rows)) => rows,
        Some(single) => std::slice::from_ref(single),
    }
}

fn compiled(source: &str, target: &str) -> bool {
    if source.len() > 32 * 1024 * 1024 {
        return true;
    }
    let Ok(root) = serde_json::from_str::<Value>(source) else {
        return true;
    };
    if !root.is_object() {
        return true;
    }
    for module in values(&root, "scriptModules") {
        if !module.is_object()
            || embedded(&module["globalSection"], target)
            || embedded(&module["source"], target)
        {
            return true;
        }
        for script in values(module, "scripts") {
            if !script.is_object()
                || embedded(&script["code"], target)
                || embedded(&script["source"], target)
            {
                return true;
            }
        }
    }
    for item in values(&root, "faceplate")
        .iter()
        .chain(values(&root, "screenItems"))
    {
        if !item.is_object()
            || values(item, "events")
                .iter()
                .any(|e| embedded(&e["script"], target))
        {
            return true;
        }
        if let Some(bindings) = item["dynamics"].as_object() {
            for binding in bindings.values() {
                if matches!(
                    binding["dynamicType"].as_str(),
                    Some("ScriptDynamic" | "HmiScriptDynamic")
                ) {
                    let script = if binding["scriptDynamic"].is_object() {
                        &binding["scriptDynamic"]
                    } else {
                        binding
                    };
                    if embedded(&script["script"], target) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn warn(diagnostics: &mut Vec<Value>, path: &str, message: String) {
    diagnostics.push(json!({"severity":"warning","code":"unresolved_global_function_reference","path":path,"message":message}));
}
fn blocked(path: &str, message: String) -> anyhow::Error {
    at("global_script_referenced", message, path)
}

#[derive(Default)]
struct Links {
    unresolved: bool,
    imports: bool,
    namespaces: HashSet<String>,
    patches: Patches,
}

impl Links {
    fn import(&mut self, node: Node<'_>, source: &str, from: &str, to: &str) -> Result<()> {
        let mut star = node.kind() == "export_statement";
        for specifier in nodes(node) {
            match specifier.kind() {
                "export_clause" => star = false,
                "namespace_import" => {
                    if let Some(local) = namespace(specifier) {
                        self.namespaces.insert(name(local, source));
                    }
                }
                "import_specifier" | "export_specifier" => {
                    let Some(local) = specifier.child_by_field_name("name") else {
                        continue;
                    };
                    if name(local, source) != from {
                        continue;
                    }
                    if specifier.child_by_field_name("alias").is_none() {
                        self.patches.replace(local, format!("{to} as {from}"))?;
                    } else {
                        self.patches.replace(local, to)?;
                    }
                }
                _ => (),
            }
        }
        self.unresolved |= star;
        Ok(())
    }

    fn calls(
        &mut self,
        root: Node<'_>,
        source: &str,
        from: &str,
        to: &str,
        is_target: bool,
    ) -> Result<()> {
        let scopes = if self.namespaces.is_empty() {
            Scopes::default()
        } else {
            Scopes::collect(root, source)
        };
        for node in nodes(root) {
            if (is_target || self.imports)
                && node.kind() == "call_expression"
                && node
                    .child_by_field_name("function")
                    .is_some_and(|f| f.kind() == "identifier" && name(f, source) == "eval")
            {
                self.unresolved = true
            }
            if self.namespaces.is_empty() || !scopes.reference(node) {
                continue;
            }
            let id = name(node, source);
            if !self.namespaces.contains(&id) || scopes.shadowed(node, &id) {
                continue;
            }
            let mut object = node;
            while let Some(parent) = object
                .parent()
                .filter(|n| n.kind() == "parenthesized_expression")
            {
                object = parent;
            }
            let Some(parent) = object
                .parent()
                .filter(|p| p.child_by_field_name("object") == Some(object))
            else {
                self.unresolved = true;
                continue;
            };
            match parent.kind() {
                "member_expression" => {
                    if let Some(property) = parent.child_by_field_name("property")
                        && name(property, source) == from
                    {
                        self.patches.replace(property, to)?;
                    }
                }
                "subscript_expression" => {
                    if let Some(key) = parent
                        .child_by_field_name("index")
                        .filter(|k| k.kind() == "string")
                    {
                        if name(key, source) == from {
                            self.patches.replace(key, json!(to).to_string())?;
                        }
                    } else {
                        self.unresolved = true
                    }
                }
                _ => self.unresolved = true,
            }
        }
        Ok(())
    }
}

struct Refactor<'a> {
    target: &'a Package,
    change: Change<'a>,
    diagnostics: &'a mut Vec<Value>,
}

impl Refactor<'_> {
    fn rewrite(&mut self, path: &str, source: &str, can_resolve: bool) -> Result<Option<String>> {
        let is_target = path == self.target.script;
        let target = &self.target.name;
        if is_target && matches!(self.change, Change::Module(None)) {
            return Ok(None);
        }
        let lower = path.to_lowercase();
        let definition = lower.starts_with("faceplates/") && lower.ends_with("/definition.json");
        if definition || lower.ends_with(".xml") {
            let used = if definition {
                compiled(source, target)
            } else {
                source.to_lowercase().contains(&target.to_lowercase())
            };
            if used {
                match self.change {
                    Change::Module(_) => {
                        return Err(blocked(
                            path,
                            format!(
                                "'{path}' may refer to '{target}'. Resolve the reference before removing or moving the script."
                            ),
                        ));
                    }
                    Change::Function { from, .. } => warn(
                        self.diagnostics,
                        path,
                        format!(
                            "Review '{path}' for references to '{from}' in '{target}'. Deifinu cannot update embedded scripts."
                        ),
                    ),
                }
            }
            return Ok(None);
        }
        if !lower.ends_with(".hmi.js") {
            return Ok(None);
        }
        let tree = match checked(source, path) {
            Ok(tree) => tree,
            Err(e) => {
                if is_target {
                    return Err(e);
                }
                if source.to_lowercase().contains(&target.to_lowercase()) {
                    if matches!(self.change, Change::Module(_)) {
                        return Err(blocked(
                            path,
                            format!("'{path}' could not be parsed and may refer to '{target}'."),
                        ));
                    }
                    warn(
                        self.diagnostics,
                        path,
                        format!("Could not check references to '{target}' in '{path}'."),
                    );
                }
                return Ok(None);
            }
        };
        let root = tree.root_node();
        let mut links = Links::default();
        if is_target && let Change::Function { from, to } = self.change {
            rename_definition(root, source, path, from, to, &mut links.patches)?;
        }
        for statement in
            children(root).filter(|s| matches!(s.kind(), "import_statement" | "export_statement"))
        {
            let Some(module) = statement.child_by_field_name("source") else {
                continue;
            };
            let specifier = name(module, source);
            if !matches_module(&specifier, target) {
                continue;
            }
            if !can_resolve || specifier != *target {
                links.unresolved = true;
                continue;
            }
            if statement.kind() == "import_statement" {
                links.imports = true;
            }
            match self.change {
                Change::Module(None) => {
                    return Err(blocked(
                        path,
                        format!(
                            "'{path}' refers to '{target}'. Remove that reference before deleting the script."
                        ),
                    ));
                }
                Change::Module(Some(new)) => links.patches.replace(module, json!(new).to_string()),
                Change::Function { from, to } => links.import(statement, source, from, to),
            }?;
        }
        links.unresolved |= nodes(root).any(|n| dynamic(n, source, target));
        if let Change::Function { from, to } = self.change {
            links.calls(root, source, from, to, is_target)?;
        }
        if links.unresolved {
            match self.change {
                Change::Module(_) => {
                    return Err(blocked(
                        path,
                        format!(
                            "'{path}' contains a reference that may target '{target}'. Resolve the reference before removing or moving the script."
                        ),
                    ));
                }
                Change::Function { from, .. } => warn(
                    self.diagnostics,
                    path,
                    format!(
                        "Review dynamic or indirect references to '{from}' in '{target}' in '{path}'."
                    ),
                ),
            }
        }
        links.patches.finish(source, path)
    }
}

pub(super) fn update(
    files: &mut Files,
    target: &Package,
    diagnostics: &mut Vec<Value>,
    change: Change<'_>,
) -> Result<()> {
    if let Change::Function { from, to } = change
        && from == to
    {
        let source = files[&target.script].as_str().unwrap();
        let tree = checked(source, &target.script)?;
        return rename_definition(
            tree.root_node(),
            source,
            &target.script,
            from,
            to,
            &mut Patches::default(),
        );
    }
    let device = scripts::device(&target.path);
    let unique = scripts::unique(files, target);
    let mut refactor = Refactor {
        target,
        diagnostics,
        change,
    };
    for (path, text) in files.iter_mut() {
        let owner = scripts::device(path);
        if owner.is_some() && owner != device {
            continue;
        }
        if let Some(source) = text.as_str()
            && let Some(updated) = refactor.rewrite(path, source, unique && owner == device)?
        {
            *text = Value::String(updated);
        }
    }
    Ok(())
}
