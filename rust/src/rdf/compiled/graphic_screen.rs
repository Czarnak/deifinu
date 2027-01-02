//! Read the graphic references needed for the name join. Script triggers,
//! converter conditions and expressions are data, never evaluated.
use crate::rdf::{
    MIB,
    catalog::{self, Reader},
};
use anyhow::{Context, Result, bail, ensure};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Instant;

#[derive(Default)]
pub(super) struct Compiled {
    pub statics: HashMap<(String, &'static str), u32>,
    pub converters: HashMap<(String, &'static str), Converter>,
    pub ambiguous: HashSet<String>,
}

pub(super) struct Converter {
    pub kind: u8,
    pub default: Option<u32>,
    pub entries: Arc<[Option<u32>]>,
}

const RECORDS: usize = 65_536;
const NESTED: usize = 4_096;
const GRAPHIC: u32 = 242;
const ALTERNATE: u32 = 166;
const NAME: u32 = 2;

fn screen_catalogs(bytes: &[u8], start: Instant) -> Result<Vec<catalog::Record<'_>>> {
    ensure!(
        bytes.len() <= 32 * MIB,
        "RDF input exceeds the 32 MiB file limit."
    );
    let roots = catalog::roots(bytes, false, start)?;
    let mut records = roots.len();
    let mut screen = None;
    for root in roots {
        // Validate every root, including unrelated descriptors. Only the screen
        // children used below must have a recognized property-table layout.
        match (root.kind, root.layout) {
            (273 | 512, _) => {
                let children = root.children()?;
                records += children.len();
                ensure!(records <= 100_000, "Too many RDF catalog records.");
                if root.kind == 273 {
                    ensure!(screen.is_none(), "Ambiguous compiled screen catalog.");
                    screen = Some(children);
                }
            }
            (26, 0x0418001d)
            | (27 | 29, 0x0318001d)
            | (321, 0x02000010)
            | (322, 0x01000010)
            | (514 | 521, 0x02180014) => {}
            _ => bail!("RDF root catalog {} uses an unsupported layout.", root.kind),
        }
    }
    screen.context("Missing compiled screen catalog.")
}

pub(super) fn read(bytes: &[u8], collection: u32, start: Instant) -> Result<Compiled> {
    ensure!(
        (1..=i32::MAX as u32).contains(&collection),
        "Invalid graphic collection ID."
    );
    let children = screen_catalogs(bytes, start)?;
    let mut result = Compiled::default();
    let mut items = HashMap::new();
    let mut names = HashSet::new();
    for (kind, parts) in [(274, false), (288, true)] {
        let mut reader = catalog::unique(&children, kind, 0x06000010)?.payload();
        let count = reader.count(RECORDS, if parts { 22 } else { 13 })?;
        for _ in 0..count {
            if parts {
                reader.read(8)?; // Parent item and property.
                optional_name(&mut reader)?;
            }
            reader.read(5)?; // Item type and flags.
            let id = reader.word()?;
            let item = properties(&mut reader, collection)?;
            ensure!(
                items.insert(id, item.name).is_none(),
                "Duplicate screen item element ID {id}."
            );
            if let Some(name) = item.name {
                if !names.insert(name) {
                    result.ambiguous.insert(name.to_owned());
                }
                for (property, image) in [
                    ("Graphic", item.graphic),
                    ("AlternateGraphic", item.alternate),
                ] {
                    if let Some(image) = image {
                        result.statics.insert((name.to_owned(), property), image);
                    }
                }
            }
        }
        reader.end()?;
    }

    let bindings = bindings(catalog::unique(&children, 275, 0x0b000010)?.payload())?;
    if !bindings.is_empty() {
        let requested = bindings.iter().map(|b| b.converter).collect();
        let tables = converters(
            catalog::unique(&children, 293, 0x04000010)?.payload(),
            collection,
            &requested,
        )?;
        // Group by numeric target before cloning any item names. A converter
        // shared by many targets also shares one immutable array of slots.
        let mut targets = HashMap::new();
        for binding in bindings {
            targets
                .entry((binding.item, binding.property))
                .and_modify(|previous| *previous = None)
                .or_insert(Some(binding));
        }
        for ((item, property), binding) in targets {
            let Some(&Some(name)) = items.get(&item) else {
                continue;
            };
            let Some(binding) = binding else {
                result.ambiguous.insert(name.to_owned());
                continue;
            };
            if let Some(table) = tables.get(&binding.converter) {
                result.converters.insert(
                    (name.to_owned(), property),
                    Converter {
                        kind: binding.kind,
                        default: table.default,
                        entries: table.entries.clone(),
                    },
                );
            }
        }
    }
    Ok(result)
}

#[derive(Default)]
struct Item<'a> {
    name: Option<&'a str>,
    graphic: Option<u32>,
    alternate: Option<u32>,
}

fn properties<'a>(reader: &mut Reader<'a>, collection: u32) -> Result<Item<'a>> {
    let mut item = Item::default();
    let mut projected = HashSet::new();
    for _ in 0..reader.count(NESTED, 6)? {
        let key = reader.word()?;
        let value = value(reader, collection)?;
        optional_name(reader)?;
        if matches!(key, NAME | GRAPHIC | ALTERNATE) {
            ensure!(projected.insert(key), "Duplicate projected property {key}.");
        }
        match key {
            NAME => item.name = value.text.filter(|name| !name.is_empty()),
            GRAPHIC => item.graphic = value.graphic,
            ALTERNATE => item.alternate = value.graphic,
            _ => {}
        }
    }
    Ok(item)
}

struct Binding {
    item: u32,
    property: &'static str,
    kind: u8,
    converter: u32,
}

fn bindings(mut reader: Reader<'_>) -> Result<Vec<Binding>> {
    let mut bindings = Vec::new();
    for _ in 0..reader.count(RECORDS, 11)? {
        let item = reader.word()?;
        let property = reader.word()?;
        optional_name(&mut reader)?;
        let kind = reader.byte()?;
        match kind {
            1 => {
                reference(&mut reader)?;
                reader.read(3)?; // Direct, quality and direction flags.
            }
            2 => {
                for _ in 0..reader.count(NESTED, 5)? {
                    sized_record(&mut reader)?;
                }
                chrom_id(&mut reader)?;
            }
            3 => {
                chrom_id(&mut reader)?;
                chrom_id(&mut reader)?;
            }
            4 => {
                reader.read(8)?;
                optional_name(&mut reader)?;
            }
            6 => {
                value(&mut reader, 0)?;
                value(&mut reader, 0)?;
                reader.read(2)?;
            }
            7 => {
                for _ in 0..reader.count(NESTED, 1)? {
                    chrom_id(&mut reader)?;
                }
            }
            _ => bail!("Unsupported screen binding type {kind}."),
        }
        let converter = chrom_id(&mut reader)?.object;
        if matches!(kind, 1 | 7) {
            let property = match property {
                GRAPHIC => "Graphic",
                ALTERNATE => "AlternateGraphic",
                _ => continue,
            };
            bindings.push(Binding {
                item,
                property,
                kind,
                converter,
            });
        }
    }
    reader.end()?;
    Ok(bindings)
}

struct Table {
    default: Option<u32>,
    entries: Arc<[Option<u32>]>,
}

fn converters(
    mut reader: Reader<'_>,
    collection: u32,
    requested: &HashSet<u32>,
) -> Result<HashMap<u32, Table>> {
    let mut tables = HashMap::new();
    let mut ids = HashSet::new();
    for _ in 0..reader.count(RECORDS, 11)? {
        let id = reader.word()?;
        ensure!(
            id != 0 && ids.insert(id),
            "Invalid or duplicate graphic converter ID {id}."
        );
        let condition = reader.byte()?;
        ensure!(
            matches!(condition, 1 | 4..=6),
            "Unsupported value converter condition {condition}."
        );
        let default = value(&mut reader, collection)?.graphic;
        let count = reader.count(NESTED, 6)?;
        let mut slots = requested.contains(&id).then(|| Vec::with_capacity(count));
        for _ in 0..count {
            let mut slot = sized_record(&mut reader)?;
            if let Some(entries) = &mut slots {
                let image = match slot.byte()? {
                    1..=3 => {
                        let image = value(&mut slot, collection)?.graphic;
                        slot.byte()?; // Flashing flag.
                        value(&mut slot, collection)?; // Independent alternate value.
                        slot.byte()?; // Flashing rate. Ignore conditions inside this frame.
                        image
                    }
                    _ => None,
                };
                entries.push(image);
            }
        }
        reader.text()?; // Optional expression source.
        if let Some(entries) = slots {
            tables.insert(
                id,
                Table {
                    default,
                    entries: entries.into(),
                },
            );
        }
    }
    reader.end()?;
    Ok(tables)
}

fn sized_record<'a>(reader: &mut Reader<'a>) -> Result<Reader<'a>> {
    let size = reader.word()? as usize;
    ensure!(
        size >= 5 && size - 4 <= reader.remaining(),
        "A screen record extends outside its catalog."
    );
    reader.slice(size - 4)
}

fn optional_name(reader: &mut Reader<'_>) -> Result<()> {
    match reader.byte()? {
        0 => {}
        1 => {
            reader.text()?;
        }
        _ => bail!("Unsupported screen property or name flags."),
    }
    Ok(())
}

fn reference(reader: &mut Reader<'_>) -> Result<()> {
    ensure!(reader.byte()? == 1, "Unsupported screen reference type.");
    chrom_id(reader)?;
    Ok(())
}

#[derive(Default)]
struct Value<'a> {
    text: Option<&'a str>,
    graphic: Option<u32>,
}

fn value<'a>(reader: &mut Reader<'a>, collection: u32) -> Result<Value<'a>> {
    let mut value = Value::default();
    match reader.byte()? {
        1 | 6 => {
            reader.read(1)?;
        }
        3 | 7 => {
            reader.read(2)?;
        }
        4 | 8 | 10 => {
            reader.read(4)?;
        }
        11 => {
            reader.read(8)?;
        }
        14 => value.text = Some(reader.text()?),
        26 => {
            let id = chrom_id(reader)?;
            if id.flags & 14 == 6
                && id.object == collection
                && (1..=i32::MAX as u32).contains(&id.element)
            {
                value.graphic = Some(id.element);
            }
        }
        36 | 40 => {
            let count = reader.count(RECORDS, 4)?;
            reader.read(count * 4)?;
        }
        59 => {
            for _ in 0..reader.count(RECORDS, 2)? {
                reference(reader)?;
            }
        }
        kind => bail!("Unsupported screen property value type {kind}."),
    }
    Ok(value)
}

struct ChromId {
    flags: u8,
    object: u32,
    element: u32,
}

fn chrom_id(reader: &mut Reader<'_>) -> Result<ChromId> {
    let flags = reader.byte()?;
    ensure!(flags <= 15, "Unsupported screen identifier flags.");
    if flags & 1 != 0 {
        reader.word()?; // System ID varies across targets.
    }
    let object = if flags & 2 != 0 { reader.word()? } else { 0 };
    let element = if flags & 4 != 0 { reader.word()? } else { 0 };
    if flags & 8 != 0 {
        reader.word()?;
    }
    Ok(ChromId {
        flags,
        object,
        element,
    })
}

#[cfg(test)]
pub(super) fn static_fixture(collection: u32, id: u32, item: &str) -> Vec<u8> {
    tests::screen(
        vec![tests::item(10, item, Some((242, collection, id)))],
        vec![],
        vec![],
        vec![],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(values: &[u32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    pub(super) fn screen(
        items: Vec<Vec<u8>>,
        parts: Vec<Vec<u8>>,
        bindings: Vec<Vec<u8>>,
        converters: Vec<Vec<u8>>,
    ) -> Vec<u8> {
        let mut directory = Vec::new();
        let mut records = Vec::new();
        // One screen root at byte 53, then four nested directory entries.
        for (kind, layout, rows) in [
            (274, 0x06000010, items),
            (288, 0x06000010, parts),
            (275, 0x0b000010, bindings),
            (293, 0x04000010, converters),
        ] {
            directory.extend(words(&[kind, 0, 53 + 68 + records.len() as u32]));
            let mut payload = words(&[rows.len() as u32]);
            for row in rows {
                if kind == 288 {
                    payload.extend(words(&[0, 201]));
                    payload.push(0);
                }
                payload.extend(row);
            }
            records.extend(words(&[layout, payload.len() as u32, kind, 0]));
            records.extend(payload);
        }
        let size = records.len() as u32;
        let mut file = b"RDF\0\x15\0\x02\x01\x0a\x09\0\0\0\x03\0\0\0".to_vec();
        file.extend(words(&[35, 0x01010020, 68 + size, 0, 0, 1, 273, 11, 53]));
        file.extend(words(&[0x01010044, size, 273, 11, 4]));
        file.extend(directory);
        file.extend(records);
        file
    }

    fn graphic(collection: u32, id: u32) -> Vec<u8> {
        if id == 0 {
            return vec![1, 0];
        }
        let mut value = vec![26, 7];
        value.extend(words(&[3, collection, id]));
        value
    }

    pub(super) fn item(id: u32, name: &str, image: Option<(u32, u32, u32)>) -> Vec<u8> {
        let mut row = words(&[1]);
        row.push(0);
        row.extend(words(&[id, 1 + u32::from(image.is_some()), 2]));
        assert!(name.len() < 128);
        row.extend([14, name.len() as u8]);
        row.extend(name.as_bytes());
        row.push(0);
        if let Some((property, collection, image)) = image {
            row.extend(words(&[property]));
            row.extend(graphic(collection, image));
            row.push(0);
        }
        row
    }

    fn binding(id: u32, kind: u8, converter: u32) -> Vec<u8> {
        let mut row = words(&[id, 242]);
        row.extend([0, kind]);
        match kind {
            1 => row.extend([1, 0, 0, 0, 0]),
            7 => row.extend(words(&[0])),
            _ => {}
        }
        row.push(3);
        row.extend(words(&[u32::MAX, converter]));
        row
    }

    fn table(id: u32, default: u32, entries: &[u32]) -> Vec<u8> {
        let mut row = words(&[id]);
        row.push(5);
        row.extend(graphic(257, default));
        row.extend(words(&[entries.len() as u32]));
        for &image in entries {
            let mut slot = vec![3];
            slot.extend(graphic(257, image));
            slot.extend([0, 14, 0, 1]);
            slot.extend([0; 16]); // Range condition.
            row.extend(words(&[4 + slot.len() as u32]));
            row.extend(slot);
        }
        row.push(0);
        row
    }

    #[test]
    fn static_tag_and_expression_keep_default_and_empty_slots_in_order() -> Result<()> {
        let file = screen(
            vec![
                item(10, "Logo", Some((242, 257, 20))),
                item(30, "Lamp", None),
            ],
            vec![item(40, "Expression lamp", Some((166, 257, 21)))],
            vec![binding(30, 1, 45), binding(40, 7, 46)],
            vec![table(45, 50, &[0, 51, 52]), table(46, 60, &[61])],
        );
        let result = read(&file, 257, Instant::now())?;
        assert!(result.ambiguous.is_empty());
        assert_eq!(result.statics[&("Logo".into(), "Graphic")], 20);
        assert_eq!(
            result.statics[&("Expression lamp".into(), "AlternateGraphic")],
            21
        );
        let tag = &result.converters[&("Lamp".into(), "Graphic")];
        assert_eq!((tag.kind, tag.default), (1, Some(50)));
        assert_eq!(&*tag.entries, &[None, Some(51), Some(52)]);
        let expr = &result.converters[&("Expression lamp".into(), "Graphic")];
        assert_eq!((expr.kind, expr.default), (7, Some(60)));
        assert_eq!(&*expr.entries, &[Some(61)]);
        let other = read(&file, 258, Instant::now())?;
        assert!(other.statics.is_empty());
        assert!(
            other
                .converters
                .values()
                .all(|c| c.default.is_none() && c.entries.iter().all(Option::is_none))
        );
        Ok(())
    }

    #[test]
    fn repeated_part_names_and_duplicate_binding_targets_are_ambiguous() -> Result<()> {
        let file = screen(
            vec![
                item(1, "Repeated", Some((242, 257, 20))),
                item(2, "Lamp", None),
            ],
            vec![item(3, "Repeated", None)],
            vec![binding(2, 1, 45), binding(2, 7, 45)],
            vec![table(45, 50, &[51])],
        );
        let result = read(&file, 257, Instant::now())?;
        assert_eq!(
            result.ambiguous,
            HashSet::from(["Repeated".into(), "Lamp".into()])
        );
        assert!(result.converters.is_empty());
        Ok(())
    }

    #[test]
    fn unsupported_slots_do_not_shift_later_entries_or_read_unrequested_rows() -> Result<()> {
        let mut requested = table(45, 50, &[51, 52]);
        requested[27] = 9;
        let mut unused = table(46, 60, &[61]);
        unused[28] = 255; // Unknown value type in an unreferenced converter.
        let file = screen(
            vec![item(1, "Lamp", None)],
            vec![],
            vec![binding(1, 1, 45)],
            vec![requested, unused],
        );
        let result = read(&file, 257, Instant::now())?;
        let tag = &result.converters[&("Lamp".into(), "Graphic")];
        assert_eq!(&*tag.entries, &[None, Some(52)]);
        Ok(())
    }

    #[test]
    fn validates_collection_and_identifier_range_and_rejects_truncation() -> Result<()> {
        let file = static_fixture(257, u32::MAX, "Logo");
        assert!(read(&file, 257, Instant::now())?.statics.is_empty());
        assert!(read(&file, 0, Instant::now()).is_err());
        assert!(read(&file[..file.len() - 1], 257, Instant::now()).is_err());
        let mut invalid = item(1, "Logo", Some((242, 257, 20)));
        let flags = invalid.len() - 14;
        invalid[flags] = 16;
        let file = screen(vec![invalid], vec![], vec![], vec![]);
        assert!(read(&file, 257, Instant::now()).is_err());
        Ok(())
    }

    #[test]
    fn rejects_duplicate_ids_unknown_types_and_rows_that_cross_slot_boundaries() {
        let lamp = item(1, "Lamp", None);
        let mut malformed = table(45, 50, &[51, 52]);
        // Size includes its own four bytes. A short frame cannot consume the next slot.
        malformed[23..27].copy_from_slice(&6u32.to_le_bytes());
        for file in [
            screen(vec![lamp.clone()], vec![lamp.clone()], vec![], vec![]),
            screen(vec![lamp.clone()], vec![], vec![binding(1, 5, 45)], vec![]),
            screen(
                vec![lamp.clone()],
                vec![],
                vec![binding(1, 1, 45)],
                vec![malformed],
            ),
            screen(
                vec![lamp],
                vec![],
                vec![binding(1, 1, 45)],
                vec![table(45, 50, &[]), table(45, 51, &[])],
            ),
        ] {
            assert!(read(&file, 257, Instant::now()).is_err());
        }
    }
}
