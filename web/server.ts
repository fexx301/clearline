import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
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

const STATIC_FILES = new Set([
  "index.html",
  "styles.css",
  "app.js",
  "assets/clearline-logo.svg",
  "assets/clearline-logo-dark.svg",
  "assets/clearline-mark.svg",
]);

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

/**
 * Caches an upstream call and shares one in-flight request among concurrent visitors, so public routes can't
 * multiply RPC/Blockscout/HSP traffic. A forced refresh is honored at most once per `minRefreshMs`.
 */
function coalesced<T>(ttlMs: number, minRefreshMs: number, load: () => Promise<T>) {
  let cached: { atMs: number; value: T } | null = null;
  let inFlight: Promise<T> | null = null;
  return (forceRefresh = false): Promise<T> => {
    const age = cached ? Date.now() - cached.atMs : Infinity;
    const fresh = forceRefresh ? age < minRefreshMs : age < ttlMs;
    if (cached && fresh) return Promise.resolve(cached.value);
    if (inFlight) return inFlight;
    inFlight = load()
      .then((value) => {
        cached = { atMs: Date.now(), value };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}

const getLiveDesk = coalesced<LiveDeskRunReport>(45_000, 15_000, () => runLiveFiveWalletAudit({ epochId: 1, persist: false }));
const getLiveChain = coalesced(10_000, 10_000, () => fetchLiveHashKeySnapshot());
const getHspHealth = coalesced(30_000, 30_000, () => new HspMcpClient().checkHealth());

async function readOptionalJson(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readJsonDir(dirPath: string): Promise<Array<Record<string, unknown>>> {
  try {
    const entries = (await readdir(dirPath)).filter((name) => name.endsWith(".json")).sort();
    const out: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const parsed = await readOptionalJson(resolve(dirPath, entry));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    }
    return out;
  } catch {
    return [];
  }
}

const server = createServer(async (req, res) => {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad request");
    return;
  }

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
        const snapshot = await getLiveChain();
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
      const rawSettlements = await readJsonDir(resolve(EVIDENCE_DIR, "settlements"));
      // Deduplicate by (settlementChainId, epochId) so per-attempt files alongside canonical epoch receipts never duplicate cards.
      const byEpoch = new Map<string, Record<string, unknown>>();
      for (const row of rawSettlements) {
        const k = `${row.settlementChainId ?? "?"}:${row.epochId ?? "?"}`;
        const prev = byEpoch.get(k);
        if (!prev || String(row.recordedAtIso ?? "") >= String(prev.recordedAtIso ?? "")) {
          byEpoch.set(k, row);
        }
      }
      const liveSettlements = [...byEpoch.values()].sort((a, b) => {
        const chainDiff = Number(a.settlementChainId ?? 0) - Number(b.settlementChainId ?? 0);
        return chainDiff !== 0 ? chainDiff : Number(a.epochId ?? 0) - Number(b.epochId ?? 0);
      });
      const deployments = (await readJsonDir(resolve(EVIDENCE_DIR, "deployments"))).sort(
        (a, b) => Number(a.chainId ?? 0) - Number(b.chainId ?? 0),
      );
      const mainnetReceipts = (await readJsonDir(resolve(EVIDENCE_DIR, "mainnet177"))).sort(
        (a, b) => Number(a.epochId ?? 0) - Number(b.epochId ?? 0),
      );
      const liveDeskSaved = await readOptionalJson(resolve(EVIDENCE_DIR, "live-desk-run.json"));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          liveSettlement,
          liveSettlements,
          deployments,
          mainnetReceipts,
          liveDeskSaved,
          status: liveSettlement || liveSettlements.length > 0 ? "LIVE_RECEIPTS_RECORDED" : "PENDING_HSP_QA_SETTLEMENT",
        }),
      );
      return;
    }

    if (url.pathname === "/api/hsp-health") {
      try {
        const health = await getHspHealth();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: health.ok, status: health.status }));
      } catch (err) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, status: 0, error: (err as Error).message }));
      }
      return;
    }

    const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    if (!STATIC_FILES.has(relPath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const safePath = resolve(__dirname, relPath);
    if (safePath !== __dirname && !safePath.startsWith(__dirname + sep)) {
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
    if (code === 500) console.error(err);
    res.end(code === 404 ? "Not found" : "Server error");
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Clearline Judge Console running at http://${HOST}:${PORT}`);
});
