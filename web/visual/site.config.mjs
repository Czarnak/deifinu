import { defineConfig } from "@playwright/test";
import { browserSettings, integrationOnly, siteServer, siteTests } from "./browser-settings.mjs";

export default defineConfig({
  ...browserSettings,
  outputDir: "site-test-results",
  projects: ["chromium", "firefox", "webkit"].map((browserName) => ({
    name: browserName,
    testMatch: siteTests.testMatch,
    grepInvert: integrationOnly,
    use: { ...siteTests.use, browserName },
  })),
  webServer: siteServer,
});
