import { create } from "zustand";
import { readBundle, type BundleEntry, type OpenedBundle } from "./bundle";
import { errorMessage } from "./errorMessage";
import { strings } from "./strings";
import {
  getDoctorReport,
  type DoctorCheck,
  type HostTransport,
} from "./transport";

export type BundleState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; errors: string[] }
  | { status: "ready"; bundle: OpenedBundle };

export type DoctorState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; checks: DoctorCheck[] };

export interface AppState {
  bundle: BundleState;
  doctor: DoctorState;
  /** Opens the bundle in the chosen files; a promise is accepted while a dropped folder is still being listed. */
  openBundle: (
    entries: BundleEntry[] | Promise<BundleEntry[]>,
  ) => Promise<void>;
  runSystemCheck: (transport: HostTransport) => Promise<void>;
}

async function loadBundle(
  entries: BundleEntry[] | Promise<BundleEntry[]>,
): Promise<BundleState> {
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

export const useAppStore = create<AppState>()((set) => {
  // Only the latest request of each kind may publish its result.
  let latestBundle = 0;
  let latestDoctor = 0;

  return {
    bundle: { status: "idle" },
    doctor: { status: "idle" },

    openBundle: async (entries) => {
      const request = ++latestBundle;
      set({ bundle: { status: "loading" } });
      const bundle = await loadBundle(entries);
      if (request === latestBundle) set({ bundle });
    },

    runSystemCheck: async (transport) => {
      const request = ++latestDoctor;
      set({ doctor: { status: "loading" } });
      const doctor = await loadDoctor(transport);
      if (request === latestDoctor) set({ doctor });
    },
  };
});
