// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_STORAGE_KEY, useTheme } from "../src/theme";

function ThemeHarness() {
  const { theme, toggleTheme } = useTheme();
  return (
    <button type="button" data-testid="toggle" data-theme-value={theme} onClick={toggleTheme}>
      {theme}
    </button>
  );
}

function mockMatchMedia(matches: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const media = {
    matches,
    media: "(prefers-color-scheme: dark)",
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener),
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => media),
  });
  return {
    emit(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener({ matches: next } as MediaQueryListEvent);
    },
  };
}

describe("useTheme", () => {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = "";
  });

  afterEach(() => {
    localStorage.clear();
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else Reflect.deleteProperty(window, "matchMedia");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults to system preference and tracks system changes when no override is stored", () => {
    const mm = mockMatchMedia(true);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(<ThemeHarness />));
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(document.documentElement.style.colorScheme).toBe("dark");
      expect(container.querySelector("button")?.textContent).toBe("dark");

      flushSync(() => mm.emit(false));
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(container.querySelector("button")?.textContent).toBe("light");
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("sends the active theme to the desktop host and persists explicit changes", () => {
    mockMatchMedia(false);
    const postMessage = vi.fn();
    vi.stubGlobal("chrome", { webview: { postMessage } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(<ThemeHarness />));
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(postMessage).toHaveBeenLastCalledWith("deifinu:theme:light");

      const button = container.querySelector("button")!;
      flushSync(() => button.click());
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(document.documentElement.style.colorScheme).toBe("dark");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
      expect(postMessage).toHaveBeenLastCalledWith("deifinu:theme:dark");

      flushSync(() => button.click());
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      expect(postMessage).toHaveBeenLastCalledWith("deifinu:theme:light");
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("restores stored preference over system preference", () => {
    mockMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(<ThemeHarness />));
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(container.querySelector("button")?.textContent).toBe("dark");
    } finally {
      root.unmount();
      container.remove();
    }
  });
});
