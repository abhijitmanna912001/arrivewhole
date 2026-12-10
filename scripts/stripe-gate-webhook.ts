// Local webhook receiver for the isolated Stripe gate. Not part of the app.
//
//   node --env-file=.env scripts/stripe-gate-webhook.ts
//   stripe listen --forward-to localhost:4243/webhook --events <list in the runbook>
//
// - Listens on 127.0.0.1 only and refuses non-loopback peers.
// - Verifies every delivery's Stripe-Signature against the RAW body with the
//   whsec_ secret from `stripe listen` (STRIPE_WEBHOOK_SECRET). That secret
//   belongs to the CLI session; a deployed endpoint has a different one.
// - Records only events for gate runs (matched by customer or test clock).
//   Other teams' events in the shared account are answered 200 and dropped
//   without logging their type, id or payload.
// - Each event id is applied once; repeats are recorded as duplicates.
// - Never logs keys, secrets, card data or payloads.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { verifyWebhookEvent } from "../lib/stripe.ts";
import { checkWebhookSecret } from "../lib/stripe-safety.ts";
import { createGateStore, type GateState } from "./gate/state.ts";
import {
  applyVerifiedEvent,
  emptyWebhookRecord,
  isWebhookRecord,
  matchRun,
  type DeliveryVia,
  type RunRefs,
} from "./gate/webhook-store.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.GATE_RECEIVER_PORT ?? "4243");
const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const secretCheck = checkWebhookSecret(process.env.STRIPE_WEBHOOK_SECRET);
if (!secretCheck.ok) {
  console.error(secretCheck.reason);
  process.exit(1);
}
const SECRET = (process.env.STRIPE_WEBHOOK_SECRET as string).trim();
const store = createGateStore(resolve(import.meta.dirname, "..", ".stripe-gate"));

let ignoredCount = 0;

// Deliveries are processed one at a time, so two arriving together never race.
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn);
  queue = run.catch(() => undefined);
  return run;
}

function send(res: ServerResponse, status: number, body: string, type = "text/plain"): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolveBody(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function currentRuns(): RunRefs[] {
  const runs: RunRefs[] = [];
  for (const runId of store.listRunIds()) {
    let state: GateState | null = null;
    try {
      state = store.read(runId);
    } catch {
      continue; // A corrupt state file is reported by the gate command, not here.
    }
    if (state) runs.push({ runId, customerId: state.ids.customerId, testClockId: state.ids.testClockId });
  }
  return runs;
}

type Captures = Record<string, { signatureHeader: string; rawBody: string; receivedAt: string }>;

async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  if (raw === null) return send(res, 413, "Payload too large.");
  const signature = req.headers["stripe-signature"];
  if (typeof signature !== "string" || signature.length === 0) {
    console.warn("Rejected a delivery: no Stripe-Signature header.");
    return send(res, 400, "Missing signature.");
  }

  let event;
  try {
    event = verifyWebhookEvent(raw, signature, SECRET);
  } catch {
    console.warn("Rejected a delivery: signature verification failed.");
    return send(res, 400, "Invalid signature.");
  }

  const via: DeliveryVia = req.headers["x-arrivewhole-local-replay"] === "1" ? "local-replay" : "stripe";
  const runId = matchRun(event, currentRuns());
  if (!runId) {
    ignoredCount += 1;
    if (ignoredCount === 1 || ignoredCount % 25 === 0) {
      console.log(`Ignored ${ignoredCount} verified event(s) that do not belong to a gate run.`);
    }
    return send(res, 200, "ok");
  }

  const receivedAt = new Date();
  const outcome = await serially(() =>
    store.withLock(`${runId}.webhooks`, "webhook receiver", async () => {
      const existing = store.readJsonFile(`${runId}.webhooks.json`);
      if (existing !== null && !isWebhookRecord(existing, runId)) {
        throw new Error(`Webhook record for ${runId} has an unexpected shape.`);
      }
      const record = existing ?? emptyWebhookRecord(runId);
      const applied = applyVerifiedEvent(record, event, via, receivedAt);
      await store.writeJsonFile(`${runId}.webhooks.json`, applied.record);
      if (applied.outcome === "applied" && via === "stripe") {
        // Keep the exact verified delivery (gate objects only) for a prompt local replay.
        const captures = (store.readJsonFile(`${runId}.captures.json`) as Captures | null) ?? {};
        captures[event.id] = { signatureHeader: signature, rawBody: raw.toString("utf8"), receivedAt: receivedAt.toISOString() };
        await store.writeJsonFile(`${runId}.captures.json`, captures);
      }
      return applied.outcome;
    }),
  );
  console.log(`Verified ${event.type} ${event.id} for run ${runId}: ${outcome} (via ${via}).`);
  send(res, 200, "ok");
}

const server = createServer((req, res) => {
  const peer = req.socket.remoteAddress ?? "";
  if (!LOOPBACK.has(peer)) return send(res, 403, "Forbidden.");
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

  if (req.method === "POST" && url.pathname === "/webhook") {
    handleWebhook(req, res).catch(() => {
      console.error("Processing a verified delivery failed; answered 500 so Stripe retries it.");
      if (!res.headersSent) send(res, 500, "Processing failed.");
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/checkout-done") {
    return send(
      res,
      200,
      "Card details were submitted to Stripe. This page proves nothing.\nRun the confirm-card command: it reads the result from Stripe.",
    );
  }
  if (req.method === "GET" && url.pathname === "/checkout-cancelled") {
    return send(res, 200, "Checkout was cancelled. Run the checkout command again for a new session.");
  }
  send(res, 404, "Not found.");
});

server.listen(PORT, HOST, () => {
  console.log(`Gate webhook receiver listening on http://${HOST}:${PORT}/webhook (loopback only).`);
});
