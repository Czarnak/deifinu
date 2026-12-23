import { describe, expect, it } from "vitest";
import { canonicalScriptApiPath, classifyScriptApi } from "../src/scripts/scriptApi";

describe("the shared script API table", () => {
  it("maps aliases and only follows declared object-valued operations", () => {
    expect(classifyScriptApi("HMIRuntime.Tags", "call")).toMatchObject({
      path: "Tags", classification: "tier1", returns: "Tags()",
    });
    expect(classifyScriptApi("Tags.Item", "call").returns).toBe("Tags()");
    expect(classifyScriptApi("Tags.CreateTagSet", "call").returns).toBe("Tags.CreateTagSet()");
    expect(classifyScriptApi("Tags.CreateTagSet().Item", "call").returns).toBe("Tags()");
    expect(classifyScriptApi("Tags().Write", "call").returns).toBeUndefined();
    expect(classifyScriptApi("Screen.Items.Item", "call").returns).toBe("Screen.Items()");
    expect(classifyScriptApi("Faceplate.Items", "call").returns).toBe("Faceplate.Items()");
    expect(classifyScriptApi("triggerDataSet", "call").returns).toBe("TriggerDataSet.Item()");
    expect(classifyScriptApi("item.Name", "read").path).toBe("Item.Name");
    expect(canonicalScriptApiPath("UIExtension.SysFct")).toBe("UIExtension.SysFct");
  });

  it.each([
    "SetTagValue", "SetBitInTag", "ResetBitInTag", "InvertBitInTag", "IncreaseTag", "DecreaseTag",
    "ShiftAndMask",
  ])("exposes exactly the declared call operation for Tags.SysFct.%s", (member) => {
    const path = `Tags.SysFct.${member}`;
    expect(classifyScriptApi(path, "call").classification).toBe("tier1");
    expect(classifyScriptApi(path, "write").classification).toBe("gap");
  });

  it.each(["LineColor", "StartType", "EndType"])("exposes line property %s to item scripts", (member) => {
    expect(classifyScriptApi(`Screen.Items().${member}`, "read").classification).toBe("tier1");
    expect(classifyScriptApi(`Screen.Items().${member}`, "write").classification).toBe("tier1");
    expect(classifyScriptApi(`Faceplate.Items().${member}`, "write", "faceplate").classification).toBe("tier1");
  });

  it("checks the requested operation and classifies unsupported members without providing a return policy", () => {
    expect(classifyScriptApi("Screen.Items().ProcessValue", "write").classification).toBe("tier1");
    expect(classifyScriptApi("Tags().Value", "read").classification).toBe("tier1");
    expect(classifyScriptApi("Tags().QualityCode", "write").classification).toBe("gap");
    expect(classifyScriptApi("UI.SysFct.ChangeScreenAsync", "call").classification).toBe("gap");
    expect(classifyScriptApi("Faceplate.RaiseEvent", "call").classification).toBe("gap");
    expect(classifyScriptApi("Faceplate.RaiseEvent", "call", "faceplate").classification).toBe("tier1");
    expect(classifyScriptApi("Faceplate.RaiseEvent", "call", "screen").classification).toBe("gap");
    expect(classifyScriptApi("Screen.Items().UnrecognizedField", "write")).toMatchObject({
      classification: "unknown", operation: "write",
    });
    expect(classifyScriptApi("HMIRuntime.AlarmLogging", "read")).toMatchObject({
      namespace: true, returns: "HMIRuntime.AlarmLogging", classification: "not-simulated",
    });
    expect(classifyScriptApi("HMIRuntime.AlarmLogging.UnknownMethod", "call")).toEqual({
      path: "HMIRuntime.AlarmLogging.UnknownMethod", operation: "call", classification: "unknown",
    });
  });

  it("distinguishes known synchronous and Promise-returning offline calls", () => {
    expect(classifyScriptApi("Tags.SysFct.UpdateTag", "call", "screen")).toMatchObject({
      classification: "not-simulated", offlineResult: "error-code",
    });
    expect(classifyScriptApi("HMIRuntime.Tags.SysFct.ChangeDBName", "call", "screen")).toMatchObject({
      classification: "not-simulated", offlineResult: "never-settles",
    });
    expect(classifyScriptApi("HMIRuntime.FileSystem.ReadFile", "call")).toMatchObject({
      classification: "not-simulated", offlineResult: "never-settles",
    });
    expect(classifyScriptApi("HMIRuntime.FileSystem.IsDirectory", "call")).toMatchObject({
      classification: "not-simulated", offlineResult: "error-code",
    });
    expect(classifyScriptApi("HMIRuntime.Device.SysFct.StopRuntime", "call")).toMatchObject({
      classification: "not-simulated", offlineResult: "never-settles",
    });
    expect(classifyScriptApi("HMIRuntime.Database.CreateConnection", "call")).toMatchObject({
      classification: "not-simulated", offlineResult: "never-settles",
    });
    expect(classifyScriptApi("HMIRuntime.Reporting.SysFct.ExecuteReport", "call")).toMatchObject({
      classification: "not-simulated", offlineResult: "never-settles",
    });
    expect(classifyScriptApi("HMIRuntime.Reporting.SysFct.UnknownReportOperation", "call")).toMatchObject({
      classification: "unknown",
    });
  });

  it("classifies simulated user functions and enforces the faceplate UI restrictions", () => {
    expect(classifyScriptApi("UI.SysFct.ChangeScreen", "call", "screen").classification).toBe("tier1");
    expect(classifyScriptApi("UI.SysFct.ChangeScreen", "call", "faceplate").classification).toBe("gap");
    expect(classifyScriptApi("UI.UserManagement.SysFct.ShowLoginDialog", "call", "faceplate").classification).toBe("gap");
    expect(classifyScriptApi("UI.SysFct.LogOff", "call", "screen").classification).toBe("simulated-user");
    expect(classifyScriptApi("HMIRuntime.UserManagement.HasUserRole", "call").classification).toBe("simulated-user");
    expect(classifyScriptApi("Tags.SysFct.SetTagValue", "call", "faceplate").classification).toBe("tier1");
    expect(classifyScriptApi("Tags.SysFct.ChangeDBName", "call", "faceplate").classification).toBe("gap");
    expect(classifyScriptApi("Tags.SysFct.UpdateTag", "call", "faceplate").classification).toBe("not-simulated");
  });

  it("allows only the UI namespace reads and focus call needed by a faceplate", () => {
    expect(classifyScriptApi("HMIRuntime.UI", "read", "faceplate")).toMatchObject({ namespace: true });
    expect(classifyScriptApi("UI.SysFct", "read", "faceplate")).toMatchObject({ namespace: true });
    expect(classifyScriptApi("UI.SysFct.SetFocusOnElement", "call", "faceplate").classification).toBe("tier1");
    expect(classifyScriptApi("UI.SysFct.SetFocusOnElement", "write", "faceplate").classification).toBe("gap");
    expect(classifyScriptApi("UI.SysFct", "call", "faceplate").classification).toBe("gap");
    expect(classifyScriptApi("UI.SysFct.OpenScreenInPopup", "call", "faceplate").classification).toBe("gap");
    expect(classifyScriptApi("UI.SysFct.LogOff", "call", "faceplate").classification).toBe("gap");
  });

  it("keeps faceplate interface names out of the classified path and permits reads only", () => {
    expect(classifyScriptApi("Faceplate.Properties.Example", "read")).toMatchObject({
      path: "Faceplate.Properties.*", classification: "tier1",
    });
    expect(classifyScriptApi("Faceplate.Properties.Example", "write")).toMatchObject({
      path: "Faceplate.Properties.*", classification: "gap",
    });
    expect(classifyScriptApi("HMIRuntime.Tags.Enums.hmiReadType.hmiReadDirect", "read").constant).toBe(1);
    expect(classifyScriptApi("UI.RootWindow.InteractiveZooming", "write").ignored).toBe(true);
  });
});
