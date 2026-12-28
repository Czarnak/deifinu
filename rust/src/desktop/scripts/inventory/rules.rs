//! Offline API matrix shared by all inventory views. Only keys in this table
//! can become public paths. Never serialize a spelling taken from the AST.
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Class {
    Gap,
    Unavailable,
    User,
    Tier1,
    Unknown,
}

impl Class {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Gap => "Gap",
            Self::Unavailable => "Not simulated",
            Self::User => "Simulated user",
            Self::Tier1 => "Tier 1",
            Self::Unknown => "Unknown",
        }
    }

    pub(super) fn stops(self) -> bool {
        matches!(self, Self::Unknown | Self::Gap)
    }
}

#[derive(Copy, Clone, PartialEq)]
pub(super) enum Context {
    Screen,
    Faceplate,
    Global,
}

#[derive(Copy, Clone, PartialEq)]
pub(super) enum Op {
    Read,
    Write,
    Call,
}

#[derive(Default)]
struct Entry {
    namespace: bool,
    read: Option<Class>,
    write: Option<Class>,
    call: Option<Class>,
    returns: Option<&'static str>,
}

#[derive(Default)]
struct Matrix(BTreeMap<String, Entry>);

impl Matrix {
    fn entry(&mut self, path: &str) -> &mut Entry {
        let mut part = path;
        while let Some((parent, _)) = part.rsplit_once('.') {
            self.0.entry(parent.into()).or_default().namespace = true;
            part = parent;
        }
        self.0.entry(path.into()).or_default()
    }

    fn members(&mut self, root: &str, names: &str, update: impl Fn(&mut Entry)) {
        for name in names.split_whitespace() {
            update(self.entry(&format!("{root}.{name}")));
        }
    }
}

static MATRIX: LazyLock<Matrix> = LazyLock::new(|| {
    use Class::*;
    let mut m = Matrix::default();
    let method = |r: &mut Entry| r.call = Some(Tier1);
    let read = |r: &mut Entry| r.read = Some(Tier1);
    let rw = |r: &mut Entry| {
        read(r);
        r.write = Some(Tier1);
    };
    let offline = |r: &mut Entry| r.call = Some(Unavailable);
    let gap = |r: &mut Entry| r.call = Some(Gap);
    for (names, result) in [
        (
            "Tags Tags.Item Tags.CreateTagSet() Tags.CreateTagSet().Item",
            "Tags()",
        ),
        ("Tags.CreateTagSet", "Tags.CreateTagSet()"),
        ("Screen.Items Screen.Items.Item", "Screen.Items()"),
        ("Faceplate.Items Faceplate.Items.Item", "Faceplate.Items()"),
        (
            "TriggerDataSet TriggerDataSet.Item",
            "TriggerDataSet.Item()",
        ),
    ] {
        for name in names.split_whitespace() {
            let rule = m.entry(name);
            method(rule);
            rule.returns = Some(result);
        }
    }
    m.members("Tags()", "Read Write", method);
    m.members("Tags.CreateTagSet()", "Read Write Add Remove", method);
    m.members(
        "Tags.SysFct",
        "SetTagValue SetBitInTag ResetBitInTag InvertBitInTag IncreaseTag DecreaseTag ShiftAndMask",
        method,
    );
    m.members("HMIRuntime", "Trace GetDetailedErrorDescription", method);
    m.members("HMIRuntime.Math", "RGB RGBWeb", method);
    m.members(
        "HMIRuntime.Timers",
        "SetTimeout SetInterval ClearTimeout ClearInterval",
        method,
    );
    m.members(
        "HMIRuntime.UI.SysFct",
        "OpenScreenInPopup ClosePopup ChangeScreen SetLanguage SetFocusOnElement",
        method,
    );
    m.members(
        "HMIRuntime",
        "UserManagement.HasUserRole UI.SysFct.LogOff UI.UserManagement.SysFct.ShowLoginDialog",
        |r| r.call = Some(User),
    );
    m.members(
        "Tags()",
        "Name QualityCode Quality TimeStamp LastError ErrorDescription",
        read,
    );
    rw(m.entry("Tags().Value"));
    read(m.entry("Tags.CreateTagSet().Count"));
    for root in ["Item", "Screen.Items()", "Faceplate.Items()"] {
        m.members(root, "Visible Enabled Text ProcessValue ForeColor BackColor AlternateBackColor AlternateText Left Top Width Height RotationAngle Opacity Graphic AlternateGraphic Screen LineColor StartType EndType", rw);
        m.members(root, "Name", read);
    }
    read(m.entry("Screen.Name"));
    read(m.entry("Faceplate.Properties.*"));
    read(m.entry("TriggerDataSet.Count"));
    m.members(
        "TriggerDataSet.Item()",
        "Name Value HasChanged QualityCode TimeStamp",
        read,
    );
    m.entry("HMIRuntime.UI.RootWindow.InteractiveZooming").write = Some(Tier1);
    m.members("Tags.Enums.hmiReadType", "hmiReadCache hmiReadDirect", read);
    m.members(
        "Tags.Enums.hmiWriteType",
        "hmiWriteNoWait hmiWriteWait",
        read,
    );
    m.members(
        "HMIRuntime.Enums.hmiSeverity",
        "Info Verbose Warning Error Fatal",
        read,
    );
    m.members(
        "HMIRuntime.FileSystem.Enums.FolderId",
        "TempDir HomeDir",
        read,
    );
    m.members("HMIRuntime.FileSystem", "AppendFile AppendFileBinary Browse CreateDirectory DeleteDirectory DeleteFile ReadFile ReadFileBinary WriteFile WriteFileBinary GetSpecialFolder IsDirectory", offline);
    m.members("Tags.SysFct", "ChangeDBName UpdateTag", offline);
    m.members(
        "HMIRuntime",
        "AlarmLogging.SysFct.ExportAlarmLog Audit.SysFct.ExportAuditLog
        Communication.SysFct.SendEmail Database.CreateConnection Device.SysFct.StopRuntime
        Diagnostics.SysFct.ExportScriptDiagnosis OpcUAClient.Connect Reporting.SysFct.ExecuteReport
        TagLogging.SysFct.ExportTagLog Connections.SysFct.ChangeConnection ParameterSetTypes
        ParameterSetTypes.Item PlantModel.GetPlantObject",
        offline,
    );
    m.members(
        "HMIRuntime.Alarming.SysFct",
        "CreateOperatorInputInformation CreateSystemInformation CreateSystemAlarm",
        offline,
    );
    m.members("Faceplate", "RaiseEvent OpenFaceplateInPopup", gap);
    gap(m.entry("HMIRuntime.UI.OpenFaceplateInPopup"));
    m.members("HMIRuntime.UI.SysFct", "OpenFaceplateInPopup OpenScreenInPopupAsync ClosePopupAsync ChangeScreenAsync ChangeScreenNext ChangeScreenPrevious ClearScreenHistory", gap);
    m.members(
        "HMIRuntime",
        "Resources Resources.SysFct Resources.SysFct.LookUpText",
        |r| {
            gap(r);
            r.read = Some(Gap);
        },
    );
    m
});

#[derive(Clone, Copy)]
pub(super) struct Api {
    path: &'static str,
    masked: bool,
}

impl Api {
    pub(super) fn root(name: &str) -> Option<Self> {
        let path = match name {
            "UI" => "HMIRuntime.UI",
            "item" | "Item" => "Item",
            "HMIRuntime" => "HMIRuntime",
            "Tags" => "Tags",
            "Screen" => "Screen",
            "Faceplate" => "Faceplate",
            _ => return None,
        };
        Some(Self::known(path))
    }

    pub(super) fn known(path: &'static str) -> Self {
        Self {
            path,
            masked: false,
        }
    }

    pub(super) fn member(self, name: &str) -> Option<Self> {
        if self.terminal() {
            return None;
        }
        if self.path == "Faceplate.Properties" {
            return Some(Self::known("Faceplate.Properties.*"));
        }
        if !self.masked && !name.contains('.') && !name.contains(['(', ')']) {
            if self.path == "HMIRuntime" && name == "Tags" {
                return Some(Self::known("Tags"));
            }
            if let Some((path, _)) = MATRIX.0.get_key_value(&format!("{}.{name}", self.path)) {
                return Some(Self::known(path));
            }
        }
        Some(Self {
            masked: true,
            ..self
        })
    }

    pub(super) fn terminal(self) -> bool {
        !self.masked && MATRIX.0[self.path].read.is_some_and(|c| !c.stops())
    }

    pub(super) fn result(self) -> Option<Self> {
        if self.masked {
            return None;
        }
        MATRIX.0[self.path].returns.map(Self::known)
    }

    fn class(self, op: Op, context: Context) -> Option<Class> {
        use Op::*;
        if context == Context::Faceplate {
            if !self.masked && self.path == "Faceplate.RaiseEvent" && op == Call {
                return Some(Class::Tier1);
            }
            let restricted = self.path == "Tags.SysFct.ChangeDBName"
                || self.path.starts_with("HMIRuntime.UI.SysFct")
                || self.path.starts_with("HMIRuntime.UI.UserManagement.SysFct");
            if restricted
                && (self.masked
                    || !matches!(
                        (self.path, op),
                        ("HMIRuntime.UI.SysFct", Read)
                            | ("HMIRuntime.UI.SysFct.SetFocusOnElement", Call)
                    ))
            {
                return Some(Class::Gap);
            }
        }
        if self.masked {
            return Some(Class::Unknown);
        }
        let entry = &MATRIX.0[self.path];
        let value = match op {
            Read if entry.read.is_none() && entry.namespace => return None,
            Read => entry.read,
            Write => entry.write,
            Call => entry.call,
        };
        Some(value.unwrap_or(Class::Gap))
    }

    pub(super) fn usage(self, op: Op, context: Context) -> Option<(String, Class)> {
        let class = self.class(op, context)?;
        // A method reference may be an alias. Count only its invocations.
        if op == Op::Read
            && class == Class::Gap
            && self.class(Op::Call, context).is_some_and(|c| !c.stops())
        {
            return None;
        }
        let path = if self.masked {
            format!("{}.*", self.path)
        } else {
            self.path.into()
        };
        Some((path, class))
    }
}
