import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const demo = fileURLToPath(new URL("../../../examples/render-demo.deifinu/", import.meta.url));
const screenCounts = new Map([["small", 5], ["medium", 10], ["large", 30]]);
// The demo's Graphics screen lacks a converter type and fails import checks.
const excluded = new Set(["screens/Graphics.json", "source/DemoStation/DemoPanel/Screens/Graphics.screen.hmi.yml"]);
const include = path => !excluded.has(path);

// Keep the edited screen and its companions identical across sizes. Scale the
// rest of the project with the demo's dense screen and matching projection.
async function extendBundle(bundle, contents, count) {
  const view = JSON.parse(await readFile(join(bundle, "screens/Stress.json"), "utf8"));
  const source = await readFile(join(bundle, "source", view.sourcePath), "utf8");
  if (!/^  Stress:$/m.test(source)) throw new Error("Missing Stress screen in demo source");
  for (let index = 1; index <= count; index++) {
    const name = `Stress${index}`;
    const screen = `screens/${name}.json`;
    const sourcePath = view.sourcePath.replace("Stress.screen.", `${name}.screen.`);
    const projection = { ...view, name, sourcePath, root: { ...view.root, name } };
    await writeFile(join(bundle, screen), JSON.stringify(projection), { flag: "wx" });
    await writeFile(join(bundle, "source", sourcePath), source.replace(/^  Stress:$/m, `  ${name}:`), { flag: "wx" });
    contents.screens.push(screen);
    contents.sources.push(`source/${sourcePath}`);
  }
}

// Seed all inputs before timing either executable. Neither CLI gets to
// determine the bytes of its own starting project.
export async function prepareFixture(root, size = "small") {
  const count = screenCounts.get(size);
  if (count === undefined) throw new Error(`Unknown CLI fixture size: ${size}`);
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length) throw new Error("CLI fixture requires an empty directory");

  const bundle = join(root, "bundle");
  await cp(demo, bundle, {
    recursive: true,
    filter: path => include(relative(demo, path).replaceAll("\\", "/")),
  });
  const manifestPath = join(bundle, "bundle.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.contents.screens = manifest.contents.screens.filter(include);
  manifest.contents.sources = manifest.contents.sources.filter(include);
  await extendBundle(bundle, manifest.contents, count - manifest.contents.screens.length);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const project = join(root, "project");
  await cp(bundle, project, { recursive: true });
  await cp(join(bundle, "source"), join(root, "vci"), { recursive: true });
  await cp(join(bundle, "source"), join(project, ".editor/baseline/source"), { recursive: true });

  // Version 1 editor metadata includes retained tag tables as well as screens.
  const { sources, resources } = manifest.contents;
  const baseline = [];
  for (const path of new Set([...sources, ...resources.filter(path => path.startsWith("source/"))])) {
    const hash = createHash("sha256").update(await readFile(join(project, path))).digest("hex");
    baseline.push({ path, hash });
  }
  await writeFile(join(project, ".editor/project.json"), JSON.stringify({ version: 1, baseline }));
  await writeFile(join(root, "ops.json"), JSON.stringify({
    screen: "Overview",
    operations: [{ op: "moveItem", item: "Heading", left: 40 }],
  }));
}
