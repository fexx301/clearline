import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCyclicAuditEpoch } from "../engine/src/desk.ts";
import { fetchLiveHashKeySnapshot } from "../engine/src/hskReader.ts";
import { HspMcpClient } from "../engine/src/hspClient.ts";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const PORT = Number(process.env.PORT ?? 4177);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function serializeBigInts(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(serializeBigInts);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeBigInts(v);
    }
    return out;
  }
  return value;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);

  try {
    if (url.pathname === "/api/epoch") {
      const epoch = buildCyclicAuditEpoch(1);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(serializeBigInts(epoch)));
      return;
    }

    if (url.pathname === "/api/live-chain") {
      try {
        const snapshot = await fetchLiveHashKeySnapshot();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, snapshot }));
      } catch (err) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
      }
      return;
    }

    if (url.pathname === "/api/hsp-health") {
      const client = new HspMcpClient();
      const health = await client.checkHealth();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(health));
      return;
    }

    const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const safePath = resolve(__dirname, relPath);
    if (!safePath.startsWith(__dirname)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const body = await readFile(safePath);
    const mime = MIME[extname(safePath)] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
    res.end(body);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500;
    res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(code === 404 ? "Not found" : `Server error: ${(err as Error).message}`);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Clearline Judge Console running at http://127.0.0.1:${PORT}`);
});
