import { useEffect } from "react";
import { entriesFromArchive } from "./bundle/fromArchive";
import { prepareDesktopArchive } from "./scripts/archiveTrust";
import { BundleView } from "./components/BundleView";
import { OpenBundle } from "./components/OpenBundle";
import { OpenVciWorkspace } from "./components/OpenVciWorkspace";
import { SystemCheck } from "./components/SystemCheck";
import { useAppStore } from "./store";
import { strings } from "./strings";
import type { HostTransport } from "./transport";

const text = strings.app;
const commit = import.meta.env.DEIFINU_COMMIT;

/** A folder dropped beside the drop zone would otherwise make the browser leave the app to open it. */
function useIgnoreStrayDrops(): void {
  useEffect(() => {
    const ignore = (event: Event): void => event.preventDefault();
    window.addEventListener("dragover", ignore);
    window.addEventListener("drop", ignore);
    return () => {
      window.removeEventListener("dragover", ignore);
      window.removeEventListener("drop", ignore);
    };
  }, []);
}

export function App({ transport }: { transport: HostTransport }) {
  const bundle = useAppStore((state) => state.bundle);
  const doctor = useAppStore((state) => state.doctor);
  const openBundle = useAppStore((state) => state.openBundle);
  const openVciBundle = useAppStore((state) => state.openVciBundle);
  const discardVciBundle = useAppStore((state) => state.discardVciBundle);
  const runSystemCheck = useAppStore((state) => state.runSystemCheck);
  const isDesktop = transport.mode === "desktop";

  useEffect(() => {
    if (!isDesktop) return;
    // The native window waits for a successful viewer mount after WebView2 navigation.
    document.documentElement.dataset.viewerReady = "true";
    return () => { delete document.documentElement.dataset.viewerReady; };
  }, [isDesktop]);

  useEffect(() => {
    if (isDesktop) void runSystemCheck(transport);
  }, [isDesktop, transport, runSystemCheck]);
  useIgnoreStrayDrops();

  return (
    <>
      <header>
        <h1>{text.title}</h1>
        <span className="badge">
          <span className="visually-hidden">{text.modeLabel}: </span>
          {text.mode[transport.mode]}
        </span>
      </header>
      <main>
        {isDesktop && <SystemCheck state={doctor} transport={transport} />}
        {isDesktop && (
          <OpenVciWorkspace
            transport={transport}
            onOpen={openVciBundle}
            onWorkspaceChange={discardVciBundle}
          />
        )}
        <OpenBundle onOpen={(entries) => void openBundle(entries)} onArchive={isDesktop ? (file) => {
          const prepared = prepareDesktopArchive(file);
          void openBundle(prepared.then(({ archive }) => entriesFromArchive(archive)),
            prepared.then(({ desktopProduced }) => desktopProduced));
        } : undefined} />
        <BundleView state={bundle} desktopProduced={isDesktop && bundle.status === "ready" && bundle.desktopProduced === true} />
      </main>
      <footer className="build-footer">
        <span>{text.version} {import.meta.env.DEIFINU_VERSION}</span>
        <span>{text.commit} <code title={commit ?? undefined}>{commit?.slice(0, 12) ?? text.unknownCommit}</code></span>
      </footer>
    </>
  );
}
