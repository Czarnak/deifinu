// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScriptRunControls } from "../src/components/ScriptRunControls";
import { TagStore } from "../src/render/bindings/tagStore";
import { ScriptSession } from "../src/scripts/scriptSession";

function Controls({ session }: { session: ScriptSession }) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  return <ScriptRunControls session={session} state={state} />;
}

describe("script Run controls", () => {
  let host: HTMLDivElement;
  let root: Root;
  let session: ScriptSession;
  const nativeDialog = HTMLDialogElement.prototype;
  const methods = ["showModal", "close"] as const;
  const descriptors = methods.map((method) => Object.getOwnPropertyDescriptor(nativeDialog, method));
  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
    this.querySelector("button")?.focus();
  });
  const close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperties(nativeDialog, {
      showModal: { configurable: true, value: showModal },
      close: { configurable: true, value: close },
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    session = new ScriptSession({
      catalog: {
        screens: new Map(), faceplates: new Map(), globals: new Map(), modules: new Map(), diagnostics: [], roleNames: [],
        apiInventory: { scripts: [], totals: [], willStopBySource: new Map() },
      },
      store: new TagStore([]),
      tables: [],
      hasProductionPolicy: () => true,
      hash: () => Promise.resolve("synthetic-trust-prompt"),
      trustStore: { read: () => undefined, write: vi.fn() },
    });
    session.connect();
    act(() => root.render(<Controls session={session} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    session.disconnect();
    host.remove();
    methods.forEach((method, index) => {
      const descriptor = descriptors[index];
      if (descriptor) Object.defineProperty(nativeDialog, method, descriptor);
      else Reflect.deleteProperty(nativeDialog, method);
    });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function prompt() {
    await act(() => session.requestRun());
    const dialog = host.querySelector("dialog");
    if (!dialog) throw new Error("Missing script trust prompt.");
    return dialog;
  }

  it("opens once as a modal, focuses Keep Inspect, and dismisses on native Escape", async () => {
    const dismissTrust = vi.spyOn(session, "dismissTrust");
    const answerTrust = vi.spyOn(session, "answerTrust");
    const dialog = await prompt();
    act(() => root.render(<Controls session={session} />));

    expect(showModal).toHaveBeenCalledTimes(1);
    expect(dialog.open).toBe(true);
    expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent)
      .toBe("Allow scripts for this bundle?");
    expect(document.activeElement?.textContent).toBe("Keep Inspect");

    // Browsers send a cancel event to a modal dialog when Escape is pressed.
    const cancel = new Event("cancel", { cancelable: true });
    act(() => { dialog.dispatchEvent(cancel); });

    expect(cancel.defaultPrevented).toBe(true);
    expect(dismissTrust).toHaveBeenCalledTimes(1);
    expect(answerTrust).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(dismissTrust.mock.invocationCallOrder[0]!);
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Run");
  });

  it("closes the dialog before explicitly denying trust with Keep Inspect", async () => {
    const answerTrust = vi.spyOn(session, "answerTrust");
    const dialog = await prompt();
    const keepInspect = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Keep Inspect");
    if (!keepInspect) throw new Error("Missing Keep Inspect button.");
    act(() => keepInspect.click());

    expect(answerTrust).toHaveBeenCalledExactlyOnceWith(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(answerTrust.mock.invocationCallOrder[0]!);
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Review script permission");
    expect(session.getSnapshot().trust).toBe("denied");
  });
});
