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
    fn new(replace: Range<usize>, insert: &str, detail: &str) -> Self {
        Self {
            label: insert.into(),
            detail: detail.into(),
            replace,
            insert: insert.into(),
            select: insert.len()..insert.len(),
        }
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

// Tree-sitter can recover a call with a missing closing paren, but not
// always a call with an unterminated string. Match the latter at the caret.
static OPEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?m)(?:^|[^\w$.])(?:([\w.]+)\s*\(\s*(?:\[\s*)?|(?:from|import)\s+)(["'][^"'\n]*)?\z"#,
    )
    .unwrap()
});
static INCOMPLETE_CALL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[^\w$.])([\w.]+)\s*\([^()]*\z").unwrap());

impl Context<'_> {
    fn module(&self, alias: &str) -> Option<&facts::Target> {
        let name = self
            .analysis
            .aliases
            .get(alias)
            .or_else(|| self.facts.aliases.get(alias))?;
        self.facts.find(Kind::Module, name).filter(|m| !m.ambiguous)
    }

    fn shadowed(&self, name: &str) -> bool {
        self.analysis.locals.contains(name)
            || self.facts.aliases.contains_key(name)
            || self
                .scope
                .params
                .is_some_and(|p| p.split(',').any(|s| s.trim() == name))
    }

    fn signature_for(&self, path: &str) -> Option<String> {
        if let Some((alias, member)) = path.split_once('.')
            && let Some(params) = self
                .module(alias)
                .and_then(|module| module.members.get(member))
        {
            return Some(format!("{path}{params}"));
        }
        if self.shadowed(syntax::root(path)) {
            return None;
        }
        syntax::call(path).map(|(label, _)| label.into())
    }

    pub fn signature(&self, source: &str, cursor: usize) -> Option<String> {
        if self.analysis.limited || self.analysis.token_at(cursor) == Some(Style::Comment) {
            return None;
        }
        if let Some(cap) = INCOMPLETE_CALL.captures(&source[..cursor])
            && let Some(path) = cap.get(1)
            && !matches!(
                self.analysis.token_at(path.end()),
                Some(Style::Comment | Style::String)
            )
        {
            return self.signature_for(path.as_str());
        }
        self.analysis
            .signatures
            .iter()
            .rev()
            .find(|(args, _)| {
                args.start < cursor
                    && (args.contains(&cursor)
                        || args.end == cursor && !source[..cursor].ends_with(')'))
            })
            .and_then(|(_, path)| self.signature_for(path))
    }

    fn resources(&self, kind: Kind, range: Range<usize>, prefix: &str) -> Vec<Choice> {
        self.facts
            .entries(kind)
            .filter(|(name, target)| !target.ambiguous && matches_prefix(name, prefix))
            .take(100)
            .map(|(name, target)| {
                let mut choice = Choice::new(
                    range.clone(),
                    &serde_json::to_string(name).unwrap(),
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
            return self.resources(reference.kind, reference.range.clone(), prefix);
        }
        if let Some(caps) = OPEN.captures(before) {
            let kind = if let Some(path) = caps.get(1) {
                let path = path.as_str();
                if self.shadowed(syntax::root(path)) || path.ends_with("OpenScreenInPopup") {
                    return vec![];
                }
                syntax::call(path).and_then(|(_, kind)| kind)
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
                return self.resources(kind, start..cursor + close, prefix);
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
            if let Some((_, call)) = self
                .analysis
                .signatures
                .iter()
                .find(|(args, _)| args.end == receiver.len())
                && matches!(
                    call.as_str(),
                    "Tags" | "Tags.Item" | "HMIRuntime.Tags" | "HMIRuntime.Tags.Item"
                )
                && !self.shadowed(syntax::root(call))
            {
                choices.insert("Read".into(), "Read()".into());
                if !self.scope.property() {
                    choices.insert("Write".into(), "Write(value)".into());
                }
            } else if path == "item"
                && let Some(target) = self
                    .facts
                    .find(Kind::Item, self.scope.item)
                    .filter(|item| !item.ambiguous)
            {
                choices.extend(target.members.clone());
            } else if let Some(module) = self.module(path) {
                choices.extend(module.members.clone());
            } else if !self.shadowed(syntax::root(path)) {
                let members: &[&str] = match path {
                    "HMIRuntime" => &["Trace", "UI", "Tags"],
                    "HMIRuntime.UI" | "UI" => &["SysFct"],
                    "Tags" | "HMIRuntime.Tags" => &["CreateTagSet", "Item", "SysFct"],
                    "Screen" => &["Items"],
                    "UI.SysFct" | "HMIRuntime.UI.SysFct" => &["ChangeScreen", "OpenScreenInPopup"],
                    "Tags.SysFct" | "HMIRuntime.Tags.SysFct" => &["SetTagValue"],
                    _ => &[],
                };
                for member in members {
                    choices.insert(
                        (*member).into(),
                        self.signature_for(&format!("{path}.{member}"))
                            .unwrap_or_default(),
                    );
                }
            }
        } else {
            for name in ["Tags", "HMIRuntime", "UI", "Screen"] {
                if !self.shadowed(name) {
                    choices.insert(name.into(), "Unified".into());
                }
            }
            for name in self.analysis.locals.iter() {
                choices.insert(name.clone(), "Local".into());
            }
            for name in self.scope.params.into_iter().flat_map(|p| p.split(", ")) {
                choices.insert(name.into(), "Parameter".into());
            }
            for (name, module) in self.facts.aliases.iter().chain(&self.analysis.aliases) {
                choices.insert(name.clone(), module.clone());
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
        if !self.shadowed("Tags") {
            add("Read tag", r#"Tags("|tag|").Read()"#);
            if !self.scope.property() {
                add("Write tag", r#"Tags("|tag|").Write(value);"#);
                add(
                    "Tag set",
                    "const set = Tags.CreateTagSet([\"|tag|\"]);\nset.Read();",
                );
            }
        }
        if !self.shadowed("HMIRuntime") {
            add("Trace", r#"HMIRuntime.Trace("|message|");"#);
            if !self.scope.property() {
                add(
                    "Change screen",
                    r#"HMIRuntime.UI.SysFct.ChangeScreen("|screen|", "~");"#,
                );
            }
        }
        if self.scope.screen.is_some() && !self.shadowed("Screen") {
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
