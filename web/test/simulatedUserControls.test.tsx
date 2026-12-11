// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BundleScenario } from "../src/bundle";
import { SimulatorControls } from "../src/components/SimulatorControls";
import { TagStore } from "../src/render/bindings/tagStore";

describe("simulator user controls", () => {
  let host: HTMLDivElement;
  let root: Root;
  let store: TagStore;
  const nativeDialog = HTMLDialogElement.prototype;
  const methods = ["showModal", "close"] as const;
  const descriptors = methods.map((method) => Object.getOwnPropertyDescriptor(nativeDialog, method));

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // jsdom provides the element but does not implement its top-layer methods.
    Object.defineProperties(nativeDialog, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
      close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    store = new TagStore([]);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    methods.forEach((method, index) => {
      const descriptor = descriptors[index];
      if (descriptor) Object.defineProperty(nativeDialog, method, descriptor);
      else Reflect.deleteProperty(nativeDialog, method);
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function button(text: string) {
    const node = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.trim() === text);
    if (!node) throw new Error(`Missing button ${text}.`);
    return node;
  }

  function input(label: string) {
    const node = Array.from(host.querySelectorAll("label"))
      .find((item) => item.textContent?.trim() === label)?.querySelector("input");
    if (!node) throw new Error(`Missing input ${label}.`);
    return node;
  }

  function type(label: string, value: string) {
    const node = input(label);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(node, value);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("applies discovered and custom roles, then signs out or restores the default identity", () => {
    act(() => root.render(<SimulatorControls store={store} scope="" schemaVersion="0.4" scenarios={[]}
      roleChoices={["Demo Reviewer"]} />));
    expect(host.textContent).toContain("Default user · all roles");
    act(() => button("Edit simulated user").click());
    expect(host.querySelector("dialog")?.open).toBe(true);

    type("User name", "Example Operator");
    act(() => input("Demo Reviewer").click());
    type("Custom role", "Demo Inspection");
    act(() => button("Add role").click());
    expect(input("Demo Inspection").checked).toBe(true);
    act(() => button("Apply user").click());

    expect(store.simulatedUser).toEqual({ name: "Example Operator", roles: ["Demo Reviewer", "Demo Inspection"] });
    expect(store.read({ scope: "", path: "@UserName" })?.value).toBe("Example Operator");
    expect(host.querySelector("dialog")).toBeNull();

    act(() => button("Edit simulated user").click());
    act(() => button("Log out").click());
    expect(store.simulatedUser).toEqual({ name: "", roles: [] });
    expect(host.textContent).toContain("Logged out");
    expect(store.read({ scope: "", path: "@UserName" })?.value).toBe("");

    act(() => button("Edit simulated user").click());
    act(() => button("Use default user").click());
    expect(store.simulatedUser).toBeUndefined();
    expect(host.textContent).toContain("Default user · all roles");
  });

  it("opens on each new script login request and acknowledges the dismissed request", () => {
    const onDismissLogin = vi.fn<(request: object) => void>();
    function render(loginRequest: object) {
      act(() => root.render(<SimulatorControls store={store} scope="" schemaVersion="0.4" scenarios={[]}
        loginRequest={loginRequest} onDismissLogin={onDismissLogin} />));
    }

    const first = {};
    render(first);
    expect(host.querySelector("dialog")?.open).toBe(true);
    act(() => button("Cancel").click());
    expect(onDismissLogin.mock.calls[0]?.[0]).toBe(first);
    expect(host.querySelector("dialog")).toBeNull();
    render(first);
    expect(host.querySelector("dialog")).toBeNull();

    const second = {};
    render(second);
    const dialog = host.querySelector("dialog");
    expect(dialog?.open).toBe(true);
    act(() => { dialog?.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(onDismissLogin.mock.calls[1]?.[0]).toBe(second);
    expect(host.querySelector("dialog")).toBeNull();
    expect(store.simulatedUser).toBeUndefined();
  });

  it("applies and downloads a scalar scenario with an explicit user", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const scenarios: BundleScenario[] = [{
      path: "scenarios/demo-user.json",
      scenario: {
        schemaVersion: "0.6", name: "Demo user", values: { "@UserName": "Legacy" },
        user: { name: "Example Operator", roles: ["Demo Reviewer"] },
      },
    }];
    const download = vi.fn<(blob: Blob) => string>(() => "blob:scenario");
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = download;
      static override revokeObjectURL = () => undefined;
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    act(() => root.render(<SimulatorControls store={store} scope="" schemaVersion="0.4" scenarios={scenarios} />));
    const select = host.querySelector("select")!;
    act(() => {
      select.value = scenarios[0]!.path;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(store.read({ scope: "", path: "@UserName" })?.value).toBe("Example Operator");
    expect(host.textContent).toContain("Example Operator · Demo Reviewer");

    act(() => button("Save scenario").click());
    type("Scenario name", "Review profile");
    act(() => button("Download scenario").click());
    const blob = download.mock.calls[0]?.[0];
    if (!blob) throw new Error("Missing scenario download.");
    const json = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("Missing scenario text."));
      };
      reader.onerror = reject;
      reader.readAsText(blob);
    });
    expect(JSON.parse(json)).toMatchObject({
      schemaVersion: "0.6", name: "Review profile", user: { name: "Example Operator", roles: ["Demo Reviewer"] },
    });
    vi.runAllTimers();
  });
});
