// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_STORAGE_KEY, useTheme } from "../src/theme";
import type { HostTransport } from "../src/transport";

function ThemeHarness({ transport }: { transport?: HostTransport }) {
  const { theme, toggleTheme } = useTheme(transport);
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

  it("sends desktop themes in order despite a failed host request and persists explicit changes", async () => {
    mockMatchMedia(false);
    let rejectFirstRequest!: (error: Error) => void;
    const firstRequest = new Promise<never>((_, reject) => { rejectFirstRequest = reject; });
    type RequestArgs = Parameters<HostTransport["request"]>;
    const request = vi.fn<(...args: RequestArgs) => Promise<unknown>>()
      .mockReturnValueOnce(firstRequest)
      .mockResolvedValue(undefined);
    const transport: HostTransport = {
      mode: "desktop",
      request: <T,>(...args: RequestArgs) => request(...args) as Promise<T>,
    };
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(<ThemeHarness transport={transport} />));
      expect(document.documentElement.dataset.theme).toBe("light");
      await Promise.resolve();
      expect(request).not.toHaveBeenCalled();

      const button = container.querySelector("button")!;
      flushSync(() => button.click());
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(document.documentElement.style.colorScheme).toBe("dark");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith("host.viewer.theme", { theme: "dark" }));

      flushSync(() => button.click());
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);

      rejectFirstRequest(new Error("Host unavailable"));
      await vi.waitFor(() => expect(request.mock.calls).toEqual([
        ["host.viewer.theme", { theme: "dark" }],
        ["host.viewer.theme", { theme: "light" }],
      ]));
      expect(document.documentElement.dataset.theme).toBe("light");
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
