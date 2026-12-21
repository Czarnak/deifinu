import { create } from "zustand";
import { readBundle, type BundleEntry, type OpenedBundle } from "./bundle";
import { errorMessage } from "./errorMessage";
import { loadExampleEntries, type ExampleAlias, type ExampleRoute } from "./examples/loadExample";
import { strings } from "./strings";
import {
  getDoctorReport,
  type DoctorCheck,
  type HostTransport,
} from "./transport";
import type { VciRequiredGap } from "./transport/vciSession";

export type BundleState =
  | { status: "idle" }
  | { status: "loading"; source?: "vciSession" }
  | { status: "error"; errors: string[] }
  | {
    status: "ready";
    bundle: OpenedBundle;
    source?: "vciSession";
    desktopProduced?: true;
    openId?: number;
    previewGaps?: readonly VciRequiredGap[];
    example?: { alias: ExampleAlias; screenPath: string | undefined };
  };

export type DoctorState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; checks: DoctorCheck[] };

type BundleEntries = BundleEntry[] | Promise<BundleEntry[]>;

export interface AppState {
  bundle: BundleState;
  exampleLoading: boolean;
  doctor: DoctorState;
  lastDoctorChecks: readonly DoctorCheck[];
  /** Opens the bundle in the chosen files; a promise is accepted while a dropped folder is still being listed. */
  openBundle: (entries: BundleEntries, desktopProduced?: boolean | Promise<boolean>) => Promise<void>;
  openExample: (route: ExampleRoute, load?: typeof loadExampleEntries) => Promise<void>;
  cancelExample: () => void;
  openVciBundle: (entries: Promise<BundleEntry[]>, desktopProduced?: boolean, previewGaps?: readonly VciRequiredGap[]) => Promise<void>;
  discardVciBundle: () => void;
  runSystemCheck: (transport: HostTransport) => Promise<void>;
}

async function loadBundle(
  entries: BundleEntries,
): Promise<Extract<BundleState, { status: "ready" | "error" }>> {
  try {
    const result = await readBundle(await entries);
    return result.ok
      ? { status: "ready", bundle: result.bundle }
      : { status: "error", errors: result.errors };
  } catch (error: unknown) {
    const message = strings.bundleErrors.folderUnreadable(errorMessage(error));
    return { status: "error", errors: [message] };
  }
}

function exampleScreenPath(bundle: OpenedBundle, name?: string): string | undefined {
  if (name === undefined) {
    return (bundle.screens.find((screen) => screen.name === "Overview") ?? bundle.screens[0])?.sourcePath;
  }
  const screens = bundle.screens.filter((screen) => screen.name === name);
  return screens.length === 1 ? screens[0]?.sourcePath : undefined;
}

async function loadDoctor(transport: HostTransport): Promise<DoctorState> {
  try {
    // The report comes from outside the page, so its shape is checked before it is shown.
    const report: Partial<{ checks: unknown }> | null =
      await getDoctorReport(transport);
    return Array.isArray(report?.checks)
      ? { status: "ready", checks: report.checks as DoctorCheck[] }
      : { status: "error", message: strings.systemCheck.invalidReport };
  } catch (error: unknown) {
    return { status: "error", message: errorMessage(error) };
  }
}

export const useAppStore = create<AppState>()((set, get) => {
  // Only the latest request of each kind may publish its result.
  let latestBundle = 0;
  let latestExample = 0;
  let latestDoctor = 0;

  const open = async (entries: BundleEntries, source?: "vciSession", desktopProduced: boolean | Promise<boolean> = false, previewGaps?: readonly VciRequiredGap[]) => {
    const request = ++latestBundle;
    latestExample++;
    const origin = source === undefined ? {} : { source };
    set({ bundle: { status: "loading", ...origin }, exampleLoading: false });
    const [bundle, trustedOrigin] = await Promise.all([loadBundle(entries), Promise.resolve(desktopProduced).catch(() => false)]);
    if (request !== latestBundle) return;
    set({ bundle: bundle.status === "ready" ? {
      ...bundle, ...origin, ...(trustedOrigin && { desktopProduced: true }),
      ...(previewGaps?.length ? { previewGaps } : {}), openId: request,
    } : bundle });
  };

  return {
    bundle: { status: "idle" },
    exampleLoading: false,
    doctor: { status: "idle" },
    lastDoctorChecks: [],

    openBundle: (entries, desktopProduced) => open(entries, undefined, desktopProduced),
    openExample: async ({ example: alias, screen }, load = loadExampleEntries) => {
      const request = ++latestExample;
      const opened = get().bundle;
      if (opened.status === "ready" && opened.example?.alias === alias) {
        const screenPath = exampleScreenPath(opened.bundle, screen);
        set({
          exampleLoading: false,
          bundle: screenPath === undefined ? opened : { ...opened, example: { alias, screenPath } },
        });
        return;
      }

      set({ exampleLoading: true });
      const result = await loadBundle(Promise.resolve().then(() => load(alias)));
      if (request !== latestExample) return;

      const current = get().bundle;
      const hasWork = current.status === "ready" || current.status === "loading";
      if (result.status === "error") {
        set({ exampleLoading: false, bundle: hasWork ? current : result });
        return;
      }

      const requestedPath = exampleScreenPath(result.bundle, screen);
      if (screen !== undefined && requestedPath === undefined && hasWork) {
        set({ exampleLoading: false });
        return;
      }
      const screenPath = requestedPath ?? exampleScreenPath(result.bundle);
      set({
        bundle: { ...result, openId: ++latestBundle, example: { alias, screenPath } },
        exampleLoading: false,
      });
    },
    cancelExample: () => {
      latestExample++;
      if (get().exampleLoading) set({ exampleLoading: false });
    },
    openVciBundle: (entries, desktopProduced, previewGaps) => open(entries, "vciSession", desktopProduced, previewGaps),

    discardVciBundle: () => {
      const { bundle } = get();
      if ((bundle.status !== "loading" && bundle.status !== "ready") || bundle.source !== "vciSession") return;
      latestBundle++;
      latestExample++;
      set({ bundle: { status: "idle" }, exampleLoading: false });
    },

    runSystemCheck: async (transport) => {
      const request = ++latestDoctor;
      set({ doctor: { status: "loading" } });
      const doctor = await loadDoctor(transport);
      if (request !== latestDoctor) return;
      set(doctor.status === "ready" ? { doctor, lastDoctorChecks: doctor.checks } : { doctor });
    },
  };
});
