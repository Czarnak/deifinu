import { useCallback, useEffect, useRef, useState } from "react";
import type { HostTransport } from "./transport";

export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "deifinu:theme";

const darkQuery = "(prefers-color-scheme: dark)";

function readStoredTheme(): Theme | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : null;
  } catch {
    return null;
  }
}

function readSystemTheme(): Theme {
  if (typeof window === "undefined") return "light";
  try {
    return window.matchMedia?.(darkQuery).matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

export function resolveInitialTheme(): Theme {
  return readStoredTheme() ?? readSystemTheme();
}

export function useTheme(transport?: HostTransport): { theme: Theme; setTheme: (next: Theme) => void; toggleTheme: () => void } {
  const [explicit, setExplicit] = useState<Theme | null>(() => readStoredTheme());
  const [system, setSystem] = useState<Theme>(() => readSystemTheme());
  const theme = explicit ?? system;
  const previousTheme = useRef(theme);
  const pendingNotification = useRef(Promise.resolve());

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    // The host reads the initial theme when the viewer is ready.
    if (transport?.mode !== "desktop" || previousTheme.current === theme) return;
    previousTheme.current = theme;
    pendingNotification.current = pendingNotification.current.then(async () => {
      try {
        await transport.request("host.viewer.theme", { theme });
      } catch {
        // The viewer already applied the theme and can keep working independently.
      }
    });
  }, [theme, transport]);

  useEffect(() => {
    if (explicit !== null || typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia(darkQuery);
    const onChange = (event: MediaQueryListEvent): void => {
      setSystem(event.matches ? "dark" : "light");
    };
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, [explicit]);

  const setTheme = useCallback((next: Theme): void => {
    setExplicit(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* Theme switching still works when storage is unavailable. */
    }
    applyTheme(next);
  }, []);

  const toggleTheme = useCallback((): void => {
    setTheme(theme === "dark" ? "light" : "dark");
  }, [theme, setTheme]);

  return { theme, setTheme, toggleTheme };
}
