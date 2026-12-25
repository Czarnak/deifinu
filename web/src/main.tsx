import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { verifyScreenImport, type ScreenVerificationFiles } from "./editor/verifyScreenImport";
import { getLanguageAssetStatus, prepareLanguageAssets, subscribeLanguageAssets } from "./scriptEditing/languageAssets";
import "./styles.css";
import { createTransport } from "./transport";

const root = document.getElementById("root");
if (!root) throw new Error('index.html has no element with id "root"');

const transport = createTransport();
if (transport.mode === "desktop") {
  // The native approval dialog uses the same comparator as the editor and CLI.
  Object.defineProperty(globalThis, "deifinuVerifyImportedScreen", {
    value: (input: string | null) => {
      if (input === null) return "ready";
      const { expected, actual } = JSON.parse(input) as { expected: ScreenVerificationFiles; actual: ScreenVerificationFiles };
      return JSON.stringify(verifyScreenImport(expected, actual));
    },
  });
}

createRoot(root).render(
  <StrictMode>
    <App transport={transport} />
  </StrictMode>,
);

// Start the local asset download without creating a worker or delaying the UI.
// The editor subscribes to the same status and handles failures in place.
function reportLanguageAssets() {
  document.documentElement.dataset.languageAssets = getLanguageAssetStatus();
}
subscribeLanguageAssets(reportLanguageAssets);
reportLanguageAssets();
void prepareLanguageAssets().catch(() => undefined);
