use super::{
    facts::{Facts, Kind},
    syntax::{self, Analysis, Style},
    *,
};
use regex::Regex;
use std::ops::Range;
use std::sync::LazyLock;

pub(super) struct Choice {
    pub label: String,
    pub detail: String,
    replace: Range<usize>,
    insert: String,
    select: Range<usize>,
}

impl Choice {
    pub fn new(replace: Range<usize>, insert: &str, detail: &str) -> Self {
        Self {
            label: insert.into(),
            detail: detail.into(),
            replace,
            insert: insert.into(),
            select: insert.len()..insert.len(),
        }
    }
    pub fn select_all(mut self) -> Self {
        self.select = 0..self.insert.len();
        self
    }
    pub fn apply(self, source: &mut String) -> Range<usize> {
        let start = self.replace.start;
        source.replace_range(self.replace, &self.insert);
        start + self.select.start..start + self.select.end
    }
}

pub(super) struct Context<'a> {
    pub facts: &'a Facts,
    pub analysis: &'a Analysis,
    pub scope: &'a Scope<'a>,
}

fn word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$')
}
fn matches_prefix(name: &str, query: &str) -> bool {
    name.starts_with(query)
        || name
            .get(..query.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(query))
}

// Keep exact names ahead of prefixes, segment starts, abbreviations, and
// subsequences. Never choose a spelling on the user's behalf.
fn rank(name: &str, query: &str) -> Option<u8> {
    if name.eq_ignore_ascii_case(query) {
        return Some(0);
    }
    if matches_prefix(name, query) {
        return Some(1);
    }
    if name
        .split(|c: char| !c.is_alphanumeric())
        .any(|part| matches_prefix(part, query))
    {
        return Some(2);
    }
    if query.len() < 2 || query.len() > 64 || !query.is_ascii() {
        return None;
    }
    let subsequence = |initials: bool| {
        let mut needle = query.bytes();
        let mut expected = needle.next();
        let mut boundary = true;
        for c in name.bytes() {
            if (!initials || boundary || c.is_ascii_uppercase())
                && expected.is_some_and(|want| want.eq_ignore_ascii_case(&c))
            {
                expected = needle.next();
                if expected.is_none() {
                    return true;
                }
            }
            boundary = !c.is_ascii_alphanumeric();
        }
        false
    };
    if subsequence(true) {
        Some(3)
    } else {
        subsequence(false).then_some(4)
    }
}

fn quoted(name: &str, original: &str) -> String {
    let quoted = serde_json::to_string(name).unwrap();
    if original.starts_with('\'') {
        return format!("'{}'", quoted[1..quoted.len() - 1].replace('\'', "\\'"));
    }
    quoted
}

// Tree-sitter can recover a call with a missing closing paren, but not
// always a call with an unterminated string. Match the latter at the caret.
static OPEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?m)(?:^|[^\w$.])(?:([\w.]+)\s*\(\s*(?:\[\s*)?|(?:from|import)\s+)(["'][^"'\n]*)?\z"#,
    )
    .unwrap()
});
impl Context<'_> {
    pub fn module(&self, alias: &str, pos: usize) -> Option<&facts::Target> {
        let name = if let Some(binding) = self.analysis.bindings.get(alias, pos) {
            if !binding.namespace {
                return None;
            }
            self.analysis.aliases.get(alias)?
        } else {
            self.facts.aliases.get(alias)?
        };
        self.facts.find(Kind::Module, name).filter(|m| !m.ambiguous)
    }

    fn shadowed(&self, name: &str, pos: usize) -> bool {
        self.analysis.bindings.get(name, pos).is_some() || self.facts.aliases.contains_key(name)
    }

    fn target(&self, path: &str, pos: usize) -> Option<String> {
        let id = syntax::root(path);
        let ty = self.analysis.bindings.value(id, pos, Some(self.facts))?;
        let full = format!("{}{}", ty.name, &path[id.len()..]);
        Some(api::canonical(&full).into())
    }

    fn signature_for(&self, path: &str, api_path: Option<&str>, pos: usize) -> Option<String> {
        if let Some((alias, member)) = path.split_once('.')
            && let Some(params) = self
                .module(alias, pos)
                .and_then(|module| module.members.get(member))
        {
            return Some(format!("{path}{params}"));
        }
        if let Some(binding) = self.analysis.bindings.get(path, pos)
            && !binding.changed
            && let Some(params) = &binding.signature
        {
            return Some(format!("{path}{params}"));
        }
        let target = api_path
            .map(str::to_owned)
            .or_else(|| self.target(path, pos))?;
        if let Some(entry) = api::lookup(&target) {
            return Some(format!("{}{}", entry.path, entry.signature));
        }
        let (ty, member) = target.split_once('.')?;
        let (_, params) = api::js_members(ty)
            .iter()
            .find(|(name, _)| *name == member)?;
        Some(format!("{path}{params}"))
    }

    // Structural punctuation is collected outside comments, strings and
    // regular expressions. Partial calls need help even before a closing ')'.
    fn argument_position(&self, cursor: usize) -> Option<(usize, usize, usize)> {
        let tokens = &self.analysis.punctuation;
        let mut depth = 0usize;
        let mut index = 1;
        let mut last = None;
        for &(at, token) in tokens[..tokens.partition_point(|(at, _)| *at < cursor)]
            .iter()
            .rev()
        {
            match token {
                b')' | b']' | b'}' => depth += 1,
                b'(' if depth == 0 => return Some((at, index, last.unwrap_or(at + 1))),
                b'(' | b'[' | b'{' => depth = depth.checked_sub(1)?,
                b';' if depth == 0 => return None,
                b',' if depth == 0 => {
                    index += 1;
                    last.get_or_insert(at + 1);
                }
                _ => {}
            }
        }
        None
    }

    fn callee<'a>(&self, source: &'a str, at: usize) -> &'a str {
        source[..at]
            .trim_end()
            .rsplit(|c| !word(c) && c != '.')
            .next()
            .unwrap_or("")
    }
    pub fn argument(&self, cursor: usize) -> Option<usize> {
        Some(self.argument_position(cursor)?.1)
    }
    pub fn signature(&self, source: &str, cursor: usize) -> Option<String> {
        if self.analysis.limited || self.analysis.token_at(cursor) == Some(Style::Comment) {
            return None;
        }
        let (at, _, _) = self.argument_position(cursor)?;
        if let Some(call) = self
            .analysis
            .signatures
            .iter()
            .rev()
            .find(|call| call.arguments.start == at)
        {
            return self.signature_for(&call.path, call.api.as_deref(), at);
        }
        if self.analysis.issues.is_empty() {
            return None;
        }
        let path = self.callee(source, at);
        self.signature_for(path, None, at)
    }

    fn resources(
        &self,
        source: &str,
        kind: Kind,
        range: Range<usize>,
        prefix: &str,
    ) -> Vec<Choice> {
        if prefix.len() > 1024 {
            return vec![];
        }
        // Keep only the best 50 matches, even in a large tag table.
        let mut matches = BTreeMap::new();
        let mut scan = 2 * 1024 * 1024usize;
        for (name, target) in self.facts.entries(kind) {
            if target.ambiguous {
                continue;
            }
            scan = scan.saturating_sub(name.len());
            let score = if scan == 0 {
                matches_prefix(name, prefix).then_some(u8::from(!name.eq_ignore_ascii_case(prefix)))
            } else {
                rank(name, prefix)
            };
            if let Some(score) = score {
                matches.insert((score, name), target);
                if matches.len() > 50 {
                    matches.pop_last();
                }
                if prefix.is_empty() && matches.len() == 50 {
                    break;
                }
            }
        }
        matches
            .into_iter()
            .map(|((_, name), target)| {
                let mut choice = Choice::new(
                    range.clone(),
                    &quoted(name, &source[range.clone()]),
                    &target.detail,
                );
                choice.label = name.clone();
                choice
            })
            .collect()
    }

    pub fn choices(&self, source: &str, selection: Range<usize>) -> Vec<Choice> {
        let cursor = selection.end;
        let before = &source[..cursor];
        let after = &source[cursor..];
        let token = self.analysis.token_at(cursor);
        if token == Some(Style::Comment) || self.analysis.limited {
            return vec![];
        }
        if let Some(reference) = self
            .analysis
            .references
            .iter()
            .find(|r| r.range.start < cursor && cursor < r.range.end)
        {
            let prefix =
                &source[reference.range.start + 1..selection.start.max(reference.range.start + 1)];
            return self.resources(source, reference.kind, reference.range.clone(), prefix);
        }
        if let Some((at, 2, start)) = self.argument_position(cursor)
            && self.target(self.callee(source, at), at).as_deref()
                == Some("UI.SysFct.OpenScreenInPopup")
        {
            let raw = before[start..].trim_start();
            if raw.is_empty()
                || (raw.starts_with(['\'', '"']) && !raw[1..].contains(['\'', '"', '\n']))
            {
                let close = usize::from(!raw.is_empty() && after.starts_with(&raw[..1]));
                return self.resources(
                    source,
                    Kind::Screen,
                    cursor - raw.len()..cursor + close,
                    raw.get(1..).unwrap_or(""),
                );
            }
        }
        if let Some(caps) = OPEN.captures(before) {
            let kind = if let Some(path) = caps.get(1) {
                let Some(path) = self.target(path.as_str(), path.start()) else {
                    return vec![];
                };
                if path.ends_with("OpenScreenInPopup") {
                    return vec![];
                }
                syntax::call(&path).and_then(|(_, kind)| kind)
            } else {
                Some(Kind::Module)
            };
            if let Some(kind) = kind {
                let raw = caps.get(2).map_or("", |s| s.as_str());
                let start = cursor - raw.len();
                // Do not complete a fake call nested in a string literal.
                if self.analysis.token_at(start) == Some(Style::String) {
                    return vec![];
                }
                let prefix = raw.get(1..).unwrap_or("");
                let close = usize::from(!raw.is_empty() && after.starts_with(&raw[..1]));
                return self.resources(source, kind, start..cursor + close, prefix);
            }
        }
        if token == Some(Style::String) {
            return vec![];
        }
        let leading = before.trim_end_matches(word);
        let prefix = &before[leading.len()..];
        let replace = leading.len()..cursor + after.len() - after.trim_start_matches(word).len();
        let mut choices = BTreeMap::<String, String>::new();
        if let Some(receiver) = leading.strip_suffix('.') {
            let path = receiver
                .rsplit(|c| !word(c) && c != '.')
                .next()
                .unwrap_or("");
            if let Some(module) = self.module(path, cursor) {
                choices.extend(module.members.clone());
            } else {
                let target = self
                    .analysis
                    .signatures
                    .iter()
                    .find(|call| call.arguments.end == receiver.len())
                    .and_then(|call| call.result.as_ref().map(|value| value.name.clone()))
                    .or_else(|| self.target(path, cursor));
                if let Some(target) = target.as_deref() {
                    for &(member, detail) in api::js_members(target) {
                        choices.insert(member.into(), detail.into());
                    }
                    for (member, sig) in api::members(target) {
                        if self.scope.property() && member.starts_with("Write") {
                            continue;
                        }
                        choices.insert(member.into(), sig.into());
                    }
                    if target == "HMIRuntime" {
                        choices.insert("Tags".into(), "".into());
                        choices.insert("UI".into(), "".into());
                    }
                    if path == "item"
                        && target == "Item"
                        && let Some(item) = self
                            .facts
                            .find(Kind::Item, self.scope.item)
                            .filter(|i| !i.ambiguous)
                    {
                        choices.extend(item.members.clone());
                    }
                }
            }
        } else {
            for name in ["Tags", "HMIRuntime", "UI", "Screen"] {
                if !self.shadowed(name, cursor) {
                    choices.insert(name.into(), "Unified".into());
                }
            }
            for name in self.analysis.bindings.visible(cursor) {
                choices.insert(name.into(), "Local".into());
            }
            for name in self.scope.params.into_iter().flat_map(|p| p.split(", ")) {
                choices.insert(name.into(), "Parameter".into());
            }
            for (name, module) in self.facts.aliases.iter().chain(&self.analysis.aliases) {
                if self.module(name, cursor).is_some() {
                    choices.insert(name.clone(), module.clone());
                }
            }
        }
        choices
            .into_iter()
            .filter(|(name, _)| matches_prefix(name, prefix))
            .take(100)
            .map(|(name, detail)| Choice::new(replace.clone(), &name, &detail))
            .collect()
    }

    pub fn snippets(&self, range: Range<usize>) -> Vec<Choice> {
        let mut out = vec![];
        let mut add = |name: &str, template: &str| {
            let mut parts = template.split('|');
            let before = parts.next().unwrap();
            let field = parts.next().unwrap();
            let source = template.replace('|', "");
            let mut choice = Choice::new(range.clone(), &source, "Snippet");
            choice.label = name.into();
            choice.select = before.len()..before.len() + field.len();
            out.push(choice);
        };
        if !self.shadowed("Tags", range.start) {
            add("Read tag", r#"Tags("|tag|").Read()"#);
            if !self.scope.property() {
                add("Write tag", r#"Tags("|tag|").Write(value);"#);
                add(
                    "Tag set",
                    "const set = Tags.CreateTagSet([\"|tag|\"]);\nset.Read();",
                );
            }
        }
        if !self.shadowed("HMIRuntime", range.start) {
            add("Trace", r#"HMIRuntime.Trace("|message|");"#);
            if !self.scope.property() {
                add(
                    "Change screen",
                    r#"HMIRuntime.UI.SysFct.ChangeScreen("|screen|", "~");"#,
                );
            }
        }
        if self.scope.screen.is_some() && !self.shadowed("Screen", range.start) {
            add("Screen item", r#"Screen.Items("|item|")"#);
        }
        if self.scope.property() {
            add("Return value", "return |value|;");
        }
        if self.scope.params.is_none() {
            add("Export function", "export function |name|() {\n    \n}");
            add("Import module", r#"import * as shared from "|module|";"#);
        }
        add(
            "Try catch",
            "try {\n    ||\n} catch (error) {\n    throw error;\n}",
        );
        out
    }
}
