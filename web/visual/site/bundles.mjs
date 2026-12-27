/* global DataTransfer, DragEvent, document */

import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { errors, expect, test } from "@playwright/test";
import { bundleFolderInput } from "../workspace.mjs";

export const renderDemoFolder = fileURLToPath(new URL("../../../examples/render-demo.deifinu/", import.meta.url));
export const scriptDemoFolder = fileURLToPath(new URL("../../../examples/script-demo.deifinu/", import.meta.url));

export async function activateWithKeyboard(page, control) {
  await expect(control).toBeVisible();
  for (let tabs = 0; tabs < 60; tabs++) {
    if (await control.evaluate((element) => element === document.activeElement)) {
      await page.keyboard.press("Enter");
      return;
    }
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
  await page.keyboard.press("Enter");
}

export async function chooseBundle(page, buttonName, files) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    activateWithKeyboard(page, page.getByRole("button", { name: buttonName, exact: true })),
  ]);
  const input = chooser.element();
  if (await input.getAttribute("webkitdirectory") !== null) {
    await setBundleDirectory(page, files, input);
  } else {
    await chooser.setFiles(files);
  }
}

export async function setBundleDirectory(page, directory, input = bundleFolderInput(page)) {
  if (page.context().browser()?.browserType().name() !== "webkit") {
    await input.setInputFiles(directory);
    return;
  }

  const [previousInspector] = await page.locator(".screen-inspector").elementHandles();
  // Playwright's WebKit directory setter can miss the native input event and wait after the
  // application has already received the files. Arm a separate change check before selecting.
  await input.evaluate((element) => {
    element.removeAttribute("data-test-folder-selected");
    element.addEventListener("change", (event) => {
      if (event.isTrusted && element.files?.length) {
        element.setAttribute("data-test-folder-selected", "yes");
      }
    }, { once: true });
  });
  try {
    await input.setInputFiles(directory, { timeout: 3_000 });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError) || await input.getAttribute("data-test-folder-selected") !== "yes") {
      throw error;
    }
    test.info().annotations.push({ type: "webkit", description: "Directory changed without a Playwright acknowledgement." });
  }
  await expect.poll(() => input.getAttribute("data-test-folder-selected")).toBe("yes");
  if (previousInspector) {
    await expect.poll(() => previousInspector.evaluate((element) => element.isConnected)).toBe(false);
  }
}

export function openedBundle(page, name) {
  return page.getByRole("status").filter({ hasText: `Bundle opened: ${name}` });
}

export async function dropArchive(page, { name, mimeType, buffer }) {
  // Drop over the visible heading and let the events bubble to the enclosing drop zone.
  const heading = page.getByRole("heading", { name: "Open a bundle", exact: true });
  return heading.evaluate((target, { filename, type, content }) => {
    if (typeof DataTransfer !== "function" || typeof DragEvent !== "function") return false;
    const dataTransfer = new DataTransfer();
    const bytes = Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
    dataTransfer.items.add(new File([bytes], filename, { type }));
    const eventOptions = { dataTransfer, bubbles: true, cancelable: true };
    const drop = new DragEvent("drop", eventOptions);
    if (drop.dataTransfer?.files.length !== 1 || typeof dataTransfer.items[0]?.webkitGetAsEntry !== "function") {
      return false;
    }
    target.dispatchEvent(new DragEvent("dragover", eventOptions));
    target.dispatchEvent(drop);
    if (!drop.defaultPrevented) throw new Error("The viewer did not handle the archive drop.");
    return true;
  }, { filename: name, type: mimeType, content: buffer.toString("base64") });
}

/** Builds one synthetic archive with actual DEFLATE records, independent of the viewer's ZIP reader. */
export async function deflatedBundle(folder) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort();
  const localRecords = [];
  const centralRecords = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(relative(folder, file).replaceAll("\\", "/"));
    const bytes = await readFile(file);
    const compressed = deflateRawSync(bytes);
    const checksum = crc32(bytes);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    localRecords.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralRecords.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const directory = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localRecords, directory, end]);
}
