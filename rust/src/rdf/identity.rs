use super::catalog::{roots, unique};
use anyhow::{Result, bail, ensure};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

pub(super) struct Identity {
    pub screen: HashMap<u32, String>,
    pub faceplates: HashMap<u32, String>,
    pub elements: HashMap<u32, HashMap<u32, String>>,
    pub system: u32,
    pub collection: Option<u32>,
    pub names: HashMap<u32, String>,
}

pub(super) fn identify(file: &[u8], start: Instant) -> Result<Identity> {
    let records = roots(file, false, start)?;
    ensure!(
        records
            .iter()
            .all(|r| matches!((r.kind, r.layout), (26, 0x0418001d) | (27 | 29, 0x0318001d))),
        "Unexpected RDF identification layout."
    );
    let mut objects = unique(&records, 26, 0x0418001d)?.payload();
    objects.read(13)?;
    let mut ids = HashSet::new();
    let mut graphics = None;
    let mut screen = HashMap::new();
    let mut faceplates = HashMap::new();
    let mut groups = HashMap::<u32, HashMap<u32, String>>::new();
    for _ in 0..objects.count(65536, 1)? {
        let mut row = objects.frame()?;
        let id = row.id()?;
        ensure!(ids.insert(id), "Duplicate RDF object ID.");
        let kind = row.u16()?;
        if matches!(kind, 3 | 7 | 82) {
            row.read(6)?;
            let name = row.text()?;
            if kind == 82 {
                ensure!(
                    graphics.replace(id).is_none(),
                    "Ambiguous graphic collection."
                );
            } else {
                ensure!(!name.is_empty(), "Missing RDF screen or faceplate name.");
                if kind == 3 {
                    screen.insert(id, name.to_owned());
                } else {
                    faceplates.insert(id, name.to_owned());
                }
            }
        }
    }
    objects.end()?;
    let mut elements = unique(&records, 27, 0x0318001d)?.payload();
    elements.read(13)?;
    let mut remaining = 65536;
    let mut names = HashMap::new();
    let mut collections = HashSet::new();
    for _ in 0..elements.count(65536, 1)? {
        let mut collection = elements.frame()?;
        let id = collection.id()?;
        ensure!(collections.insert(id), "Duplicate RDF collection ID.");
        let mut seen = HashSet::new();
        let count = collection.count(remaining, 14)?;
        remaining -= count;
        for _ in 0..count {
            let element = collection.id()?;
            ensure!(seen.insert(element), "Duplicate RDF element ID.");
            collection.read(4)?;
            let name = collection.text()?;
            groups
                .entry(id)
                .or_default()
                .insert(element, name.to_owned());
            if Some(id) == graphics {
                names.insert(element, name.to_owned());
            }
            match collection.byte()? {
                0 => {}
                128 => {
                    for _ in 0..collection.u16()? {
                        collection.read(4)?;
                        collection.text()?;
                    }
                }
                _ => bail!("Unsupported RDF element flags."),
            }
            for _ in 0..collection.count(65536, 3)? {
                collection.text()?;
                collection.read(2)?;
            }
        }
        collection.end()?;
    }
    elements.end()?;
    Ok(Identity {
        screen,
        faceplates,
        elements: groups,
        system: 3, // Legacy compile without general/main.rdf.
        collection: graphics,
        names,
    })
}

pub(super) fn verify_main(file: &[u8], expected: Option<&str>, start: Instant) -> Result<u32> {
    let records = roots(file, true, start)?;
    let catalog = unique(&records, 1, 0x03000010)?;
    ensure!(catalog.instance == 0, "Invalid main catalog instance.");
    let mut reader = catalog.payload();
    let software = reader.text()?;
    let system = reader.word()?;
    reader.read(9)?;
    reader.end()?;
    ensure!(
        !software.trim().is_empty() && !matches!(system, 0 | u32::MAX),
        "Invalid resource system identity."
    );
    ensure!(
        expected.is_none_or(|name| name == software),
        "The catalog and manifest identify different HMI software."
    );
    Ok(system)
}

pub(super) struct Manifest {
    pub project: Option<String>,
    pub software: Option<String>,
}

pub(super) fn manifest(bytes: &[u8]) -> Result<Manifest> {
    let text = std::str::from_utf8(bytes)?;
    let document = roxmltree::Document::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            nodes_limit: 100_000,
            ..Default::default()
        },
    )?;
    let root = document.root_element();
    ensure!(
        root.tag_name().name() == "DownloadTask",
        "Unexpected Saved compile manifest."
    );
    let mut entries = root.children().filter(|n| {
        n.is_element()
            && n.tag_name().name() == "ProjectInfo"
            && n.tag_name().namespace() == root.tag_name().namespace()
    });
    let entry = entries.next();
    let field = |key: &str| {
        entry
            .and_then(|n| n.attribute(key))
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
    };
    ensure!(
        entries.next().is_none(),
        "Ambiguous Saved project metadata."
    );
    Ok(Manifest {
        project: field("ESProjectName"),
        software: field("ESDeviceName"),
    })
}
