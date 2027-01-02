//! Decode the desktop's approved plan. A saved review envelope is not a
//! handoff. Keep the original JSON tokens until duplicate and required fields
//! have been checked, including the nullable constructor arguments.
mod validation;

use super::{Limit, required_bytes};
use crate::editor::import::model::Plan;
use anyhow::{Context, Result, ensure};
use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::{Map, Value, value::RawValue};
use std::fmt;
use std::path::Path;
use validation::{INVALID_ASSET, INVALID_PLAN, INVALID_SCREEN};

const NS: &str = "Deifinu.Core.Vci.ImportPlanning.VciImport";

pub(super) fn read(path: &Path) -> Result<Plan> {
    let bytes = required_bytes(path, Limit::Plan)?;
    parse(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
}

fn parse(bytes: &[u8]) -> Result<Plan> {
    check_depth(bytes)?;
    let token: &RawValue = serde_json::from_slice(bytes).map_err(|error| {
        if error.is_eof() && bytes.trim_ascii_end().ends_with(b",") {
            let at = position(bytes, bytes.trim_ascii_end().len() - 1);
            anyhow::anyhow!("Expected start of a property name or value, but instead reached end of data. Path: $ | {at}.")
        } else {
            error.into()
        }
    })?;
    let fields = Document(bytes).record(token, Record::Plan, "$")?;
    let plan = serde_json::from_value(fields).context(INVALID_PLAN)?;
    validation::validate(&plan)?;
    Ok(plan)
}

// RawValue skips unknown properties without recursion. Keep the desktop's
// nesting limit even on ignored extensions, counting only structural tokens.
fn check_depth(bytes: &[u8]) -> Result<()> {
    let mut depth = 0_usize;
    let mut quoted = false;
    let mut tokens = bytes.iter();
    while let Some(&byte) = tokens.next() {
        match byte {
            b'\\' if quoted => {
                tokens.next();
            }
            b'"' => quoted = !quoted,
            b'{' | b'[' if !quoted => {
                depth += 1;
                ensure!(depth <= 64, INVALID_PLAN);
            }
            b'}' | b']' if !quoted => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

fn position(bytes: &[u8], offset: usize) -> String {
    let prefix = &bytes[..offset];
    let line = prefix.iter().filter(|&&b| b == b'\n').count();
    let column = prefix
        .rsplit(|&b| b == b'\n')
        .next()
        .unwrap_or_default()
        .len();
    format!("LineNumber: {line} | BytePositionInLine: {column}")
}

#[derive(Clone, Copy, Debug)]
enum Record {
    Plan,
    ScreenPlan,
    ScreenStamp,
    FileHashes,
    AssetPlan,
    AssetStamp,
    FileVersion,
    Diagnostic,
}

impl Record {
    fn invalid(self) -> &'static str {
        match self {
            Self::Plan | Self::Diagnostic => INVALID_PLAN,
            Self::ScreenPlan | Self::ScreenStamp | Self::FileHashes => INVALID_SCREEN,
            Self::AssetPlan | Self::AssetStamp | Self::FileVersion => INVALID_ASSET,
        }
    }

    fn fields(self) -> (&'static [&'static str], &'static [&'static str]) {
        match self {
            Self::Plan => (
                &[
                    "version",
                    "planId",
                    "projectIdentity",
                    "targetIdentity",
                    "devicePath",
                    "screens",
                    "diagnostics",
                ],
                &["assets", "canApprove"],
            ),
            Self::ScreenPlan => (
                &[
                    "edited",
                    "baseline",
                    "target",
                    "replaceRequested",
                    "action",
                    "diagnostics",
                    "changedTargetFiles",
                ],
                &[],
            ),
            Self::ScreenStamp => (
                &["name", "sourcePath", "files"],
                &["hasKnownUnexportedContent", "hasNestedGroups"],
            ),
            Self::FileHashes => (
                &["screen"],
                &["textLibrary", "fontLibrary", "eventModule", "triggerModule"],
            ),
            Self::AssetPlan => (
                &[
                    "edited",
                    "baseline",
                    "target",
                    "replaceRequested",
                    "action",
                    "diagnostics",
                    "changes",
                ],
                &[],
            ),
            Self::AssetStamp => (&["kind", "name", "sourcePath", "files"], &[]),
            Self::FileVersion => (&["path", "sha256"], &[]),
            Self::Diagnostic => (&["code", "message"], &["sourcePath"]),
        }
    }
}

struct Document<'a>(&'a [u8]);

impl Document<'_> {
    fn conversion(&self, raw: &RawValue, path: &str, ty: &str) -> anyhow::Error {
        // All tokens are borrowed slices of the original UTF-8 plan.
        let start = raw.get().as_ptr() as usize - self.0.as_ptr() as usize;
        let consumed = if raw.get().starts_with(['[', '{']) {
            1
        } else {
            raw.get().len()
        };
        let at = position(self.0, start + consumed);
        anyhow::anyhow!("The JSON value could not be converted to {ty}. Path: {path} | {at}.")
    }

    fn record(&self, raw: &RawValue, kind: Record, path: &str) -> Result<Value> {
        ensure!(raw.get() != "null", kind.invalid());
        if !raw.get().starts_with('{') {
            return Err(self.conversion(raw, path, &format!("{NS}{kind:?}")));
        }
        let (required, optional) = kind.fields();
        let properties: Properties = serde_json::from_str(raw.get()).context(kind.invalid())?;
        let mut object = Map::new();
        let mut known = Vec::new();
        for (key, value) in properties.0 {
            let Some(&field) = required
                .iter()
                .chain(optional)
                .find(|name| name.eq_ignore_ascii_case(&key))
            else {
                continue;
            };
            ensure!(
                object.insert(field.to_owned(), Value::Null).is_none(),
                "Duplicate property '{key}' encountered during deserialization of type '{NS}{kind:?}'."
            );
            known.push((field, key, value));
        }
        for (field, key, value) in known {
            if field != "canApprove" {
                object[field] = self.field(value, kind, field, &format!("{path}.{key}"))?;
            }
        }
        let missing: Vec<_> = required
            .iter()
            .filter(|&&name| !object.contains_key(name))
            .take(5)
            .map(|name| format!("'{name}'"))
            .collect();
        ensure!(
            missing.is_empty(),
            "JSON deserialization for type '{NS}{kind:?}' was missing required properties including: {}.",
            missing.join(", ")
        );
        Ok(Value::Object(object))
    }

    fn field(&self, raw: &RawValue, parent: Record, name: &str, path: &str) -> Result<Value> {
        use Record::*;
        if raw.get() == "null"
            && !matches!(
                name,
                "version"
                    | "action"
                    | "replaceRequested"
                    | "hasKnownUnexportedContent"
                    | "hasNestedGroups"
            )
        {
            ensure!(
                matches!(
                    name,
                    "assets"
                        | "baseline"
                        | "target"
                        | "sha256"
                        | "textLibrary"
                        | "fontLibrary"
                        | "eventModule"
                        | "triggerModule"
                ) || matches!((parent, name), (Diagnostic, "sourcePath")),
                parent.invalid()
            );
            return Ok(Value::Null);
        }
        match (parent, name) {
            (Plan, "screens") => self.list(raw, ScreenPlan, path),
            (Plan, "assets") => self.list(raw, AssetPlan, path),
            (ScreenPlan, "edited" | "baseline" | "target") => self.record(raw, ScreenStamp, path),
            (AssetPlan, "edited" | "baseline" | "target") => self.record(raw, AssetStamp, path),
            (ScreenStamp, "files") => self.record(raw, FileHashes, path),
            (AssetStamp, "files") => self.list(raw, FileVersion, path),
            (_, "diagnostics") => self.list(raw, Diagnostic, path),
            (Plan, "version") => {
                let version = if raw.get().starts_with('"') {
                    let text: String = serde_json::from_str(raw.get())?;
                    text.parse::<i32>().ok()
                } else {
                    serde_json::from_str::<i32>(raw.get()).ok()
                };
                Ok(Value::from(version.ok_or_else(|| {
                    self.conversion(raw, path, "System.Int32")
                })?))
            }
            (_, "action") => {
                if let Ok(text) = serde_json::from_str::<String>(raw.get()) {
                    let action = text.trim().to_ascii_lowercase();
                    if matches!(action.as_str(), "blocked" | "create" | "replace") {
                        return Ok(Value::String(action));
                    }
                }
                Err(self.conversion(raw, path, &format!("{NS}ScreenAction")))
            }
            (_, "hasKnownUnexportedContent" | "hasNestedGroups" | "replaceRequested") => {
                serde_json::from_str::<bool>(raw.get())
                    .map(Value::Bool)
                    .map_err(|_| self.conversion(raw, path, "System.Boolean"))
            }
            (_, "changes" | "changedTargetFiles") => Ok(Value::from(
                serde_json::from_str::<Vec<String>>(raw.get()).context(parent.invalid())?,
            )),
            _ => serde_json::from_str::<String>(raw.get())
                .map(Value::String)
                .map_err(|_| self.conversion(raw, path, "System.String")),
        }
    }

    fn list(&self, raw: &RawValue, kind: Record, path: &str) -> Result<Value> {
        let rows: Vec<&RawValue> = serde_json::from_str(raw.get()).context(kind.invalid())?;
        rows.into_iter()
            .enumerate()
            .map(|(index, token)| self.record(token, kind, &format!("{path}[{index}]")))
            .collect::<Result<Vec<_>>>()
            .map(Value::Array)
    }
}

// A JSON object collected directly into a map would discard duplicate keys.
struct Properties<'a>(Vec<(String, &'a RawValue)>);

impl<'de> Deserialize<'de> for Properties<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Fields;
        impl<'de> Visitor<'de> for Fields {
            type Value = Properties<'de>;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an approved plan object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    fields.push(entry);
                }
                Ok(Properties(fields))
            }
        }
        deserializer.deserialize_map(Fields)
    }
}
