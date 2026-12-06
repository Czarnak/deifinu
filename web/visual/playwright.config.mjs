import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const webDirectory = fileURLToPath(new URL("../", import.meta.url));
const url = "http://127.0.0.1:4179";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.mjs",
  snapshotPathTemplate: "{testDir}/snapshots/{arg}{ext}",
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  use: {
    baseURL: url,
    browserName: "chromium",
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    locale: "en-US",
    colorScheme: "light",
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: webDirectory,
    command: "npm run preview -- --host 127.0.0.1 --port 4179 --strictPort",
    url,
  },
});
