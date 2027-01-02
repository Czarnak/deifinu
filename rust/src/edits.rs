//! Native editors for retained engineering sources. The host owns the
//! transaction and paths. These operations only transform data in memory.
mod check;
mod content;
mod geometry;
mod js;
mod lifecycle;
mod screen;
mod verify;
mod yaml;
pub use check::{file_stem, read as read_source, tia_name};
pub(crate) use geometry::{centered, is_geometry};
pub use screen::scripts::interface_parameters;
pub(crate) use yaml::{children as yaml_children, failsafe as yaml_failsafe, inner as yaml_inner};

use anyhow::Result;
use serde_json::{Value, json};
use std::sync::LazyLock;

/// The same measured item catalogue is checked against the web editor in CI.
pub fn item_catalogue() -> &'static [Value] {
    static CATALOGUE: LazyLock<Vec<Value>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("edits/catalogue.json")).expect("Invalid item catalogue")
    });
    &CATALOGUE
}

pub fn catalogue(kind: &str) -> Option<&'static Value> {
    item_catalogue().iter().find(|row| row["type"] == kind)
}

pub(crate) fn handoff_yaml(document: &Value) -> String {
    yaml::dump(document)
}

pub fn edit_screen(request: &Value) -> Result<Value> {
    screen::edit(request)
}

pub fn edit_content(request: &Value) -> Result<Value> {
    content::edit(request)
}

pub fn change_screen(request: &Value) -> Result<Value> {
    lifecycle::change(request)
}

pub fn check_import(requests: &Value) -> Result<Value> {
    check::check(requests)
}

pub fn verify_screen(request: &Value) -> Result<Value> {
    verify::verify(request)
}

#[derive(Debug)]
struct Issue(Value);

impl std::fmt::Display for Issue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0["message"].as_str().unwrap_or_default())
    }
}
impl std::error::Error for Issue {}

fn issue(code: &str, message: impl Into<String>, property: Option<&str>) -> anyhow::Error {
    let mut value = json!({"severity":"error", "code":code, "message":message.into()});
    if let Some(key) = property {
        value["property"] = json!(key);
    }
    Issue(value).into()
}

fn diagnostic(error: &anyhow::Error) -> Value {
    match error.downcast_ref::<Issue>() {
        Some(issue) => issue.0.clone(),
        None => json!({"code":"editor_failed","message":format!("{error:#}"),"severity":"error"}),
    }
}

pub(crate) fn syntax(source: &str, language: tree_sitter::Language) -> Result<tree_sitter::Tree> {
    let tree = syntax_tree(source, language)?;
    anyhow::ensure!(!tree.root_node().has_error(), "Invalid source syntax");
    Ok(tree)
}

// Keep parse limits identical when a caller needs the error nodes to explain
// a rejection. Callers must still reject any tree containing syntax errors.
fn syntax_tree(source: &str, language: tree_sitter::Language) -> Result<tree_sitter::Tree> {
    use std::{
        ops::ControlFlow,
        time::{Duration, Instant},
    };
    use tree_sitter::{ParseOptions, Parser};
    anyhow::ensure!(
        source.len() <= 32 * 1024 * 1024 && !source.contains('\0'),
        "Invalid or oversized source file"
    );
    let mut parser = Parser::new();
    parser.set_language(&language)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut check = |_: &tree_sitter::ParseState| {
        if Instant::now() < deadline {
            ControlFlow::Continue(())
        } else {
            ControlFlow::Break(())
        }
    };
    parser
        .parse_with_options(
            &mut |offset, _| source.as_bytes().get(offset..).unwrap_or_default(),
            None,
            Some(ParseOptions::new().progress_callback(&mut check)),
        )
        .ok_or_else(|| anyhow::anyhow!("Parsing the engineering source timed out"))
}

/// Preserve the public string interface for clients built against the first
/// native preview. The CLI calls the Rust functions directly.
pub fn invoke(method: &str, input: &str) -> Result<Value> {
    match method {
        "describeItemTypeJson" => Ok(catalogue(input).cloned().unwrap_or_default()),
        "editScreenJson" => edit_screen(&serde_json::from_str(input).unwrap_or_default()),
        "editProjectContentJson" => edit_content(&serde_json::from_str(input)?),
        "projectScreenLifecycleJson" => change_screen(&serde_json::from_str(input)?),
        "checkImportJson" => check_import(&serde_json::from_str(input)?),
        "verifyScreenJson" => verify_screen(&serde_json::from_str(input)?),
        _ => anyhow::bail!("Unknown editor method"),
    }
}

#[test]
fn shared_catalogue() {
    let value = invoke("describeItemTypeJson", "HmiButton").unwrap();
    assert_eq!(value["type"], "HmiButton");
    assert_eq!(
        invoke("describeItemTypeJson", "Unknown").unwrap(),
        Value::Null
    );
}

/// Parse retained JavaScript as an ES module without evaluating it.
pub fn parse_module(source: &str) -> Result<tree_sitter::Tree> {
    js::parse(source)
}

/// Decode a JavaScript identifier or string in a parsed module.
pub fn module_name(node: tree_sitter::Node<'_>, source: &str) -> String {
    js::name(node, source)
}
