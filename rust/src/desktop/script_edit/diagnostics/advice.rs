//! Conservative checks on proven lexical receivers. Never execute expressions
//! or assume that a same-named local has the semantics of a Unified API.
use super::*;

impl Checker<'_> {
    pub(super) fn feedback(&mut self, root: Node<'_>) {
        let (Some(screen), Some(key)) = (self.scope.screen, self.scope.expected) else {
            return;
        };
        let mut objects = nodes(screen)
            .into_iter()
            .filter(|n| n["name"] == self.scope.item);
        let Some(binding) = objects.next().and_then(|item| dynamic(item, key)) else {
            return;
        };
        if objects.next().is_some() {
            return;
        }
        let automatic = binding["TagTriggerMode"] == "Automatic";
        let triggers = &binding["Triggers"];
        let named = array(triggers)
            .iter()
            .chain(triggers.as_object().into_iter().flat_map(|m| m.values()))
            .filter_map(|t| t["Tag"].as_str().or_else(|| t["TagName"].as_str()))
            .collect::<std::collections::BTreeSet<_>>();
        if !automatic && named.is_empty() {
            return;
        }
        let mut calls: BTreeMap<String, (bool, Option<Span>)> = BTreeMap::new();
        let mut todo = vec![root];
        while let Some(node) = todo.pop() {
            if node.start_byte() >= self.visible.start
                && matches!(
                    node.kind(),
                    "function_declaration"
                        | "function_expression"
                        | "arrow_function"
                        | "method_definition"
                        | "generator_function_declaration"
                        | "generator_function"
                        | "class"
                        | "class_declaration"
                )
            {
                continue;
            }
            if node.kind() == "call_expression"
                && let Some(function) = node.child_by_field_name("function")
                && function.byte_range().len() <= 1024
                && let Some(ty) = self.inferred(function)
                && let Some(tag) = ty.target
                && (automatic || named.contains(tag.as_str()))
                && self
                    .facts
                    .find(Kind::Tag, &tag)
                    .is_some_and(|t| !t.ambiguous)
            {
                let (read, write) = calls.entry(tag).or_default();
                match ty.name.as_str() {
                    "Tag.Read" => *read = true,
                    "Tag.Write" => *write = Some(self.span(function)),
                    _ => {}
                }
            }
            todo.extend(node.named_children(&mut node.walk()));
        }
        for (_, (read, write)) in calls {
            if read && let Some(span) = write {
                self.advise("tags.feedback",span,"This property also reads the trigger tag it writes. The write can cause another update.");
            }
        }
    }

    pub(super) fn unbound(&self, node: Node<'_>, name: &str) -> bool {
        !self.facts.aliases.contains_key(name)
            && self
                .analysis
                .bindings
                .get(name, self.span(node).start)
                .is_none()
    }

    fn call_advice(&mut self, call: Node<'_>) {
        let Some(function) = call.child_by_field_name("function") else {
            return;
        };
        if function.byte_range().len() > 1024 {
            return;
        }
        let raw = &self.wrapped[function.byte_range()];
        let discarded = call
            .parent()
            .is_some_and(|p| p.kind() == "expression_statement");
        if discarded
            && matches!(
                raw,
                "Promise.resolve"
                    | "Promise.reject"
                    | "Promise.all"
                    | "Promise.race"
                    | "Promise.any"
                    | "Promise.allSettled"
            )
            && self.unbound(function, "Promise")
        {
            self.advise(
                "quality.promise",
                self.span(function),
                "Check how the discarded Promise and any rejection are handled.",
            );
        }
        let Some(ty) = self.inferred(function) else {
            return;
        };
        if ty.primitive().is_some() {
            self.advise(
                "js.call",
                self.span(function),
                "This value has a primitive type and cannot be called.",
            );
            return;
        }
        if let Some((_, Some(_))) = syntax::call(&ty.name)
            && let Some(args) = call.child_by_field_name("arguments")
            && let Some(arg) = args
                .named_children(&mut args.walk())
                .filter(|n| n.kind() != "comment")
                .nth(usize::from(ty.name.ends_with("OpenScreenInPopup")))
            && !matches!(arg.kind(), "string" | "array" | "spread_element")
        {
            self.advise(
                "project.dynamic",
                self.span(arg),
                "A computed resource name cannot be checked against this capture.",
            );
        }
    }

    fn member_advice(&mut self, node: Node<'_>) {
        let Some(object) = node.child_by_field_name("object") else {
            return;
        };
        let Some(member) = node.child_by_field_name("property") else {
            return;
        };
        let Some(receiver) = self.inferred(object) else {
            return;
        };
        let name = module_name(member, self.wrapped);
        if self.scope.params.is_none() && receiver.name == "Screen" {
            self.advise(
                "api.context",
                self.span(object),
                "A shared module may run without a screen context.",
            );
        }
        if let Some(kind) = receiver.primitive() {
            let known = api::js_members(kind);
            if !known.iter().any(|(m, _)| *m == name)
                && let Some(near) = spelling(&name, known.iter().map(|(key, _)| *key))
            {
                self.advise(
                    "js.member",
                    self.span(member),
                    format!("Check the {kind} member name. Did you mean {near}?"),
                );
            }
            return;
        }
        let full = format!("{}.{name}", receiver.name);
        if matches!(
            receiver.name.as_str(),
            "HMIRuntime" | "Screen" | "Tag" | "Tags" | "TagSet" | "UI.SysFct"
        ) && api::lookup(&full).is_none()
            && api::members(&full).next().is_none()
            && spelling(&name, api::members(&receiver.name).map(|(n, _)| n)).is_none()
        {
            self.advise("api.unknown",self.span(member),"This member is outside the native API reference. Check its availability on the target.");
        }
    }

    // Only compare adjacent, direct statement calls on the same unique scalar.
    // An intervening call, branch or function boundary invalidates the pair.
    fn statements(&mut self, block: Node<'_>) {
        let mut last_tag = None;
        let mut exited = false;
        for child in block
            .named_children(&mut block.walk())
            .filter(|n| n.kind() != "comment")
        {
            if exited {
                if !matches!(child.kind(), "function_declaration" | "empty_statement") {
                    self.advise(
                        "quality.unreachable",
                        self.span(child),
                        "The preceding exit prevents this statement from running.",
                    );
                    break;
                }
                continue;
            }
            exited = matches!(
                child.kind(),
                "return_statement" | "throw_statement" | "break_statement" | "continue_statement"
            );
            let previous = last_tag.take();
            if child.kind() != "expression_statement" || child.byte_range().len() > 2048 {
                continue;
            }
            let Some(call) = first(child).filter(|n| n.kind() == "call_expression") else {
                continue;
            };
            let Some(ty) = call
                .child_by_field_name("function")
                .and_then(|f| self.inferred(f))
            else {
                continue;
            };
            let Some(tag) = ty
                .target
                .filter(|t| self.facts.find(Kind::Tag, t).is_some_and(|f| !f.ambiguous))
            else {
                continue;
            };
            let args = call.child_by_field_name("arguments").unwrap();
            let count = args
                .named_children(&mut args.walk())
                .filter(|n| n.kind() != "comment")
                .count();
            let write = match (ty.name.as_str(), count) {
                ("Tag.Read", 0) => false,
                ("Tag.Write", 1) if first(args).is_some_and(|n| n.kind() != "spread_element") => {
                    true
                }
                _ => continue,
            };
            if !write
                && let Some((last, wrote)) = previous
                && last == tag
            {
                if wrote {
                    self.advise("tags.timing",self.span(call),"Reading immediately after a non-waiting write may return the previous value on the target.");
                } else {
                    self.advise(
                        "tags.repeated",
                        self.span(call),
                        "Check whether this tag needs another sample.",
                    );
                }
            }
            last_tag = Some((tag, write));
        }
    }

    pub(super) fn advice(&mut self, node: Node<'_>, depth: usize) {
        if depth > 80 || self.out.limited || self.span(node).is_empty() {
            return;
        }
        match node.kind() {
            "statement_block" | "program" => self.statements(node),
            "member_expression" if node.byte_range().len() <= 1024 => self.member_advice(node),
            "call_expression" => self.call_advice(node),
            "identifier" if node.byte_range().len() <= 128 => {
                let name = &self.wrapped[node.byte_range()];
                if matches!(
                    name,
                    "document"
                        | "window"
                        | "localStorage"
                        | "navigator"
                        | "fetch"
                        | "process"
                        | "require"
                        | "WebSocket"
                        | "XMLHttpRequest"
                ) && self.unbound(node, name)
                    && node.parent().is_some_and(|n| {
                        !matches!(
                            n.kind(),
                            "import_specifier" | "export_specifier" | "unary_expression"
                        )
                    })
                {
                    self.advise(
                        "compatibility.host",
                        self.span(node),
                        "This host API may be unavailable in Unified or the offline simulator.",
                    );
                }
            }
            _ => {}
        }
        for child in node.named_children(&mut node.walk()) {
            self.advice(child, depth + 1);
        }
    }
}
