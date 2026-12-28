//! The script child only receives in-memory simulator data. A successful reply
//! still needs validation against the original invocation in the desktop.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub type Values = BTreeMap<String, Value>;
pub type Writable = BTreeMap<String, Vec<String>>;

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
    /// Per-item property capabilities for this invocation only.
    #[serde(default)]
    pub writable: Writable,
    pub tags: Values,
    /// Names of declared child tags, never copies of mutable parent values.
    #[serde(default)]
    pub records: BTreeMap<String, BTreeMap<String, String>>,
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
    pub trace: Vec<Trace>,
    pub issues: Vec<String>,
    pub navigation: Vec<Navigation>,
    pub focus: Option<String>,
    pub language: Option<i32>,
    pub login: bool,
    pub logoff: bool,

    pub timers: Vec<Timer>,
    pub raised: Vec<Raised>,
}

impl Report {
    pub fn bounded_messages(&self) -> bool {
        self.trace.len() <= 256
            && self.issues.len() <= 256
            && self.trace.iter().all(|t| t.message.len() <= 2048)
            && self.issues.iter().all(|s| s.len() <= 2048)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Severity {
    Info,
    Verbose,
    Warning,
    Error,
    Fatal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "WireTrace", into = "WireTrace")]
pub struct Trace {
    pub severity: Severity,
    pub message: String,
}

// The redirected-pipe protocol represents ordinary trace messages as
// strings. Only non-default severities need the extended representation.
#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum WireTrace {
    Info(String),
    Classified { severity: Severity, message: String },
}

impl From<Trace> for WireTrace {
    fn from(Trace { severity, message }: Trace) -> Self {
        match severity {
            Severity::Info => Self::Info(message),
            _ => Self::Classified { severity, message },
        }
    }
}

impl From<WireTrace> for Trace {
    fn from(value: WireTrace) -> Self {
        match value {
            WireTrace::Info(message) => Self {
                severity: Severity::Info,
                message,
            },
            WireTrace::Classified { severity, message } => Self { severity, message },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub enum Navigation {
    Change { screen: String, window: String },
    Popup(Popup),
    Close(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Popup {
    // Assigned by the desktop. A worker cannot select a sibling group.
    #[serde(skip)]
    pub group: u64,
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
