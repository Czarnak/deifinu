//! Project only complete compiled lists. Failed records still participate in
//! identity checks: losing a candidate cannot make another candidate unique.
use super::*;
use anyhow::bail;
use serde_json::{Value, json};

mod localized;
mod mapping;
#[cfg(test)]
mod tests;
pub(super) use localized::{Texts, texts};

const TEXT_FILE: &str = "general/textListLibrary.rdf";
const GRAPHIC_FILE: &str = "graphics/graphicListLibrary.rdf";
const TEXT: u32 = 514;
const GRAPHIC: u32 = 521;
const METADATA: u32 = 0x00086b03;
const MAX_ROWS: usize = 100_000;
type Key = (u32, u32);

pub(super) struct ListWarning {
    pub code: &'static str,
    pub message: String,
}

impl ListWarning {
    fn resource(message: String) -> Self {
        Self {
            code: "compiled-resource",
            message,
        }
    }
}

enum Selection {
    Value(i32),
    Range(i32, i32),
    Default,
}

struct List {
    resources: u32,
    mode: &'static str,
    slots: Vec<(u32, Selection)>,
}

#[derive(Default)]
struct Library {
    records: BTreeMap<Key, Option<List>>,
    unverified: bool,
    invalid_collections: usize,
}

impl Library {
    fn text_collections(&self) -> HashSet<u32> {
        self.records
            .values()
            .flatten()
            .map(|list| list.resources)
            .collect()
    }
}

/// Match a page by its numeric IDs and report whether lists reference it.
pub(super) fn text_page_selector(
    files: &BTreeMap<String, Vec<u8>>,
    start: Instant,
) -> Result<impl Fn(&str) -> Option<(Key, bool)> + use<>> {
    let mut collections = HashSet::new();
    if let Some((_, data)) = files
        .iter()
        .find(|(path, _)| path.eq_ignore_ascii_case(TEXT_FILE))
    {
        // Leave malformed catalog reporting to project(), as for catalogs
        // without any translation page candidates.
        if let Ok(library) = read(data, TEXT, start) {
            collections = library.text_collections();
        }
        check(start)?;
    }
    Ok(move |name: &str| {
        // TryReadPageIds compares the filename prefix using ordinal casing.
        name.strip_prefix("general/textLibrary_")?;
        let ids = localized::page_ids(name)?;
        Some((ids, collections.contains(&ids.0)))
    })
}

pub(super) fn project(
    files: &BTreeMap<String, Vec<u8>>,
    identity: &identity::Identity,
    graphics: &Value,
    start: Instant,
    warnings: &mut Vec<ListWarning>,
) -> Result<Option<Value>> {
    check(start)?;
    // The Saved snapshot rejects case-insensitive duplicate paths.
    let find = |name: &str| {
        files
            .iter()
            .find_map(|(path, data)| path.eq_ignore_ascii_case(name).then_some(data))
    };
    let text = find(TEXT_FILE);
    let graphic = find(GRAPHIC_FILE);
    if text.is_none() && graphic.is_none() {
        return Ok(None);
    }
    let mut result = json!({"schemaVersion":"0.4","textLists":{},"graphicLists":{}});
    let mut remaining = 16 * MIB;
    if let Some(data) = text
        && let Some(library) = project_library(data, TEXT, start, warnings)?
    {
        let collections = library.text_collections();
        let pages = localized::read(files, Some(&collections), start)?;
        mapping::attach(
            library,
            identity,
            mapping::Resources::Text(&pages),
            &mut result,
            &mut remaining,
            start,
            warnings,
        )?;
    }
    if let Some(data) = graphic
        && let Some(library) = project_library(data, GRAPHIC, start, warnings)?
    {
        let images = mapping::graphic_keys(graphics);
        mapping::attach(
            library,
            identity,
            mapping::Resources::Graphic(&images),
            &mut result,
            &mut remaining,
            start,
            warnings,
        )?;
    }
    // Account for escaped JSON strings without allocating a second copy.
    serde_json::to_writer(JsonLimit(16 * MIB, std::io::sink()), &result)
        .context("Compiled lists exceed the bundle size limit.")?;
    check(start)?;
    Ok(Some(result))
}

fn table<'a>(record: &catalog::Record<'a>, minimum: usize) -> Result<(catalog::Reader<'a>, usize)> {
    ensure!(
        record.layout == 0x02180014 && record.instance <= i32::MAX as u32,
        "Unsupported RDF list or text catalog."
    );
    let mut table = record.payload();
    ensure!(
        table.word()? == METADATA,
        "Unsupported RDF list or text metadata."
    );
    let count = table.count(MAX_ROWS, minimum)?;
    Ok((table, count))
}

fn list_roots(data: &[u8], kind: u32, start: Instant) -> Result<Vec<catalog::Record<'_>>> {
    let roots = catalog::roots(data, false, start)?;
    ensure!(
        roots.iter().all(|r| r.kind == kind),
        "The RDF list file contains an unexpected root catalog."
    );
    ensure!(
        roots.iter().all(|r| r.layout == 0x02180014),
        "RDF root catalog {kind} uses an unsupported layout."
    );
    Ok(roots)
}

// Keep independent catalogs usable. A required list that was lost here is
// diagnosed by dependency validation. Never suppress time or row limits.
fn project_library(
    data: &[u8],
    kind: u32,
    start: Instant,
    warnings: &mut Vec<ListWarning>,
) -> Result<Option<Library>> {
    match list_roots(data, kind, start) {
        Ok(roots) => read_collections(roots, kind, start).map(Some),
        Err(error) => {
            check(start)?;
            warnings.push(ListWarning {
                code: "list-catalog-invalid",
                message: error.to_string(),
            });
            Ok(None)
        }
    }
}

fn read(data: &[u8], kind: u32, start: Instant) -> Result<Library> {
    read_collections(list_roots(data, kind, start)?, kind, start)
}

fn read_collections(roots: Vec<catalog::Record<'_>>, kind: u32, start: Instant) -> Result<Library> {
    let mut library = Library::default();
    let mut slots = 0;
    for root in roots {
        check(start)?;
        let Ok((mut rows, count)) = table(&root, 26) else {
            library.unverified = true;
            library.invalid_collections += 1;
            continue;
        };
        ensure!(
            library.records.len() + count <= MAX_ROWS,
            "Too many RDF lists."
        );
        // Check the whole framing before accepting any IDs from this collection.
        let frames = (0..count).map(|_| rows.frame()).collect::<Result<Vec<_>>>();
        let Ok(frames) = frames.and_then(|frames| rows.end().map(|()| frames)) else {
            library.unverified = true;
            library.invalid_collections += 1;
            continue;
        };
        for mut frame in frames {
            check(start)?;
            let Ok(id) = frame.id() else {
                library.unverified = true;
                continue;
            };
            let key = (root.instance, id);
            if let Some(duplicate) = library.records.get_mut(&key) {
                *duplicate = None;
                continue;
            }
            let list = read_list(frame, kind).ok();
            if let Some(list) = &list {
                slots += list.slots.len();
                ensure!(slots <= MAX_ROWS, "Too many compiled RDF list slots.");
            }
            library.records.insert(key, list);
        }
    }
    check(start)?;
    Ok(library)
}

fn read_list(mut row: catalog::Reader<'_>, kind: u32) -> Result<List> {
    let resources = row.id()?;
    ensure!(row.read(5)? == [0; 5], "Unsupported list flags.");
    let mode = match row.byte()? {
        0 => "value",
        1 if kind == TEXT => "bit-number",
        2 if kind == TEXT => "bit",
        _ => bail!("Unsupported list mode."),
    };
    ensure!(
        row.read(3)? == [0; 3] && row.word()? as usize == row.remaining(),
        "Invalid list entry block."
    );
    let count = row.count(MAX_ROWS, 10)?;
    let mut slots = Vec::with_capacity(count);
    let mut default = false;
    for _ in 0..count {
        row.word()?; // Slot identity does not participate in lookup.
        let flags = row.byte()?;
        let id = row.id()?;
        let selection = match flags {
            0 => Selection::Value(row.word()? as i32),
            1 if mode == "value" => {
                let alternate = row.word()? as i32;
                let from = row.word()? as i32;
                let to = row.word()? as i32;
                ensure!(
                    alternate == from && from <= to,
                    "Ambiguous or inverted RDF list range."
                );
                Selection::Range(from, to)
            }
            128 if !default => {
                default = true;
                Selection::Default
            }
            _ => bail!("Unsupported or repeated RDF list selection."),
        };
        ensure!(row.byte()? == 0, "Unsupported list entry flags.");
        slots.push((id, selection));
    }
    row.end()?;
    Ok(List {
        resources,
        mode,
        slots,
    })
}
