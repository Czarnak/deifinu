import { useCallback, useEffect, useState } from "react";
import type { HostWindow } from "./transport/types";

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

export function useTheme(): { theme: Theme; setTheme: (next: Theme) => void; toggleTheme: () => void } {
  const [explicit, setExplicit] = useState<Theme | null>(() => readStoredTheme());
  const [system, setSystem] = useState<Theme>(() => readSystemTheme());
  const theme = explicit ?? system;

  useEffect(() => {
    applyTheme(theme);
    // Keep the native footer and dialogs in the same palette as the embedded viewer.
    const hostWindow = window as unknown as HostWindow;
    hostWindow.chrome?.webview?.postMessage(`deifinu:theme:${theme}`);
  }, [theme]);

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
