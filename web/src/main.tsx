import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { verifyScreenImport, type ScreenVerificationFiles } from "./editor/verifyScreenImport";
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
