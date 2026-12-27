import { defineConfig } from "@playwright/test";
import { browserSettings } from "./browser-settings.mjs";

const url = "http://127.0.0.1:4181";

export default defineConfig({
  ...browserSettings,
  testMatch: "*.fidelity.mjs",
  outputDir: "test-results/fidelity",
  snapshotPathTemplate: "{testDir}/snapshots/{arg}{ext}",
  use: { ...browserSettings.use, baseURL: url, viewport: { width: 800, height: 600 } },
  webServer: { command: "node fidelity/serve.mjs", url },
});
