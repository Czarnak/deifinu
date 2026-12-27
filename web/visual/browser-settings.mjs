import { fileURLToPath } from "node:url";

export const webDirectory = fileURLToPath(new URL("../", import.meta.url));
export const browserSettings = {
  testDir: ".",
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  use: {
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    locale: "en-US",
    colorScheme: "light",
    trace: "retain-on-failure",
  },
};

export const siteServer = {
  cwd: webDirectory,
  command: "node scripts/serve-site.mjs",
  url: "http://127.0.0.1:4180/deifinu/",
};

// Keep site cases in exactly one suite. Only journeys that vary by engine run three times.
export const siteTests = { testMatch: "*.site.mjs", use: { baseURL: siteServer.url } };
export const integrationOnly = /@integration\b/;
