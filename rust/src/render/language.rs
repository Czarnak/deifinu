//! Windows language IDs (default sort) per MS-LCID §2.2, mirrored from
//! web/src/render/bindings/languageId.ts. Use the same ID in scripts,
//! expression bindings, and the system tag regardless of host platform.

use icu_locale_core::Locale;
use std::{collections::BTreeMap, sync::LazyLock};

const CUSTOM: i32 = 0x1000;
static IDS: LazyLock<BTreeMap<&str, i32>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("language_ids.json")).expect("Windows LCID table")
});

pub fn language_id(culture: &str) -> i32 {
    if culture.len() > 256 || culture.contains('_') {
        return CUSTOM;
    }
    let Ok(locale) = culture.parse::<Locale>() else {
        return CUSTOM;
    };
    let id = locale.id;
    let exact = id.to_string().to_ascii_lowercase();
    if let Some(value) = IDS.get(exact.as_str()) {
        return *value;
    }
    // A region's default script can be explicit in the bundle and
    // implicit in the Windows table (e.g. zh-Hant-TW vs zh-TW).
    if let (Some(script), Some(region)) = (id.script, id.region)
        && id.variants.is_empty()
    {
        let language = id.language.as_str();
        let short = format!("{language}-{}", region.as_str().to_ascii_lowercase());
        let expected = match language {
            "zh" if matches!(region.as_str(), "TW" | "HK" | "MO") => "Hant",
            "zh" => "Hans",
            "ar" | "fa" | "ur" | "prs" => "Arab",
            "be" | "bg" | "kk" | "ky" | "mk" | "mn" | "ru" | "sah" | "tt" | "uk" => "Cyrl",
            "am" | "ti" => "Ethi",
            "as" | "bn" => "Beng",
            "bo" | "dz" => "Tibt",
            "hi" | "mr" | "ne" | "sa" => "Deva",
            "he" | "yi" => "Hebr",
            "pa" => "Guru",
            "el" => "Grek",
            "hy" => "Armn",
            "ja" => "Jpan",
            "ko" => "Kore",
            "gu" => "Gujr",
            "ii" => "Yiii",
            "ka" => "Geor",
            "km" => "Khmr",
            "kn" => "Knda",
            "lo" => "Laoo",
            "ml" => "Mlym",
            "my" => "Mymr",
            "or" => "Orya",
            "si" => "Sinh",
            "ta" => "Taml",
            "te" => "Telu",
            "th" => "Thai",
            "ug" => "Arab",
            _ => "Latn",
        };
        if script.as_str() == expected
            && let Some(value) = IDS.get(short.as_str())
        {
            return *value;
        }
    }
    CUSTOM
}

#[test]
fn language_ids_distinguish_regions_scripts_and_custom_cultures() {
    assert_eq!(language_id("pl-PL"), 1045);
    assert_eq!(language_id("en-latn-GB-u-nu-latn"), 2057);
    assert_eq!(language_id("zh-Hant-TW"), 0x0404);
    assert_eq!(language_id("zh-Hans-TW"), CUSTOM);
    assert_eq!(language_id("fr-CA"), 0x0c0c);
    assert_eq!(language_id("fr"), 12);
    assert_eq!(language_id("unknown"), CUSTOM);
    assert_eq!(language_id("constructor"), CUSTOM);
}
