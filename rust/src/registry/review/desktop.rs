//! The desktop review token hashes a PascalCase document with numeric enums.
//! Keep that representation distinct from both the catalog and CLI output.
use super::{Entry, Registry, Result, Sha256, Value, json};
use crate::hash::sha256_hex;
use sha2::Digest;

pub(super) fn digest(
    registry: &Registry,
    selected_type: Option<&str>,
    entries: &[Entry],
    diagnostics: &[Value],
    evidence: &[Value],
) -> Result<[u8; 32]> {
    let entries: Vec<_> = entries
        .iter()
        .map(|item| describe(item, diagnostics))
        .collect();
    let mut evidence = evidence.to_vec();
    super::super::order_evidence(&mut evidence);
    let reviewed = json!({
        "Registry": sha256_hex(&registry.index_bytes()?),
        "RegistryDirectory": registry.root,
        "SelectedType": selected_type,
        "Entries": entries,
        "Diagnostics": diagnostics.iter().map(pascal).collect::<Vec<_>>(),
        "Evidence": evidence.iter().map(pascal).collect::<Vec<_>>(),
    });
    Ok(Sha256::digest(crate::wire::bytes(&reviewed)?).into())
}

fn describe(entry: &Entry, diagnostics: &[Value]) -> Value {
    let warnings: Vec<_> = diagnostics
        .iter()
        .filter(|issue| {
            issue["containedType"] == entry.metadata["containedType"] && issue["severity"] == 1
        })
        .map(pascal)
        .collect();
    // Managed package order is definition, optional decoded XML, then graphics.
    let rank = |path: &str| match path {
        "definition.json" => 0,
        "decoded.xml" => 1,
        _ => 2,
    };
    let mut files: Vec<_> = entry.files.iter().collect();
    files.sort_unstable_by(|(a, _), (b, _)| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.encode_utf16().cmp(b.encode_utf16()))
    });
    let files: Vec<_> = files
        .into_iter()
        .map(|(path, bytes)| json!({"RelativePath": path, "Sha256": sha256_hex(bytes)}))
        .collect();
    json!({
        "ContentHash": entry.metadata["contentHash"],
        "VersionGuid": entry.metadata["versionGuid"],
        "Warnings": warnings,
        "Files": files,
    })
}

// Capture diagnostics and dependency records have the same declaration
// order in the catalog and the review document, including nested references.
fn pascal(value: &Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.iter().map(pascal).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(field, item)| {
                    let mut field = field.clone();
                    if let Some(first) = field.get_mut(..1) {
                        first.make_ascii_uppercase();
                    }
                    (field, pascal(item))
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}
