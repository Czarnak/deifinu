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
  | { status: "loading"; source?: "vciSession" }
  | { status: "error"; errors: string[] }
  | { status: "ready"; bundle: OpenedBundle; source?: "vciSession"; desktopProduced?: true; openId?: number };

export type DoctorState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; checks: DoctorCheck[] };

type BundleEntries = BundleEntry[] | Promise<BundleEntry[]>;

export interface AppState {
  bundle: BundleState;
  doctor: DoctorState;
  lastDoctorChecks: readonly DoctorCheck[];
  /** Opens the bundle in the chosen files; a promise is accepted while a dropped folder is still being listed. */
  openBundle: (entries: BundleEntries, desktopProduced?: boolean | Promise<boolean>) => Promise<void>;
  openVciBundle: (entries: Promise<BundleEntry[]>, desktopProduced?: boolean) => Promise<void>;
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
  let latestDoctor = 0;

  const open = async (entries: BundleEntries, source?: "vciSession", desktopProduced: boolean | Promise<boolean> = false) => {
    const request = ++latestBundle;
    const origin = source === undefined ? {} : { source };
    set({ bundle: { status: "loading", ...origin } });
    const [bundle, trustedOrigin] = await Promise.all([loadBundle(entries), Promise.resolve(desktopProduced).catch(() => false)]);
    if (request !== latestBundle) return;
    set({ bundle: bundle.status === "ready" ? {
      ...bundle, ...origin, ...(trustedOrigin && { desktopProduced: true }), openId: request,
    } : bundle });
  };

  return {
    bundle: { status: "idle" },
    doctor: { status: "idle" },
    lastDoctorChecks: [],

    openBundle: (entries, desktopProduced) => open(entries, undefined, desktopProduced),
    openVciBundle: (entries, desktopProduced) => open(entries, "vciSession", desktopProduced),

    discardVciBundle: () => {
      const { bundle } = get();
      if ((bundle.status !== "loading" && bundle.status !== "ready") || bundle.source !== "vciSession") return;
      latestBundle++;
      set({ bundle: { status: "idle" } });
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
