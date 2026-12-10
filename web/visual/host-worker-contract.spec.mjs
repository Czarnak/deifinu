import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const appDirectory = fileURLToPath(new URL("../../src/Deifinu.App/", import.meta.url));

async function readAppCode(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const sources = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== "bin" && entry.name !== "obj") {
      return readAppCode(path);
    }
    if (entry.isFile() && /\.(?:cs|xaml)$/.test(entry.name)) {
      return [{ path: relative(appDirectory, path), code: await readFile(path, "utf8") }];
    }
    return [];
  }));
  return sources.flat();
}

test("the desktop host listens only to top-level WebView2 messages", async () => {
  const sources = await readAppCode(appDirectory);
  const messageSubscriptions = [];
  for (const { path, code } of sources) {
    expect(code, path).not.toMatch(
      /\bDedicatedWorkerCreated\s*(?:\+=|=(?!=))|\badd_DedicatedWorkerCreated\s*\(|\bCoreWebView2DedicatedWorker\b/,
    );
    for (const match of code.matchAll(/\bWebMessageReceived\s*(?:\+=|=(?!=))|\badd_WebMessageReceived\s*\(/g)) {
      messageSubscriptions.push({ path, registration: match[0] });
    }
  }
  expect(messageSubscriptions).toEqual([
    { path: "MainWindow.xaml.cs", registration: expect.stringMatching(/^WebMessageReceived\s*\+=$/) },
  ]);
  const mainWindow = sources.find(({ path }) => path === "MainWindow.xaml.cs").code;
  expect(mainWindow).toMatch(/\bvar\s+web\s*=\s*Browser\s*\.\s*CoreWebView2\s*;/);
  expect(mainWindow).toMatch(/\bweb\s*\.\s*WebMessageReceived\s*\+=\s*OnWebMessageReceived\s*;/);
});
