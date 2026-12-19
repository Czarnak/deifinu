import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderGuide } from "./build-guide.mjs";
import { verifyViewer } from "./verify-viewer.mjs";

const repo = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const viewer = join(repo, "web", "dist");
const source = join(repo, "web", "site");
const artifacts = join(repo, "artifacts");
const output = join(artifacts, "site");
const schemas = join(repo, "schema");
const schemaBase = "https://czarnak.github.io/deifinu/schema/v0/";

function schemaFiles() {
  const names = readdirSync(schemas).filter((name) => name.endsWith(".schema.json"));
  if (names.length !== 8) throw new Error("Expected eight versioned schema files.");
  for (const name of names) {
    const schema = JSON.parse(readFileSync(join(schemas, name), "utf8"));
    if (schema.$id !== schemaBase + name) {
      throw new Error(`The schema identifier does not match the site path for ${name}.`);
    }
  }
  return names;
}

function prepareOutput() {
  mkdirSync(artifacts, { recursive: true });
  if (realpathSync(artifacts) !== artifacts) throw new Error("The artifacts directory must be inside the repository.");
  if (existsSync(output)) {
    if (!lstatSync(output).isDirectory() || realpathSync(output) !== output) {
      throw new Error("The site output must be a regular artifacts/site directory.");
    }
    rmSync(output, { recursive: true });
  }
  mkdirSync(output);
}

function copy(sourceFile, path) {
  const destination = join(output, path);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(sourceFile, destination);
}

const { paths, version } = verifyViewer(viewer);
const names = schemaFiles();
prepareOutput();
const landingPage = readFileSync(join(source, "index.html"), "utf8");
writeFileSync(join(output, "index.html"), landingPage.replace("{{version}}", () => version), { flag: "wx" });
copy(join(source, "site.css"), "site.css");
for (const path of paths) copy(join(viewer, path), join("app", path));
renderGuide({ outputDirectory: join(output, "guide"), version });
for (const name of names) copy(join(schemas, name), join("schema", "v0", name));
console.log(`Built Deifinu ${version} site in artifacts/site.`);
