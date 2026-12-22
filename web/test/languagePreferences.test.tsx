// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Problem } from "../src/language/contracts";
import { LanguagePreferences, ProblemHelp } from "../src/scriptEditing/LanguagePreferences";
import {
  defaultPreferences, parsePreferences, preferenceKey, savePreferences, useLanguagePreferences,
} from "../src/scriptEditing/useLanguagePreferences";

const problems: Problem[] = [
  { id: "syntax-body", severity: "error", origin: "JavaScript", message: "Invalid expression", from: 0, to: 1 },
  { id: "js.name", severity: "warning", origin: "JavaScript", message: "Unknown", from: 0, to: 1 },
  { id: "api.member", severity: "warning", origin: "Unified API", message: "Unknown member", from: 1, to: 2 },
  { id: "quality.promise", severity: "hint", origin: "Code quality", message: "Promise", from: 1, to: 2 },
];

function Fixture() {
  const filter = useLanguagePreferences();
  return <>
    <LanguagePreferences />
    <output>{filter(problems).map(p => p.id).join(",")}</output>
    <ProblemHelp id="quality.method" />
    <ProblemHelp id="syntax-body" />
    <ProblemHelp id={'<img src="bad">'} />
  </>;
}

describe("local script check preferences", () => {
  const dialogs = HTMLDialogElement.prototype;
  const descriptors = Object.getOwnPropertyDescriptors(dialogs);
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    dialogs.showModal = function () { this.open = true; };
    dialogs.close = function () { this.open = false; };
    savePreferences(defaultPreferences);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<Fixture />));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    for (const key of ["showModal", "close"] as const) {
      if (descriptors[key]) Object.defineProperty(dialogs, key, descriptors[key]);
      else Reflect.deleteProperty(dialogs, key);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem(preferenceKey);
  });

  const selected = () => host.querySelector("output")?.textContent;
  function click(selector: string) {
    const element = document.querySelector<HTMLElement>(selector)!;
    expect(element).not.toBeNull();
    act(() => element.click());
    return element;
  }

  it("uses Recommended by default and keeps each profile's rule overrides local", () => {
    expect(selected()).toBe("syntax-body,js.name,api.member");
    click(".language-check-settings");
    click('input[value="essential"]');
    expect(selected()).toBe("syntax-body,js.name");
    click('input[aria-label="api.member"]');
    expect(selected()).toBe("syntax-body,js.name,api.member");
    click('input[value="strict"]');
    expect(selected()).toBe("syntax-body,js.name,api.member,quality.promise");
    click('input[value="essential"]');
    expect(selected()).toBe("syntax-body,js.name,api.member");
    const saved = parsePreferences(localStorage.getItem(preferenceKey));
    expect(saved.profile).toBe("essential");
    expect(saved.overrides.essential).toEqual({ "api.member": true });
  });

  it("keeps all errors even when every advisory severity or category is hidden and resets settings", () => {
    click(".language-check-settings");
    click('input[value="JavaScript"]');
    expect(selected()).toBe("syntax-body,api.member");
    click('input[value="warning"]');
    expect(selected()).toBe("syntax-body");
    expect(document.querySelector<HTMLInputElement>('input[value="error"]')?.disabled).toBe(true);
    click(".language-preferences__reset");
    expect(selected()).toBe("syntax-body,js.name,api.member");
  });

  it("provides inert, offline rule examples and restores focus on Escape", () => {
    for (const id of ["quality.method", "syntax-body"]) {
      const opener = click(`[aria-label="Explain ${id}"]`);
      const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
      expect(dialog.textContent).toContain(id);
      expect(dialog.querySelectorAll("pre code")).toHaveLength(2);
      expect(document.querySelector("img, a")).toBeNull();
      act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
      expect(document.querySelector("dialog[open]")).toBeNull();
      expect(document.activeElement).toBe(opener);
    }
  });

  it("dismisses a nested explanation without closing settings and observes local changes from another tab", () => {
    click(".language-check-settings");
    const help = click('dialog [aria-label="Explain quality.method"]');
    const open = document.querySelectorAll("dialog[open]");
    expect(open.length).toBe(2);
    act(() => { open[1]!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(1);
    expect(document.activeElement).toBe(help);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: preferenceKey, newValue: JSON.stringify({ ...defaultPreferences, profile: "essential" }),
      }));
    });
    expect(selected()).toBe("syntax-body,js.name");
  });

  it("validates stored settings and remains usable without local storage", () => {
    expect(parsePreferences("bad data")).toEqual(defaultPreferences);
    expect(parsePreferences('{"profile":"anything","hiddenSeverities":["error"],"overrides":{"strict":{"syntax-body":false}}}'))
      .toEqual(defaultPreferences);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disabled"); });
    click(".language-check-settings");
    click('input[value="essential"]');
    expect(selected()).toBe("syntax-body,js.name");
    expect(document.querySelector("dialog")?.textContent).toContain("this session");
  });
});
