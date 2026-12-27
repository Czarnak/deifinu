import { fileURLToPath } from "node:url";
import { build, preview } from "vite";
import react from "@vitejs/plugin-react";

// Keep this test entry point out of the viewer, desktop assets and published site.
const config = {
  root: fileURLToPath(new URL(".", import.meta.url)),
  configFile: false,
  publicDir: false,
  build: { outDir: "../test-results/renderer", emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 4181, strictPort: true },
};

await build({ ...config, plugins: [react()] });
await preview(config);
