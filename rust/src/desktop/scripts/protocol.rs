//! The script child only receives in-memory simulator data. A successful reply
//! still needs validation against the original invocation in the desktop.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub type Values = BTreeMap<String, Value>;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Call {
    pub context: usize,
    /// Dispose runtimes of placements that disappeared since the last call.
    #[serde(default)]
    pub retired: Vec<usize>,
    /// Only sent on the first invocation of this module instance.
    pub source: Option<String>,
    pub globals: BTreeMap<String, String>,
    pub function: String,
    pub screen: String,
    pub item: String,
    pub faceplate: bool,
    pub faceplate_properties: Values,
    pub timer: Option<u32>,
    pub property: bool,
    pub items: Values,
    pub tags: Values,
    pub types: BTreeMap<String, String>,
    /// Arguments following the item, for events.
    pub args: Vec<Value>,
    /// For property scripts, a map from tag name to {Value,HasChanged}.
    pub samples: Values,
    pub roles: Vec<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Report {
    pub reads: Vec<String>,
    pub writes: Vec<Write>,
    pub properties: Vec<Property>,
    pub result: Option<Value>,
    pub trace: Vec<String>,
    pub issues: Vec<String>,
    pub navigation: Option<String>,
    pub window: Option<String>,
    pub focus: Option<String>,
    pub language: Option<i32>,
    pub login: bool,
    pub logoff: bool,
    pub popup: Option<Popup>,
    pub close: Option<String>,
    pub timers: Vec<Timer>,
    pub raised: Vec<Raised>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Popup {
    #[serde(default)]
    pub parent: String,
    pub name: String,
    pub screen: String,
    pub title: String,
    #[serde(default)]
    pub toggle: bool,
    #[serde(default)]
    pub left: f32,
    #[serde(default)]
    pub top: f32,
    #[serde(default)]
    pub hide_close: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Write {
    pub name: String,
    pub previous: Value,
    pub value: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Property {
    pub item: String,
    pub property: String,
    pub value: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Timer {
    pub id: u32,
    /// None cancels the timer within the calling instance.
    pub delay: Option<u32>,
    pub repeat: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Raised {
    pub name: String,
    pub payload: Value,
}
