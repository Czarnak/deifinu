//! Structural changes must check both retained modules. Resolve literal item
//! lookups, including aliases, without mistaking arbitrary string literals,
//! comments or a locally declared Screen parameter for runtime references.
use super::*;
use crate::edits::verify::js_string;

fn function(n: Node<'_>) -> bool {
    js::function(n.kind())
}
fn scope(n: Node<'_>) -> bool {
    function(n)
        || matches!(
            n.kind(),
            "program"
                | "statement_block"
                | "switch_body"
                | "catch_clause"
                | "class_body"
                | "for_statement"
                | "for_in_statement"
        )
}
fn enclosing(mut n: Node<'_>) -> Node<'_> {
    while !scope(n) {
        let Some(p) = n.parent() else {
            break;
        };
        n = p;
    }
    n
}

#[derive(Default)]
struct Binding<'a> {
    value: Option<Node<'a>>,
    members: Vec<String>,
}
struct References<'a> {
    source: &'a str,
    bindings: BTreeMap<(usize, String), Binding<'a>>,
}
impl<'a> References<'a> {
    fn bind(
        &mut self,
        owner: Node<'a>,
        target: Node<'a>,
        value: Option<Node<'a>>,
        members: Vec<String>,
    ) {
        match target.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => {
                self.bindings.insert(
                    (owner.id(), js::name(target, self.source)),
                    Binding { value, members },
                );
            }
            "object_pattern" => {
                for field in children(target) {
                    let (key, dest) = match field.kind() {
                        "shorthand_property_identifier_pattern" => (field, field),
                        "pair_pattern" => match (
                            field.child_by_field_name("key"),
                            field.child_by_field_name("value"),
                        ) {
                            (Some(k), Some(v)) => (k, v),
                            _ => continue,
                        },
                        _ => continue,
                    };
                    let key = raw(self.source, key);
                    let mut path = members.clone();
                    path.push(js_string(key).unwrap_or_else(|| key.to_owned()));
                    self.bind(owner, dest, value, path);
                }
            }
            "assignment_pattern" | "rest_pattern" => {
                if let Some(first) = target.named_child(0) {
                    self.bind(owner, first, None, vec![]);
                }
            }
            _ => (),
        }
    }

    fn collect(&mut self, root: Node<'a>) -> Result<Vec<Node<'a>>> {
        let mut pending = vec![(root, 0)];
        let mut checks = vec![];
        let mut writes = vec![];
        while let Some((node, depth)) = pending.pop() {
            if depth > 256 {
                return fail(
                    "invalid_script_module",
                    "The script nesting is too deep to check item references.",
                );
            }
            match node.kind() {
                "variable_declarator" => {
                    if let Some(name) = node.child_by_field_name("name") {
                        let mut owner = enclosing(node);
                        if node
                            .parent()
                            .is_some_and(|p| p.kind() == "variable_declaration")
                        {
                            while owner.kind() != "program" && !owner.parent().is_some_and(function)
                            {
                                let Some(parent) = owner.parent() else {
                                    break;
                                };
                                owner = parent;
                            }
                        }
                        self.bind(owner, name, node.child_by_field_name("value"), vec![]);
                    }
                }
                "import_specifier" | "namespace_import" | "import_clause" => {
                    if let Some(name) = node
                        .child_by_field_name("alias")
                        .or_else(|| node.named_child(0))
                        .filter(|n| n.kind() == "identifier")
                    {
                        self.bind(root, name, None, vec![]);
                    }
                }
                "catch_clause" => {
                    if let Some(name) = node.child_by_field_name("parameter") {
                        self.bind(node, name, None, vec![]);
                    }
                }
                "assignment_expression"
                | "augmented_assignment_expression"
                | "update_expression" => {
                    if let Some(name) = node.named_child(0).filter(|n| n.kind() == "identifier") {
                        writes.push(name);
                    }
                }
                "call_expression" | "subscript_expression" => checks.push(node),
                _ if function(node) => {
                    if let Some(args) = node.child_by_field_name("parameters") {
                        for arg in children(args) {
                            self.bind(node, arg, None, vec![]);
                        }
                    }
                    if let Some(arg) = node.child_by_field_name("parameter") {
                        self.bind(node, arg, None, vec![]);
                    }
                }
                _ => (),
            }
            pending.extend(children(node).into_iter().rev().map(|n| (n, depth + 1)));
        }
        for written in writes {
            if let Some(key) = self.lookup(written) {
                let binding = self.bindings.get_mut(&key).unwrap();
                // A reassigned argument can no longer identify an item
                // unambiguously, even if its original value was a literal.
                binding.value = None;
            }
        }
        Ok(checks)
    }

    fn lookup(&self, n: Node<'a>) -> Option<(usize, String)> {
        let name = js::name(n, self.source);
        let mut ancestor = n;
        loop {
            let key = (ancestor.id(), name.clone());
            if self.bindings.contains_key(&key) {
                return Some(key);
            }
            ancestor = ancestor.parent()?;
        }
    }
    fn literal(&self, n: Node<'a>, depth: usize) -> Option<String> {
        if depth > 64 {
            return None;
        }
        match n.kind() {
            "string" => js_string(raw(self.source, n)),
            "template_string"
                if !children(n)
                    .iter()
                    .any(|c| c.kind() == "template_substitution") =>
            {
                let value = raw(self.source, n);
                js_string(&format!("\"{}\"", &value[1..value.len() - 1]))
            }
            "identifier" => {
                let binding = self.bindings.get(&self.lookup(n)?)?;
                if !binding.members.is_empty() {
                    return None;
                }
                self.literal(binding.value?, depth + 1)
            }
            "parenthesized_expression" => self.literal(n.named_child(0)?, depth + 1),
            _ => None,
        }
    }
    fn path(&self, n: Node<'a>, depth: usize) -> Option<String> {
        if depth > 64 {
            return None;
        }
        match n.kind() {
            "identifier" => {
                if let Some(binding) = self.lookup(n).and_then(|k| self.bindings.get(&k)) {
                    let mut base = self.path(binding.value?, depth + 1)?;
                    for part in &binding.members {
                        base.push('.');
                        base.push_str(part);
                    }
                    return Some(base);
                }
                (js::name(n, self.source) == "Screen").then(|| "Screen".to_owned())
            }
            "this" => {
                let mut ancestor = n;
                loop {
                    ancestor = ancestor.parent()?;
                    if function(ancestor) && ancestor.kind() != "arrow_function" {
                        return ancestor
                            .parent()
                            .is_some_and(|p| p.kind() == "export_statement")
                            .then(|| "Screen".to_owned());
                    }
                }
            }
            "member_expression" | "subscript_expression" => {
                let base = self.path(n.child_by_field_name("object")?, depth + 1)?;
                let key = if let Some(member) = n.child_by_field_name("property") {
                    js::name(member, self.source)
                } else {
                    self.literal(n.child_by_field_name("index")?, depth + 1)
                        .unwrap_or_else(|| "*".into())
                };
                Some(format!("{base}.{key}"))
            }
            "parenthesized_expression" => self.path(n.named_child(0)?, depth + 1),
            _ => None,
        }
    }
    fn check(&self, node: Node<'a>, module: &str, names: &[&str]) -> Result<()> {
        let call = node.kind() == "call_expression";
        let callee = if call {
            node.child_by_field_name("function").unwrap_or(node)
        } else {
            node
        };
        let Some(path) = self.path(callee, 0) else {
            return Ok(());
        };
        let known = call && matches!(path.as_str(), "Screen.Items" | "Screen.Items.Item");
        if !known
            && path != "Screen.Items.*"
            && !(call && matches!(path.as_str(), "Screen.*" | "Screen.*.Item" | "Screen.*.*"))
        {
            return Ok(());
        }
        let mut owner = module.to_owned();
        let mut ancestor = node;
        while let Some(p) = ancestor.parent() {
            if function(p)
                && let Some(n) = p.child_by_field_name("name")
            {
                owner = format!("{module}.{}", raw(self.source, n));
                break;
            }
            ancestor = p;
        }
        if known
            && let Some(arg) = node
                .child_by_field_name("arguments")
                .and_then(|n| children(n).first().copied())
            && let Some(name) = self.literal(arg, 0)
        {
            if names.contains(&name.as_str()) {
                return fail(
                    "item_reference_found",
                    format!("Item {name} is referenced by {owner}."),
                );
            }
            return Ok(());
        }
        fail(
            "uncertain_item_reference",
            format!("Cannot resolve a computed screen item lookup in {owner}."),
        )
    }
}

impl Edit<'_> {
    pub(in crate::edits::screen) fn script_references(
        &self,
        screen: &Value,
        names: &[&str],
    ) -> Result<()> {
        let declarations = &screen["ScriptModules"];
        if screen.get("ScriptModules").is_some() && !declarations.is_object() {
            return fail(
                "invalid_script_module",
                "Cannot check item references in malformed ScriptModules.",
            );
        }
        for (module, field) in [(EVENTS, "eventModule"), (TRIGGERS, "triggerModule")] {
            let source = self.output[field].as_str();
            if let Some(declaration) = declarations.get(module) {
                let filename = format!("{}.screen.{module}.hmi.js", self.stem);
                if declaration["ObjectType"] != "HmiScriptModule"
                    || declaration["ScriptFile"] != filename
                {
                    return fail(
                        "invalid_script_module",
                        format!("Check the {module} declaration and its expected file {filename}."),
                    );
                }
                if source.is_none() {
                    return fail(
                        "missing_script_module",
                        format!("Keep the declared {filename} with the screen."),
                    );
                }
            }
            let Some(source) = source else { continue };
            let tree = js::parse(source).map_err(|_| {
                error(
                    "invalid_script_module",
                    format!("Cannot check item references in {module}: Unexpected token"),
                )
            })?;
            let mut refs = References {
                source,
                bindings: BTreeMap::new(),
            };
            for node in refs.collect(tree.root_node())? {
                refs.check(node, module, names)?;
            }
        }
        Ok(())
    }
}
