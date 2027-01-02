pub mod batch;
pub mod bundle;
pub mod doctor;
pub mod editor;
pub mod edits;
pub mod hash;
pub mod projection;
pub mod rdf;
pub mod registry;
mod timestamps;
mod values;
pub mod vci;
#[cfg(windows)]
pub mod windows;
mod wire;
mod workspace;
pub use wire::protocol_bytes;

/// Key for case-insensitive ordinal path sets. Case changes must stay
/// one-to-one (e.g. sharp s is distinct from "SS"). The managed comparer
/// also keeps dotless i and long s separate from their ASCII counterparts.
pub fn ordinal_path_key(path: &str) -> String {
    path.chars()
        .map(|ch| {
            let mut upper = ch.to_uppercase();
            let first = upper.next().unwrap();
            if matches!(ch, 'ı' | 'ſ') || upper.next().is_some() {
                ch
            } else {
                first
            }
        })
        .collect()
}

/// Bundle producer metadata follows the desktop product release, independently
/// of Cargo's package version and the Siemens worker version.
pub fn product_version() -> &'static str {
    static VERSION: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let props = roxmltree::Document::parse(include_str!("../../Version.props"))
            .expect("valid Version.props");
        props
            .descendants()
            .find(|node| node.has_tag_name("Version"))
            .and_then(|node| node.text())
            .expect("product Version in Version.props")
            .trim()
            .to_owned()
    });
    VERSION.as_str()
}
