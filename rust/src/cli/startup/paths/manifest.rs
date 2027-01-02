use super::{PACKAGE, decode, plain, read_handle};
use roxmltree::{Document, Node};
use std::fs;
use std::io::Read;
use std::path::Path;

const NUSPEC: &str = "http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd";
const MAX_CHARS: usize = 1024 * 1024;

pub(super) fn verified(root: &Path, current: &Path) -> bool {
    let directory = |path| fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && plain(&m));
    let file = |path| fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && plain(&m));
    if !directory(root)
        || !directory(current)
        || !file(root.join("Update.exe"))
        || !file(current.join("Deifinu.exe"))
    {
        return false;
    }

    let Ok(handle) = read_handle(&current.join("sq.version")) else {
        return false;
    };
    let mut bytes = Vec::new();
    if handle
        .take((MAX_CHARS * 4 + 5) as u64)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return false;
    }
    let Some(xml) = decode(&bytes) else {
        return false;
    };
    xml.encode_utf16().count() <= MAX_CHARS && valid_manifest(&xml) == Some(true)
}

fn unique<'a, 'input>(node: Node<'a, 'input>, field: &str) -> Option<Node<'a, 'input>> {
    let mut matches = node.children().filter(|n| n.has_tag_name((NUSPEC, field)));
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn valid_manifest(xml: &str) -> Option<bool> {
    // roxmltree's default parser rejects DTDs, including empty declarations.
    let document = Document::parse(xml).ok()?;
    let package = document.root_element();
    if !package.has_tag_name((NUSPEC, "package")) {
        return None;
    }
    let metadata = unique(package, "metadata")?;
    let field = |key| {
        let value: String = unique(metadata, key)?
            .descendants()
            .filter(|n| n.is_text())
            .filter_map(|n| n.text())
            .collect();
        Some(value.trim().to_owned())
    };
    let version = field("version")?;
    Some(
        field("id")? == PACKAGE
            && field("mainExe")? == "Deifinu.exe"
            && field("rid")? == "win-x64"
            && valid_version(&version)
            && field("channel")?
                == if version.contains('-') {
                    "beta"
                } else {
                    "stable"
                },
    )
}

// Keep the updater's exact version grammar. It forbids build metadata but
// accepts leading zeroes in prerelease identifiers.
fn valid_version(version: &str) -> bool {
    let (release, preview) = version
        .split_once('-')
        .map_or((version, None), |(v, p)| (v, Some(p)));
    release.split('.').count() == 3
        && release.split('.').all(|n| {
            !n.is_empty()
                && (n.len() == 1 || !n.starts_with('0'))
                && n.bytes().all(|b| b.is_ascii_digit())
        })
        && preview.is_none_or(|p| {
            p.split('.').all(|part| {
                !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        })
}
