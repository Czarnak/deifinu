import { defineConfig } from "@playwright/test";
import { browserSettings, integrationOnly, siteServer, siteTests, webDirectory } from "./browser-settings.mjs";

const url = "http://127.0.0.1:4179";

export default defineConfig({
  ...browserSettings,
  outputDir: "test-results/integration",
  projects: [
    { name: "viewer", testMatch: "*.spec.mjs", use: { baseURL: url } },
    { name: "site", ...siteTests, grep: integrationOnly },
  ],
  webServer: [{
    cwd: webDirectory,
    command: "npm run preview -- --host 127.0.0.1 --port 4179 --strictPort",
    url,
  }, siteServer],
});
