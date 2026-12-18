import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const mount = "/deifinu/";
const directory = await realpath(fileURLToPath(new URL("../../artifacts/site/", import.meta.url)));
const port = Number(process.argv[2] ?? "4180");
const contentTypes = new Map([
  [".avif", "image/avif"],
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".webp", "image/webp"],
]);

async function findResource(pathname) {
  if (!pathname.startsWith(mount)) return null;
  const path = resolve(directory, "." + decodeURIComponent(pathname.slice(mount.length - 1)));
  const candidate = await realpath(pathname.endsWith("/") ? resolve(path, "index.html") : path);
  const local = relative(directory, candidate);
  if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) return null;
  const info = await stat(candidate);
  if (info.isFile()) return { candidate, size: info.size };
  if (info.isDirectory()) return { redirect: pathname + "/" };
  return null;
}

createServer(async (request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const pathname = URL.parse(request.url, "http://localhost")?.pathname ?? "";
  const resource = await findResource(pathname).catch(() => null);
  if (pathname === "/deifinu" || resource?.redirect) {
    response.writeHead(308, { Location: resource?.redirect ?? mount }).end();
    return;
  }
  if (!resource) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  const type = contentTypes.get(extname(resource.candidate)) ?? "text/plain; charset=utf-8";
  response.writeHead(200, {
    "Content-Type": type,
    "Content-Length": resource.size,
    "X-Content-Type-Options": "nosniff",
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(resource.candidate).on("error", () => response.destroy()).pipe(response);
}).listen(port, "127.0.0.1", () => {
  console.log(`Deifinu site preview at http://127.0.0.1:${port}${mount}`);
});
