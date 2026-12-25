import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import MarkdownIt from "markdown-it";
import { referencePages, scriptReference } from "./scriptGuide.ts";

const defaultSource = fileURLToPath(new URL("../../docs/guide/", import.meta.url));
const limitationsFile = new URL("../../docs/known-limitations.md", import.meta.url);
const repositoryDocs = new URL("https://github.com/Czarnak/deifinu/blob/main/docs/");
const packageFile = new URL("../package.json", import.meta.url);
const guideLocation = new URL("https://guide.invalid/deifinu/guide/");
const safeName = /^[a-z0-9][a-z0-9._-]*$/;
const chapterName = /^[a-z0-9][a-z0-9-]*\.md$/;
const assetTypes = new Set([".css", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);

const markdown = new MarkdownIt({ html: false, linkify: false });
const validateLink = markdown.validateLink.bind(markdown);
markdown.validateLink = (url) => {
  if (!validateLink(url)) throw new Error(`Unsupported guide link: ${url}`);
  return true;
};
const escape = markdown.utils.escapeHtml;

function chapterTitle(token) {
  return token.children.map((part) => part.content).join("").trim();
}

function parseChapter(source, name, referenceLocation) {
  const environment = {};
  const tokens = markdown.parse(source, environment);
  const usedIds = new Set(["content"]);
  let title = null;

  for (const [index, token] of tokens.entries()) {
    if (token.type === "heading_open") {
      const heading = chapterTitle(tokens[index + 1]);
      if (token.tag === "h1") {
        if (title !== null || !heading) throw new Error(`Expected one chapter title in ${name}`);
        title = heading;
      }

      const slug = heading.normalize("NFKC").toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "section";
      let id = slug;
      for (let suffix = 2; usedIds.has(id); suffix++) id = `${slug}-${suffix}`;
      token.attrSet("id", id);
      usedIds.add(id);
    }

    for (const child of token.children ?? []) {
      if (child.type !== "link_open") continue;
      const href = child.attrGet("href");
      if (href && /^(?:\.\/)?[a-z0-9][a-z0-9-]*\.md(?=$|#)/.test(href)) {
        child.attrSet("href", referenceLocation
          ? new URL(href, referenceLocation).href
          : href.replace(/\.md(?=$|#)/, ".html"));
      }
    }
  }

  if (title === null) throw new Error(`Missing chapter title in ${name}`);
  return { title, body: markdown.renderer.render(tokens, markdown.options, environment) };
}

function assetFiles(directory, relative = "assets") {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const sourcePath = join(directory, entry.name);
    const destination = `${relative}/${entry.name}`;
    if (!safeName.test(entry.name)) throw new Error(`Invalid guide asset name: ${destination}`);
    if (entry.isDirectory()) {
      files.push(...assetFiles(sourcePath, destination));
    } else if (entry.isFile() && assetTypes.has(extname(entry.name))) {
      files.push([destination, readFileSync(sourcePath)]);
    } else {
      throw new Error(`Unsupported guide asset: ${destination}`);
    }
  }
  return files;
}

function pageHtml(chapter, pages, current, version) {
  const navigation = [...pages.entries()]
    .map(([name, page]) => `<a href="./${name}"${name === current ? ' aria-current="page"' : ""}>${escape(page.title)}</a>`)
    .join("\n      ");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escape(chapter.title)} | Deifinu guide</title>
  <link rel="stylesheet" href="./assets/guide.css">
</head>
<body>
  <a class="skip-link" href="#content">Skip to content</a>
  <header>
    <nav aria-label="Guide chapters">
      ${navigation}
    </nav>
  </header>
  <main id="content">
${chapter.body}
  </main>
  <footer>Deifinu ${escape(version)}</footer>
</body>
</html>
`;
}

function validateFiles(files) {
  const pages = new Map();
  for (const [name, content] of files) {
    if (!name.endsWith(".html")) continue;
    const window = new JSDOM(content).window;
    try {
      const anchors = [...window.document.querySelectorAll("[id]")].map((element) => element.id);
      if (new Set(anchors).size !== anchors.length) throw new Error(`Duplicate anchor in ${name}`);
      const links = [...window.document.querySelectorAll("a[href], img[src], link[href]")].map((element) => ({
        tag: element.localName,
        value: element.getAttribute(element.localName === "img" ? "src" : "href"),
      }));
      pages.set(name, { anchors: new Set(anchors), links });
    } finally {
      window.close();
    }
  }

  for (const [name, { links }] of pages) {
    for (const { tag, value } of links) {
      const reference = value.trim();
      const url = new URL(reference, new URL(name, guideLocation));
      if (tag === "a" && /^https:\/\//i.test(reference) && !url.username && !url.password) continue;
      const validRelative = reference && !/^(?:\/|\w+:)|\\/.test(reference) && url.origin === guideLocation.origin;
      const target = url.pathname;
      const file = target.startsWith(guideLocation.pathname) ? target.slice(guideLocation.pathname.length) : "";
      if (!validRelative || url.search || !files.has(file)) throw new Error(`Invalid guide reference in ${name}: ${value}`);
      const extension = extname(file);
      if (tag === "img" && (!file.startsWith("assets/") || !assetTypes.has(extension) || extension === ".css")) {
        throw new Error(`Invalid guide image in ${name}: ${value}`);
      }
      if (url.hash && !pages.get(file)?.anchors.has(decodeURIComponent(url.hash.slice(1)))) {
        throw new Error(`Missing guide anchor in ${name}: ${value}`);
      }
    }
  }
}

export function renderGuide({
  outputDirectory,
  sourceDirectory = defaultSource,
  version = JSON.parse(readFileSync(packageFile, "utf8")).version,
}) {
  const output = resolve(outputDirectory);
  if (existsSync(output) && (!lstatSync(output).isDirectory() || readdirSync(output).length !== 0)) {
    throw new Error("The guide output must be an empty directory without links.");
  }

  const source = resolve(sourceDirectory);
  const pages = new Map();
  const entries = readdirSync(source, { withFileTypes: true });
  if (!entries.some((entry) => entry.name === "assets" && entry.isDirectory())) {
    throw new Error("The guide source must contain an assets directory.");
  }
  const chapters = entries.filter((entry) => entry.isFile() && chapterName.test(entry.name));
  const names = chapters.map(({ name }) => name).sort();
  if (!names.includes("index.md")) throw new Error("The guide source must contain index.md.");
  for (const name of ["index.md", ...names.filter((chapter) => chapter !== "index.md")]) {
    const outputName = name.replace(/\.md$/, ".html");
    pages.set(outputName, parseChapter(readFileSync(join(source, name), "utf8"), name));
  }
  if (source === resolve(defaultSource)) {
    for (const name of referencePages) {
      const chapter = pages.get(name);
      if (!chapter) throw new Error("Missing script reference chapter for " + name);
      chapter.body += scriptReference(name, JSDOM.fragment("").ownerDocument);
    }
    pages.set("known-limitations.html", parseChapter(
      readFileSync(limitationsFile, "utf8"), "known-limitations.md", repositoryDocs,
    ));
  }

  const files = new Map(assetFiles(join(source, "assets")));
  for (const [name, chapter] of pages) {
    files.set(name, pageHtml(chapter, pages, name, version));
  }
  validateFiles(files);

  for (const [name, content] of files) {
    const file = join(output, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: "wx" });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error("Usage: node web/scripts/build-guide.mjs <guide-output-directory>");
  renderGuide({ outputDirectory: process.argv[2] });
}
