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
mod wire;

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
