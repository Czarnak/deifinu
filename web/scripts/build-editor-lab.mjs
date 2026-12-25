import { execFileSync } from "node:child_process";
import { build } from "vite";
import { verifyViewer } from "./verify-viewer.mjs";
import { resolve } from "node:path";

// A separate, opt-in viewer. Neither adapter is imported by the application.
await build({ mode: "editor-lab" });
execFileSync(process.execPath, ["../scripts/generate-distribution-notices.mjs", "web", "--editor-lab"], { stdio: "inherit" });
verifyViewer(resolve("dist-editor-lab"));
