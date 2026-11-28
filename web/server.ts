import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCyclicAuditEpoch } from "../engine/src/desk.ts";
import { fetchLiveHashKeySnapshot } from "../engine/src/hskReader.ts";
import { HspMcpClient } from "../engine/src/hspClient.ts";
import { runLiveFiveWalletAudit, type LiveDeskRunReport } from "../engine/src/liveDesk.ts";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const EVIDENCE_DIR = resolve(__dirname, "../evidence");
const PORT = Number(process.env.PORT ?? 4177);
const HOST = process.env.HOST ?? "127.0.0.1";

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

// 45-second cache so judges get fast live HashKey Chain 177 audit output without hammering public RPCs
let cachedDesk: { fetchedAtMs: number; report: LiveDeskRunReport } | null = null;

async function getLiveDesk(forceRefresh = false): Promise<LiveDeskRunReport> {
  const now = Date.now();
  if (!forceRefresh && cachedDesk && now - cachedDesk.fetchedAtMs < 45_000) {
    return cachedDesk.report;
  }
  const report = await runLiveFiveWalletAudit({ epochId: 1, persist: false });
  cachedDesk = { fetchedAtMs: now, report };
  return report;
}

async function readOptionalJson(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

  try {
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "clearline-judge-console", nowIso: new Date().toISOString() }));
      return;
    }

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

    if (url.pathname === "/api/live-desk") {
      try {
        const force = url.searchParams.get("refresh") === "1";
        const report = await getLiveDesk(force);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, report }));
      } catch (err) {
        const fallback = await readOptionalJson(resolve(EVIDENCE_DIR, "live-desk-run.json"));
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: Boolean(fallback), cachedFallback: true, report: fallback, error: (err as Error).message }));
      }
      return;
    }

    if (url.pathname === "/api/evidence") {
      const liveSettlement = await readOptionalJson(resolve(EVIDENCE_DIR, "live-settlement-receipt.json"));
      const liveDeskSaved = await readOptionalJson(resolve(EVIDENCE_DIR, "live-desk-run.json"));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          liveSettlement,
          liveDeskSaved,
          status: liveSettlement ? "LIVE_RECEIPTS_RECORDED" : "PENDING_HSP_QA_IP_ALLOWLIST",
        }),
      );
      return;
    }

    if (url.pathname === "/api/hsp-health") {
      try {
        const client = new HspMcpClient();
        const health = await client.checkHealth();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: health.ok, status: health.status }));
      } catch (err) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, status: 0, error: (err as Error).message }));
      }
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

server.listen(PORT, HOST, () => {
  console.log(`Clearline Judge Console running at http://${HOST}:${PORT}`);
});
