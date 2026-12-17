/**
 * server.mjs — serves the runtime and game source so the browser harness can fetch and
 * import real modules. Pass --lan to bind 0.0.0.0 and print LAN / Tailscale URLs.
 */
import http from "node:http";
import { open, realpath, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const publicDirs = ["runtime", "aftershock-src"].map(dir => path.join(root, dir));
const isPublic = file => publicDirs.some(dir => file === dir || file.startsWith(dir + path.sep));
const MT = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wgsl": "text/plain",
  ".yml": "text/plain",
  ".yaml": "text/plain",
  ".json": "application/json",
  ".css": "text/css",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".wasm": "application/wasm",
  ".sql": "text/plain",
  ".md": "text/plain",
  ".txt": "text/plain",
};

const PORT = Number(process.env.PORT) || 8735;
const LAN = process.argv.includes("--lan");
const HOST = process.env.HOST || (LAN ? "0.0.0.0" : "127.0.0.1");

function respond(response, status, message, headers = {}) {
  response.writeHead(status, { "content-type": "text/plain", ...headers });
  response.end(message);
}

http.createServer(async (request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return respond(response, 405, "Method not allowed", { allow: "GET, HEAD" });
  }

  let pathname;
  try {
    pathname = decodeURIComponent(request.url.split("?")[0]);
  } catch {
    return respond(response, 400, "Invalid request path");
  }
  if (!pathname.startsWith("/") || /[\\\0]/.test(pathname)) {
    return respond(response, 400, "Invalid request path");
  }

  let file = path.resolve(root, "." + pathname);
  if (!isPublic(file)) return respond(response, 404, "Not found");

  let handle;
  try {
    file = await realpath(file);
    if (!isPublic(file)) return respond(response, 404, "Not found");
    if ((await stat(file)).isDirectory()) {
      file = await realpath(path.join(file, "index.html"));
      if (!isPublic(file)) return respond(response, 404, "Not found");
    }
    const info = await stat(file);
    if (!info.isFile()) return respond(response, 404, "Not found");

    if (request.method === "GET") handle = await open(file, "r");
    const ext = path.extname(file).toLowerCase();
    response.writeHead(200, {
      "content-type": MT[ext] || "application/octet-stream",
      "content-length": info.size,
      "cache-control": ext === ".glb" ? "public, max-age=3600" : "no-store",
      "access-control-allow-origin": "*",
    });
    if (handle) await pipeline(handle.createReadStream(), response);
    else response.end();
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
    } else if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code)) {
      respond(response, 404, "Not found");
    } else {
      respond(response, 500, "Unable to serve file");
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}).listen(PORT, HOST, () => {
  console.log(`serving ${root}`);
  console.log(`  -> http://127.0.0.1:${PORT}/runtime/index.html`);
  if (HOST === "0.0.0.0") {
    const nets = os.networkInterfaces();
    for (const [iface, addrs] of Object.entries(nets)) {
      for (const a of (addrs || [])) {
        if (a.family === "IPv4" && !a.internal) {
          console.log(`  -> http://${a.address}:${PORT}/runtime/index.html (${iface})`);
        }
      }
    }
  }
});
