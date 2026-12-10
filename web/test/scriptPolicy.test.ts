import { expect, it } from "vitest";
import { scriptPolicy } from "../src/scripts/scriptPolicy";

it("pins the production script policy", () => {
  expect(scriptPolicy).toBe(
    "default-src 'none'; script-src 'self' blob:; worker-src blob:; connect-src 'none'; " +
    "img-src 'self' blob: data:; style-src 'self'; font-src 'self'; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'",
  );
});
