// ES module replacements for the CommonJS helpers that Ajv standalone code requires at runtime.
// scripts/generate.mjs rewrites each `require("<module>")` in the generated validators to
// `ajvRuntime["<module>"]`, so the browser bundle contains no `require` calls.
// Every key here must keep the export shape of the CommonJS module it replaces.
import { fullFormats } from "ajv-formats/dist/formats.js";
import equal from "fast-deep-equal";

/** Length of a string in Unicode code points (same algorithm as ajv/dist/runtime/ucs2length). */
export function ucs2length(value: string): number {
  let length = 0;
  let pos = 0;
  while (pos < value.length) {
    length++;
    const code = value.charCodeAt(pos++);
    if (code >= 0xd800 && code <= 0xdbff && pos < value.length) {
      if ((value.charCodeAt(pos) & 0xfc00) === 0xdc00) pos++;
    }
  }
  return length;
}

export const ajvRuntime: Readonly<Record<string, unknown>> = Object.freeze({
  "ajv/dist/runtime/equal": { default: equal },
  "ajv/dist/runtime/ucs2length": { default: ucs2length },
  "ajv-formats/dist/formats": { fullFormats },
});
