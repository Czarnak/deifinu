import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const webDirectory = fileURLToPath(new URL("../", import.meta.url));
const baseURL = "http://127.0.0.1:4180/deifinu/";

export default defineConfig({
  testDir: "site",
  testMatch: "*.site.mjs",
  outputDir: "site-test-results",
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  projects: ["chromium", "firefox", "webkit"].map((browserName) => ({
    name: browserName,
    use: { browserName },
    // Native folder selection can consume the default test budget on a shared runner.
    ...(browserName === "webkit" ? { timeout: 60_000 } : {}),
  })),
  use: {
    baseURL,
    viewport: { width: 1440, height: 1000 },
    locale: "en-US",
    colorScheme: "light",
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: webDirectory,
    command: "node scripts/serve-site.mjs",
    url: baseURL,
  },
});
