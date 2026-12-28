//! Translation pages are tied to both numeric identifiers in the filename
//! and the matching parent/child catalog identities inside that same file.
use super::*;
use icu_locale_core::LanguageIdentifier;
use std::sync::LazyLock;

static CULTURES: LazyLock<HashMap<u32, String>> = LazyLock::new(|| {
    let ids: BTreeMap<&str, u32> =
        serde_json::from_str(include_str!("../../render/language_ids.json"))
            .expect("Windows LCID table");
    ids.into_iter()
        .filter_map(|(name, id)| {
            let culture = name.parse::<LanguageIdentifier>().ok()?;
            // The bundle contract admits language, script and region only.
            (culture.variants.is_empty() && culture.language.as_str().len() <= 3)
                .then(|| (id, culture.to_string()))
        })
        .collect()
});

#[derive(Default)]
pub(in crate::rdf) struct Texts {
    translations: HashMap<Key, Value>,
    damaged: HashSet<Key>,
    unknown_locale: HashSet<Key>,
    invalid_collections: HashSet<u32>,
}

impl Texts {
    /// Faceplate references must retain *all* translations. A list can use
    /// the recognized locales if an additional page uses an unknown LCID.
    pub(in crate::rdf) fn get(&self, collection: u32, element: u32) -> Option<&Value> {
        if self.unknown_locale.contains(&(collection, element)) {
            return None;
        }
        self.for_list(collection, element)
    }

    pub(super) fn for_list(&self, collection: u32, element: u32) -> Option<&Value> {
        let key = (collection, element);
        if self.invalid_collections.contains(&collection) || self.damaged.contains(&key) {
            return None;
        }
        self.translations.get(&key)
    }

    fn add_page(
        &mut self,
        data: &[u8],
        collection: u32,
        locale: u32,
        start: Instant,
        consumed: &mut usize,
    ) -> Result<()> {
        let roots = catalog::roots(data, false, start)?;
        ensure!(
            roots.len() == 1 && roots[0].kind == 512 && roots[0].instance == collection,
            "RDF text collection mismatch."
        );
        let children = roots[0].children()?;
        ensure!(
            children.len() == 1
                && matches!(children[0].kind, 513 | 520)
                && children[0].instance == locale,
            "RDF text language mismatch."
        );
        let (mut page, count) = table(&children[0], 7)?;
        *consumed += count;
        ensure!(*consumed <= 2 * MAX_ROWS, "Too many RDF text entries.");
        let culture = CULTURES.get(&locale);
        let mut ids = HashSet::with_capacity(count);
        for _ in 0..count {
            let mut row = page.frame()?;
            let id = row.id()?;
            let key = (collection, id);
            let Ok(value) = read_text(row) else {
                self.damaged.insert(key);
                continue;
            };
            if !ids.insert(id) {
                self.damaged.insert(key);
            } else if let Some(name) = culture {
                let map = self
                    .translations
                    .entry(key)
                    .or_insert_with(|| json!({}))
                    .as_object_mut()
                    .unwrap();
                if map
                    .insert(name.clone(), Value::String(value.to_owned()))
                    .is_some()
                {
                    self.damaged.insert(key);
                }
            } else {
                self.unknown_locale.insert(key);
            }
        }
        page.end()
    }
}

fn read_text<'a>(mut row: catalog::Reader<'a>) -> Result<&'a str> {
    let value = row.text()?;
    ensure!(row.byte()? == 1, "Unsupported RDF text metadata.");
    row.end()?;
    Ok(value)
}

fn page_ids(path: &str) -> Option<(u32, u32)> {
    fn number(part: &str) -> Option<u32> {
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        part.parse::<i32>().ok().map(|n| n as u32)
    }
    let normalized = path.to_ascii_lowercase();
    let (a, b) = normalized
        .strip_prefix("general/textlibrary_")?
        .strip_suffix(".rdf")?
        .split_once('_')?;
    Some((number(a)?, number(b)?))
}

pub(in crate::rdf) fn texts(files: &BTreeMap<String, Vec<u8>>, start: Instant) -> Result<Texts> {
    read(files, None, start)
}

pub(super) fn read(
    files: &BTreeMap<String, Vec<u8>>,
    collections: Option<&HashSet<u32>>,
    start: Instant,
) -> Result<Texts> {
    let mut result = Texts::default();
    let mut seen = HashSet::new();
    let mut consumed = 0;
    for (path, data) in files {
        check(start)?;
        let Some((collection, locale)) = page_ids(path) else {
            continue;
        };
        if collections.is_some_and(|ids| !ids.contains(&collection))
            || result.invalid_collections.contains(&collection)
        {
            continue;
        }
        if !seen.insert((collection, locale))
            || result
                .add_page(data, collection, locale, start, &mut consumed)
                .is_err()
        {
            result.invalid_collections.insert(collection);
        }
        ensure!(consumed <= 2 * MAX_ROWS, "Too many RDF text entries.");
    }
    for value in result.translations.values_mut() {
        value.as_object_mut().unwrap().sort_keys();
    }
    check(start)?;
    Ok(result)
}
