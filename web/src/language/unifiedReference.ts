// Reviewed, offline Runtime contracts. Keep this data usable by the guide generator.
// The version records the Siemens reference inspected, never the installed Runtime.
export interface UnifiedParameter {
  name: string;
  type: string;
  description: string;
  optional?: boolean;
}

export interface UnifiedMember {
  path: string;
  signature: string;
  access: "call" | "read" | "read-write" | "unspecified";
  description: string;
  parameters: readonly UnifiedParameter[];
  returns: string;
  contexts: readonly string[];
  restrictions?: string;
  version: string;
  source: string;
}

const docs = "https://docs.tia.siemens.cloud/r/en-us/";
const model = "wincc-unified-javascript-object-model-rt-unified/hmiruntime-rt-unified/";
const screen = "ui/ui.activescreen/screen/";
const item = "ui/screen-items/";
const all = ["event", "property", "global"];
const screenContext = ["event", "property", "global with a screen context"];
const contextNote = "A global module needs a caller with a screen context.";

function reference(topic: string, version = "V21") {
  const path = topic.split("/").map(segment => segment + "-rt-unified").join("/");
  return { version, source: docs + version.toLowerCase() + "/" + model + path };
}

type Evidence = ReturnType<typeof reference>;

function arg(name: string, type: string, description: string, optional = false): UnifiedParameter {
  return { name, type, description, optional };
}

function method(path: string, parameters: UnifiedParameter[], returns: string, description: string, evidence: Evidence,
  restrictions = "", contexts = all): UnifiedMember {
  const args = parameters.map(p => p.name + (p.optional ? "?" : "") + ": " + p.type).join(", ");
  return {
    path, signature: path + "(" + args + "): " + returns, access: "call",
    description, parameters, returns, contexts, ...(restrictions && { restrictions }), ...evidence,
  };
}

function field(path: string, returns: string, writable: boolean | undefined, description: string, evidence: Evidence,
  restrictions = "", contexts = all): UnifiedMember {
  return {
    path, signature: path + ": " + returns, access: writable === undefined ? "unspecified" : writable ? "read-write" : "read",
    description, parameters: [], returns, contexts, ...(restrictions && { restrictions }), ...evidence,
  };
}

const tag = (member: string, version?: string) => reference("tags/tag/tag." + member, version);
const set = (member: string, version?: string) => reference("tags/tagset/tagset." + member, version);
const name = arg("name", "string", "Name of an HMI tag on the current device.");
const names = arg("tags", "string | string[] | unknown[][]", "Tag names or a supported array of tag entries.");
const readMode = arg("readType", "number", "Read from the cache by default. Use hmiReadDirect for direct access.", true);
const writeMode = arg("writeType", "number", "Use hmiWriteWait (1) to wait for completion. The default is hmiWriteNoWait (0).", true);
const tagSetKey = arg("name", "string | number", "Name or index within this set.");
const read = "Read the tag and refresh its value, quality and time stamp.";
const tagLookup = "Get a tag handle. Call Read() to obtain a current value.";
const tagMembers = [
  method("Tags", [name], "UnifiedTag", tagLookup, reference("tags/tags.item")),
  method("Tags.Item", [name], "UnifiedTag", tagLookup, reference("tags/tags.item")),
  method("Tags.CreateTagSet", [arg("tags", "string | string[]", "Initial tag name or names.", true)], "UnifiedTagSet",
    "Collect tags for a combined read or write.", reference("tags/tags.createtagset")),
  method("Tag.Read", [readMode], "T", read, tag("read", "V21.1"),
    "A read just after a non-waiting write can still observe the previous value."),
  method("Tag.Write", [arg("value", "T", "Value to write. Omit it to write the current Value property.", true), writeMode],
    "number", "Write a tag and return the error code.", tag("write", "V21.1"),
    "A non-waiting write does not confirm delivery. Some arrays allow only element writes."),
  field("Tag.Name", "string", false, "Configured tag name.", tag("name", "V21.1")),
  field("Tag.Value", "T", true, "Last read or assigned value. Assigning Value alone does not write the tag.", tag("value"),
    "This may be empty before a successful read."),
  field("Tag.TimeStamp", "Date | 0", true, "Time of the last read, or zero after a write or failed read.", tag("timestamp")),
  field("Tag.QualityCode", "number", true, "Quality of the last tag read.", tag("qualitycode", "V20")),
  field("Tag.LastError", "number", false, "Error code for the last access. Zero indicates success.", tag("lasterror", "V20")),
  field("Tag.ErrorDescription", "string", false, "Description of the last tag access error.", tag("errordescription")),
  method("TagSet", [tagSetKey], "UnifiedTag", "Get a tag in this set.", set("item")),
  method("TagSet.Item", [tagSetKey], "UnifiedTag", "Get a tag in this set.", set("item")),
  field("TagSet.Count", "number", false, "Number of tags in the set.", set("count", "V20")),
  method("TagSet.Add", [names], "UnifiedTag[]", "Add named tags and return their handles.", set("add", "V21.1")),
  method("TagSet.Remove", [names], "void", "Remove named tags from the set.", set("remove")),
  method("TagSet.Clear", [], "void", "Remove all tags from the set.", set("clear", "V21.1")),
  method("TagSet.Read", [readMode], "void", "Refresh all member tags. Read Value on each handle afterwards.", set("read")),
  method("TagSet.Write", [writeMode], "void", "Write the Value property of each tag in the set.", set("write")),
  method("TagSet.ReadAsync", [readMode], "Promise<UnifiedTagSet>",
    "Refresh member tags asynchronously and return the set.", set("readasync", "V21.1"),
    "Check the individual tags for errors when only some reads succeed."),
  method("TagSet.WriteAsync", [writeMode], "Promise<UnifiedTagSet>",
    "Write the values of the set asynchronously.", set("writeasync", "V21.1"),
    "A fulfilled Promise does not establish that every tag was written."),
];

const timerCallback = arg("callback", "() => void", "Function to run when the timer expires.");
const delay = arg("delay", "number", "Delay in milliseconds.");
const timerId = arg("timerId", "number", "Identifier returned when scheduling this timer.");
const file = arg("path", "string", "Path on the Runtime host.");
const encoding = arg("encoding", "string", "Encoding of the text file.");
const permission = "Requires file access on the Runtime host. Handle a rejected Promise.";
const alpha = arg("alpha", "number", "Alpha channel value.", true);
const runtimeMembers = [
  method("HMIRuntime.Trace", [arg("message", "string", "Text for the diagnostic trace."),
    arg("traceSeverity", "number", "Severity from HMIRuntime.Enums.hmiSeverity. Defaults to Info.", true)],
    "void", "Send a message to Runtime diagnostics.", reference("hmiruntime.trace")),
  method("HMIRuntime.GetDetailedErrorDescription", [arg("errorCode", "number", "Runtime error code.")],
    "string", "Look up a description of a Runtime error.", reference("hmiruntime.getdetailederrordescription")),
  method("HMIRuntime.Math.RGB", [arg("red", "number", "Red channel."), arg("green", "number", "Green channel."),
    arg("blue", "number", "Blue channel."), alpha], "number",
    "Combine color components into a 32-bit color.", reference("math/math.rgb", "V21.1")),
  method("HMIRuntime.Math.RGBWeb", [arg("rgb", "number", "Packed RGB value."), alpha], "number",
    "Convert a hexadecimal RGB value to a Runtime color.", reference("math/math.rgbweb", "V21.1")),
  method("HMIRuntime.Timers.SetTimeout", [timerCallback, delay], "number",
    "Schedule a single callback and return the timer ID.", reference("timers/timers.settimeout")),
  method("HMIRuntime.Timers.SetInterval", [timerCallback, delay], "number",
    "Schedule a repeated callback and return the timer ID.", reference("timers/timers.setinterval")),
  method("HMIRuntime.Timers.ClearTimeout", [timerId], "void",
    "Cancel a timer scheduled with SetTimeout.", reference("timers/timers.cleartimeout")),
  method("HMIRuntime.Timers.ClearInterval", [timerId], "void",
    "Cancel a timer scheduled with SetInterval.", reference("timers/timers.clearinterval")),
  method("HMIRuntime.FileSystem.ReadFile", [file, encoding], "Promise<string>",
    "Read a text file asynchronously.", reference("filesystem/filesystem.readfile"), permission),
  method("HMIRuntime.FileSystem.WriteFile", [file, arg("data", "string", "Text to write."), encoding], "Promise<void>",
    "Write a text file asynchronously.", reference("filesystem/filesystem.writefile"), permission),
];

const itemKey = arg("name", "string | number", "Object name or index in the current screen.");
const itemEvidence = reference(screen + "screen.items/screenitems/screenitems.item");
const screenMembers = [
  method("HMIRuntime.UI.SysFct.ChangeScreen", [arg("screenName", "string", "Name of the screen to display."),
    arg("screenWindowPath", "string", "Path of the destination screen window.")],
    "number", "Load a screen into a window and return the error code.", reference("ui/sysfct/sysfct.changescreen"),
    contextNote, screenContext),
  method("HMIRuntime.UI.FindItem", [arg("path", "string", "Absolute object path.")], "UnifiedItem",
    "Find a screen object or window across the UI.", reference("ui/ui.finditem"), contextNote, screenContext),
  method("HMIRuntime.UI.SysFct.OpenScreenInPopup", [
    arg("popupWindowName", "string", "Unique popup name within its parent."),
    arg("screenName", "string", "Name of the screen to display."),
    arg("toggleOpen", "boolean", "Close the popup if already open."),
    arg("caption", "string", "Title of the window."),
    arg("left", "number", "Horizontal position."),
    arg("top", "number", "Vertical position."),
    arg("hideCloseButton", "boolean", "Hide the window close button."),
    arg("parentScreenPath", "string", "Parent screen path. Omit for a global popup.", true),
  ], "number", "Open a screen in a popup and return the error code.",
  reference("ui/sysfct/sysfct.openscreeninpopup", "V21.1"), contextNote, screenContext),
  method("HMIRuntime.UI.SysFct.ClosePopup", [arg("popupWindowPath", "string", "Path of the open popup.")],
    "number", "Close a popup and return the error code.",
    reference("ui/sysfct/sysfct.closepopup", "V21.1"), contextNote, screenContext),
  method("HMIRuntime.UI.SysFct.SetLanguage", [arg("lcid", "number", "Locale ID supported by the project.")],
    "number", "Change the current Runtime language and return the error code.",
    reference("ui/sysfct/sysfct.setlanguage", "V21.1"), contextNote, screenContext),
  method("HMIRuntime.UI.SysFct.SetFocusOnElement", [arg("screenItemPath", "string", "Path of the target screen object.")],
    "number", "Focus an object and return the error code.", reference("ui/sysfct/sysfct.setfocusonelement"),
    "A target inside a faceplate requires a call from that faceplate.", screenContext),
  field("Screen.Name", "string", false, "Name of the current screen.", reference(screen + "screen.name"), contextNote, screenContext),
  method("Screen.Items", [itemKey], "UnifiedItem", "Find an object on the current screen.", itemEvidence, contextNote, screenContext),
  method("Screen.Items.Item", [itemKey], "UnifiedItem", "Find an object on the current screen.", itemEvidence, contextNote, screenContext),
  method("Screen.FindItem", [arg("path", "string", "Relative or absolute object path.")], "UnifiedItem",
    "Find a screen item or window relative to this screen.", reference(screen + "screen.finditem", "V21.1"),
    "Use window and item names in the path. A screen name is invalid.", screenContext),
];

function itemField(member: string, type: string, description: string, version: string, owner = "rectangle") {
  return field("Item." + member, type, member !== "Name", description,
    reference(item + owner + "/" + owner + "." + member.toLowerCase(), version),
    "Availability depends on the screen object type.", screenContext);
}

const itemMembers = [
  itemField("Name", "string", "Configured name of the screen object.", "V21.1"),
  itemField("Visible", "boolean", "Whether the object is visible.", "V21"),
  itemField("Enabled", "boolean", "Whether operator interaction is enabled.", "V21"),
  itemField("BackColor", "number", "Background color as an unsigned 32-bit value.", "V21.1"),
  itemField("Top", "number", "Vertical position in device-independent units.", "V20"),
  itemField("Left", "number", "Horizontal position in device-independent units.", "V20"),
  itemField("Height", "number", "Height in device-independent units.", "V21"),
  itemField("Width", "number", "Width in device-independent units.", "V21.1"),
  itemField("Text", "string", "Text displayed by the object.", "V21.1", "textbox"),
  itemField("ProcessValue", "any", "Process value displayed or edited in an IO field.", "V20", "iofield"),
  method("Item.SetFocus", [], "void", "Move input focus to the screen object.",
    reference(item + "rectangle/rectangle.setfocus", "V21.1"), "Only for objects that support focus.", screenContext),
];

const triggers = {
  version: "V21.1",
  source: docs + "v21.1/configuring-screens-rt-unified/configuring-dynamization-rt-unified/" +
    "dynamizing-object-properties-rt-unified/dynamizing-an-object-property-via-a-script-rt-unified",
};
const triggerMembers = [
  field("Trigger.Name", "string", undefined, "Name of the configured trigger tag.", triggers, "", ["property"]),
  field("Trigger.HasChanged", "boolean", undefined, "Whether this trigger value changed.", triggers, "", ["property"]),
  field("Trigger.Value", "T", undefined, "Captured value at the trigger. No separate Read call is needed.", triggers, "", ["property"]),
  field("Trigger.QualityCode", "number", undefined, "Quality of the captured value.", triggers, "", ["property"]),
  field("Trigger.TimeStamp", "Date", undefined, "Time stamp attached to the trigger value.", triggers, "", ["property"]),
];

const eventItem = arg("item", "UnifiedItem", "Screen object receiving this event.");
const modifiers = arg("modifiers", "number", "Keyboard modifier flags.");
const keyParameters = [eventItem, arg("keyCode", "number", "Key code supplied by the Runtime."), modifiers];
const pointerParameters = [
  eventItem,
  arg("x", "number", "Horizontal coordinate of the input point."),
  arg("y", "number", "Vertical coordinate of the input point."),
  modifiers,
  arg("trigger", "number", "Runtime event trigger code."),
];
const graphOverview = item + "processdiagnosisgraphoverviewcontrol/processdiagnosisgraphoverviewcontrol_on";
const handlers = [
  method("Event.Activated", [eventItem], "void", "Handle focus entering the object.",
    reference(item + "rectangle/rectangle_onactivated", "V21.1"), "", ["event"]),
  method("Event.Deactivated", [eventItem], "void", "Handle focus leaving the object.",
    reference(item + "rectangle/rectangle_ondeactivated", "V21.1"), "Closing the screen does not trigger this event.", ["event"]),
  method("Event.Tapped", pointerParameters, "void", "Handle a tap on a screen item.",
    reference(item + "rectangle/rectangle_ontapped", "V21.1"), "", ["event"]),
  method("Event.ContextTapped", pointerParameters, "void", "Handle a right-click or long touch.",
    reference(item + "rectangle/rectangle_oncontexttapped", "V21.1"), "", ["event"]),
  method("Event.KeyDown", keyParameters, "void", "Handle a key press while the object has focus.",
    reference(item + "rectangle/rectangle_onkeydown", "V21.1"), "", ["event"]),
  method("Event.KeyUp", keyParameters, "void", "Handle a key release while the object has focus.",
    reference(item + "rectangle/rectangle_onkeyup", "V21.1"), "", ["event"]),
  method("Event.Down", pointerParameters, "void", "Handle the start of a press.",
    reference(item + "button/button_ondown", "V21.1"), "", ["event"]),
  method("Event.Up", pointerParameters, "void", "Handle release after a press.",
    reference(item + "button/button_onup", "V21.1"), "", ["event"]),
  method("Event.InputFinished", [arg("item", "UnifiedIOField", "IO field receiving the input."),
    arg("value", "any", "Entered value, if available.", true)], "void", "Handle the end of input.",
    reference(item + "iofield/iofield_oninputfinished", "V21.1"), "Input may finish without changing the value.", ["event"]),
  method("Event.StateChanged", [eventItem, arg("isAlternate", "boolean", "Whether the alternate state is active.")],
    "void", "Handle a toggle switch changing state.",
    reference(item + "toggleswitch/toggleswitch_onstatechanged", "V21.1"), "", ["event"]),
  method("Event.Initialized", [eventItem], "void", "Handle completion of control initialization.",
    reference(item + "alarmcontrol/alarmcontrol_oninitialized", "V21.1"), "", ["event"]),
  method("Event.CommandFired", [eventItem, arg("commandId", "number", "Command identifier."),
    arg("custom", "boolean", "Whether the command uses a custom identifier.")],
    "void", "Handle a toolbar or information bar command.",
    reference(item + "alarmcontrol/alarmcontrol_oncommandfired", "V21.1"), "", ["event"]),
  method("Event.Paused", [eventItem], "void", "Handle a pause in media playback.",
    reference(item + "mediacontrol/mediacontrol_onpaused", "V21.1"), "", ["event"]),
  method("Event.Playing", [eventItem], "void", "Handle media playback starting or resuming.",
    reference(item + "mediacontrol/mediacontrol_onplaying", "V21.1"), "", ["event"]),
  method("Event.Stopped", [eventItem], "void", "Handle media playback stopping.",
    reference(item + "mediacontrol/mediacontrol_onstopped", "V21.1"), "", ["event"]),
  method("Event.GestureDetected", [eventItem, arg("gesture", "number", "HmiGesture code supplied by the touch area.")],
    "void", "Handle a gesture on a touch area.",
    reference(item + "toucharea/toucharea_ongesturedetected", "V21.1"), "", ["event"]),
  method("Event.AlarmStateTapped", [eventItem], "void", "Handle a tap on the alarm indicator.",
    reference(item + "alarm-indicator/alarmindicator_onalarmstatetapped", "V21.1"), "", ["event"]),
  method("Event.AlarmViewButtonTapped", [eventItem], "void", "Handle a tap on the alarm view button.",
    reference(graphOverview + "alarmviewbuttontapped", "V21.1"), "", ["event"]),
  method("Event.PlcCodeViewerButtonTapped", [eventItem], "void", "Handle a tap on the PLC code viewer button.",
    reference(graphOverview + "plccodeviewerbuttontapped", "V21.1"), "", ["event"]),
  method("Event.TIAPortalButtonTapped", [eventItem], "void", "Handle a tap on the TIA Portal button.",
    reference(graphOverview + "tiaportalbuttontapped", "V21.1"), "", ["event"]),
];

export const unifiedApi: readonly UnifiedMember[] = [
  ...tagMembers, ...runtimeMembers, ...screenMembers, ...itemMembers, ...triggerMembers, ...handlers,
];
