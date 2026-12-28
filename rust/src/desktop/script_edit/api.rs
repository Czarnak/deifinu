//! Small offline subset of the Unified PC V21.1 authoring reference. The
//! same entries supply member lists, signatures, help and advisory checks.
#[derive(Clone, Copy)]
pub(super) struct Entry {
    pub path: &'static str,
    pub signature: &'static str,
    pub description: &'static str,
    pub args: Option<(usize, usize)>,
    pub read_only: bool,
}

const fn method(
    path: &'static str,
    signature: &'static str,
    required: usize,
    total: usize,
    description: &'static str,
) -> Entry {
    Entry {
        path,
        signature,
        description,
        args: Some((required, total)),
        read_only: false,
    }
}
const fn field(
    path: &'static str,
    signature: &'static str,
    read_only: bool,
    description: &'static str,
) -> Entry {
    Entry {
        path,
        signature,
        description,
        args: None,
        read_only,
    }
}

pub(super) const ENTRIES: &[Entry] = &[
    method(
        "Tags",
        "(name) → Tag",
        1,
        1,
        "Get a handle on this device. Call Read() for its value.",
    ),
    method("Tags.Item", "(name) → Tag", 1, 1, "Find a tag by name."),
    method(
        "Tags.CreateTagSet",
        "(names?) → TagSet",
        0,
        1,
        "Group tag names for a combined read or write.",
    ),
    method(
        "Tag.Read",
        "(readType?) → value",
        0,
        1,
        "Refresh the value, quality and time stamp. A read after a non-waiting write may see the previous value.",
    ),
    method(
        "Tag.Write",
        "(value?, writeType?) → number",
        0,
        2,
        "Write a value and return an error code. Mode 1 waits for completion. Omitting the value writes the current Value property.",
    ),
    field("Tag.Name", ": string", true, "Configured tag name."),
    field(
        "Tag.Value",
        ": value",
        false,
        "Last read or assigned value. Assigning this field alone does not write the tag.",
    ),
    field(
        "Tag.TimeStamp",
        ": Date | 0",
        false,
        "Time of the last read, or zero after a write or failed read.",
    ),
    field(
        "Tag.QualityCode",
        ": number",
        false,
        "Quality of the last read.",
    ),
    field(
        "Tag.LastError",
        ": number",
        true,
        "Error code for the most recent access. Zero indicates success.",
    ),
    field(
        "Tag.ErrorDescription",
        ": string",
        true,
        "Description of the last access error.",
    ),
    method(
        "TagSet.Item",
        "(nameOrIndex) → Tag",
        1,
        1,
        "Find a member by name or index.",
    ),
    field(
        "TagSet.Count",
        ": number",
        true,
        "Number of tags in the set.",
    ),
    method(
        "TagSet.Add",
        "(names) → Tag[]",
        1,
        1,
        "Add named tags to this set.",
    ),
    method(
        "TagSet.Remove",
        "(names)",
        1,
        1,
        "Remove named tags from the set.",
    ),
    method("TagSet.Clear", "()", 0, 0, "Remove all members."),
    method(
        "TagSet.Read",
        "(readType?)",
        0,
        1,
        "Refresh all tags. Read Value on each handle afterwards.",
    ),
    method(
        "TagSet.Write",
        "(writeType?)",
        0,
        1,
        "Write the current values of all members.",
    ),
    method(
        "TagSet.ReadAsync",
        "(readType?) → Promise",
        0,
        1,
        "Refresh values asynchronously. Check each tag for errors.",
    ),
    method(
        "TagSet.WriteAsync",
        "(writeType?) → Promise",
        0,
        1,
        "Write values asynchronously. Check each tag for errors.",
    ),
    method(
        "Tags.SysFct.SetTagValue",
        "(tag, value)",
        2,
        2,
        "Write the supplied value to a tag.",
    ),
    method(
        "Tags.SysFct.SetBitInTag",
        "(tag, bit)",
        2,
        2,
        "Set the bit at the zero-based index.",
    ),
    method(
        "Tags.SysFct.ResetBitInTag",
        "(tag, bit)",
        2,
        2,
        "Clear the bit at the zero-based index.",
    ),
    method(
        "Tags.SysFct.InvertBitInTag",
        "(tag, bit)",
        2,
        2,
        "Toggle a single bit.",
    ),
    method(
        "Tags.SysFct.IncreaseTag",
        "(tag, amount)",
        2,
        2,
        "Increase the value by the specified amount.",
    ),
    method(
        "Tags.SysFct.DecreaseTag",
        "(tag, amount)",
        2,
        2,
        "Decrease the value by the specified amount.",
    ),
    method(
        "HMIRuntime.Trace",
        "(message, severity?)",
        1,
        2,
        "Write a diagnostic trace. Severity defaults to Info.",
    ),
    method(
        "HMIRuntime.Math.RGB",
        "(red, green, blue, alpha?) → number",
        3,
        4,
        "Combine color components into a 32-bit color.",
    ),
    method(
        "HMIRuntime.Math.RGBWeb",
        "(rgb, alpha?) → number",
        1,
        2,
        "Convert a packed RGB value to a Runtime color.",
    ),
    method(
        "HMIRuntime.Timers.SetTimeout",
        "(callback, delay) → number",
        2,
        2,
        "Schedule one call after a delay in milliseconds.",
    ),
    method(
        "HMIRuntime.Timers.SetInterval",
        "(callback, delay) → number",
        2,
        2,
        "Schedule repeated calls at an interval in milliseconds.",
    ),
    method(
        "HMIRuntime.Timers.ClearTimeout",
        "(timerId)",
        1,
        1,
        "Cancel a scheduled timeout.",
    ),
    method(
        "HMIRuntime.Timers.ClearInterval",
        "(timerId)",
        1,
        1,
        "Cancel a repeating timer.",
    ),
    method(
        "HMIRuntime.FileSystem.ReadFile",
        "(path, encoding) → Promise",
        2,
        2,
        "Requires access on the Runtime host. Handle a rejected Promise. Unavailable in this simulator.",
    ),
    method(
        "HMIRuntime.FileSystem.WriteFile",
        "(path, data, encoding) → Promise",
        3,
        3,
        "Requires access on the Runtime host. Handle a rejected Promise. Unavailable in this simulator.",
    ),
    method(
        "UI.SysFct.ChangeScreen",
        "(screen, window) → number",
        2,
        2,
        "Display a screen in the destination window. Use ~ for the root.",
    ),
    method(
        "UI.SysFct.OpenScreenInPopup",
        "(instance, screen, toggle, caption, left, top, hideClose, parent?) → number",
        7,
        8,
        "Open a named popup. The second argument identifies its screen.",
    ),
    method(
        "UI.SysFct.ClosePopup",
        "(path) → number",
        1,
        1,
        "Close an open popup by window path.",
    ),
    method(
        "UI.SysFct.SetLanguage",
        "(lcid) → number",
        1,
        1,
        "Choose a supported Runtime language by locale ID.",
    ),
    method(
        "UI.SysFct.SetFocusOnElement",
        "(path) → number",
        1,
        1,
        "Focus the target screen object.",
    ),
    method(
        "UI.FindItem",
        "(path) → Item",
        1,
        1,
        "Find a screen object or window by absolute path.",
    ),
    method(
        "Screen.Items",
        "(nameOrIndex) → Item",
        1,
        1,
        "Find an object on the current screen by name or index.",
    ),
    method(
        "Screen.Items.Item",
        "(nameOrIndex) → Item",
        1,
        1,
        "Find an object by name or index.",
    ),
    method(
        "Screen.FindItem",
        "(path) → Item",
        1,
        1,
        "Look up a relative or absolute object path, using window and item names.",
    ),
    field(
        "Screen.Name",
        ": string",
        true,
        "Name of the current screen.",
    ),
    field("Item.Name", ": string", true, "Configured object name."),
    field(
        "Item.Visible",
        ": boolean",
        false,
        "Whether the object is displayed.",
    ),
    field(
        "Item.Enabled",
        ": boolean",
        false,
        "Whether operator interaction is enabled.",
    ),
    field(
        "Item.BackColor",
        ": number",
        false,
        "Background color as an unsigned 32-bit value.",
    ),
    field("Item.Top", ": number", false, "Vertical position."),
    field("Item.Left", ": number", false, "Horizontal position."),
    field("Item.Width", ": number", false, "Object width."),
    field("Item.Height", ": number", false, "Object height."),
    field(
        "Item.Text",
        ": string",
        false,
        "Text displayed by a supported object.",
    ),
    field(
        "Item.ProcessValue",
        ": value",
        false,
        "Value displayed or entered on an IO field.",
    ),
    method(
        "Item.SetFocus",
        "()",
        0,
        0,
        "Request input focus on an eligible object.",
    ),
];

pub(super) fn canonical(path: &str) -> &str {
    if path.starts_with("HMIRuntime.Tags") || path.starts_with("HMIRuntime.UI") {
        &path["HMIRuntime.".len()..]
    } else {
        path
    }
}

pub(super) fn lookup(path: &str) -> Option<&'static Entry> {
    let path = canonical(path);
    ENTRIES.iter().find(|e| e.path == path)
}

pub(super) fn members(parent: &str) -> impl Iterator<Item = (&'static str, &'static str)> + '_ {
    let parent = canonical(parent);
    ENTRIES.iter().filter_map(move |entry| {
        let suffix = entry.path.strip_prefix(parent)?.strip_prefix('.')?;
        Some(
            suffix
                .split_once('.')
                .map_or((suffix, entry.signature), |(group, _)| (group, "")),
        )
    })
}

pub(super) fn handle(callee: &str) -> Option<&'static str> {
    match canonical(callee) {
        "Tags" | "Tags.Item" | "TagSet.Item" => Some("Tag"),
        "Tags.CreateTagSet" => Some("TagSet"),
        "Screen.Items" | "Screen.Items.Item" | "Screen.FindItem" | "UI.FindItem" => Some("Item"),
        _ => None,
    }
}

/// A conservative subset of standard ECMAScript members. These are editing
/// hints for known value types, not additional simulator capabilities.
pub(super) fn js_members(ty: &str) -> &'static [(&'static str, &'static str)] {
    match ty {
        "boolean" => &[("valueOf", "() → boolean"), ("toString", "() → string")],
        "number" => &[
            ("valueOf", "() → number"),
            ("toFixed", "(digits?) → string"),
            ("toString", "(radix?) → string"),
            ("toPrecision", "(precision?) → string"),
            ("toExponential", "(digits?) → string"),
        ],
        "string" => &[
            ("valueOf", "() → string"),
            ("length", ": number"),
            ("toString", "() → string"),
            ("includes", "(text, position?) → boolean"),
            ("startsWith", "(text, position?) → boolean"),
            ("endsWith", "(text, end?) → boolean"),
            ("toLowerCase", "() → string"),
            ("toUpperCase", "() → string"),
            ("slice", "(start, end?) → string"),
            ("trim", "() → string"),
            ("split", "(separator?, limit?) → string[]"),
            ("replace", "(search, replacement) → string"),
        ],
        "date" => &[
            ("getTime", "() → number"),
            ("getFullYear", "() → number"),
            ("getMonth", "() → number"),
            ("getDate", "() → number"),
            ("getHours", "() → number"),
            ("getMinutes", "() → number"),
            ("getSeconds", "() → number"),
            ("toISOString", "() → string"),
        ],
        _ => &[],
    }
}
