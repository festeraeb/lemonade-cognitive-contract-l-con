import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile, defaultState, PRESETS } from "./lib/compile.js";
import { LIMITS, rejectIfOver } from "./lib/limits.js";
import { distill, lemonadeHealth, upstreamHeaders } from "./lib/distill.js";
import { selectProfile, validateProfiles } from "./lib/model_side.js";
import { emptyBoard, pickSteer, record } from "./lib/scoreboard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const DATA_DIR = process.env.LCON_DATA_DIR || path.join(__dirname, "data");
const STATE_PATH = path.join(DATA_DIR, "state.json");
const PORT = Number(process.env.LCON_PORT || 7740);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function loadState() {
  try {
    return { ...defaultState(), ...JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) };
  } catch {
    return defaultState();
  }
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function send(res, status, body, headers = {}) {
  const json = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
    ...headers,
  });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > 2_000_000) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(req, res) {
  let rel = decodeURIComponent(new URL(req.url, "http://l-con").pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) {
    send(res, 403, { error: "no" });
    return true;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  const ext = path.extname(file);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
  return true;
}

function mergeState(body) {
  const cur = loadState();
  const next = { ...cur, ...body };
  if (body?.knobs) next.knobs = { ...cur.knobs, ...body.knobs };
  if (body?.lemonade) next.lemonade = { ...cur.lemonade, ...body.lemonade };
  if ("dump" in (body || {})) rejectIfOver("Dump", next.dump, LIMITS.dumpChars);
  if ("intent" in (body || {})) rejectIfOver("Today", next.intent, LIMITS.intentChars);
  if ("name" in (body || {})) rejectIfOver("Name", next.name, LIMITS.nameChars);
  if ("modelProfiles" in (body || {})) {
    const bad = validateProfiles(body.modelProfiles);
    if (bad) throw Object.assign(new Error(bad), { status: 400, code: "bad_profiles" });
  }
  return next;
}

function compiledFrom(state, modelSteer = "") {
  return compile({
    name: state.name,
    intent: state.intent,
    knobs: state.knobs,
    keep: state.keep,
    drop: state.drop,
    modelSteer,
  });
}

// Model side of the contract: the counter-steer for the exact model this request goes to, chosen by the
// local scoreboard (see docs/TWO_SIDED_CONTRACT.md). No profiles configured means no steer.
function steerFor(state, model) {
  const profile = selectProfile(model, state.modelProfiles || []);
  const steers = profile?.steers || [];
  const id = pickSteer(state.scoreboard || emptyBoard(), model, steers.map((s) => s.id));
  const steer = steers.find((s) => s.id === id);
  return steer ? { id: steer.id, text: steer.text } : null;
}

async function proxyChat(req, res, state) {
  const body = await readBody(req);
  const model = body.model || state.lemonade.model;
  const steer = steerFor(state, model);
  const compiled = compiledFrom(state, steer?.text || "");
  const injected = Array.isArray(body.messages) ? body.messages.slice() : [];
  const totalChars = compiled.chars + injected.reduce((s, m) => s + String(m?.content || "").length, 0);
  const maxPayload = Number(process.env.LCON_MAX_PROXY_CHARS) || LIMITS.messagesChars || 16000;
  if (totalChars > maxPayload) {
    send(res, 400, { error: "Payload too large", code: "too_much", field: "Messages", limit: maxPayload });
    return;
  }
  // Prepend the contract, but never drop the client's conversation. If the
  // client already sent a leading system message, merge the contract into it
  // instead of stacking a second system turn (a second one gets ignored by the
  // template and silences the contract). Either way the rest of `injected`
  // keeps every original message in order.
  if (injected.length > 0 && injected[0]?.role === "system") {
    const prior = String(injected[0].content || "");
    injected[0] = { ...injected[0], content: `${compiled.prompt}\n\n${prior}` };
  } else {
    injected.unshift({ role: "system", content: compiled.prompt });
  }
  const base = String(state.lemonade.base || "").replace(/\/$/, "");
  const payload = {
    ...body,
    model,
    messages: injected,
  };
  const upstream = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: upstreamHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  res.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") || "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-cache",
    "X-L-Con-Chars": String(compiled.chars),
    ...(steer ? { "X-L-Con-Steer": steer.id } : {}),
  });
  // Pass the body through as it arrives, so "stream": true reaches the client chunk by chunk.
  if (!upstream.body) { res.end(); return; }
  try {
    for await (const chunk of upstream.body) { if (!res.write(chunk)) await new Promise((r) => res.once("drain", r)); }
  } catch { /* upstream dropped mid-body: end what the client has */ }
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      send(res, 204, "");
      return;
    }
    const url = new URL(req.url, "http://l-con");

    if (req.method === "GET" && url.pathname === "/api/presets") {
      send(res, 200, { presets: PRESETS, limits: LIMITS });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      const state = loadState();
      state.compiled = compiledFrom(state);
      send(res, 200, { ...state, limits: LIMITS, presets: PRESETS });
      return;
    }
    if (req.method === "PUT" && url.pathname === "/api/state") {
      const next = mergeState(await readBody(req));
      next.compiled = compiledFrom(next);
      saveState(next);
      send(res, 200, { ...next, limits: LIMITS });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/compile") {
      const next = mergeState(await readBody(req));
      next.compiled = compiledFrom(next);
      saveState(next);
      send(res, 200, next);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/distill") {
      const next = mergeState(await readBody(req));
      rejectIfOver("Dump", next.dump, LIMITS.dumpChars);
      const cleaned = await distill({
        dump: next.dump,
        intent: next.intent,
        lemonade: next.lemonade,
      });
      next.intent = cleaned.today || next.intent;
      next.keep = cleaned.keep;
      next.drop = cleaned.drop;
      next.distill = { source: cleaned.source, model: cleaned.model, error: cleaned.error };
      next.compiled = compiledFrom(next);
      saveState(next);
      send(res, 200, next);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/scoreboard") {
      send(res, 200, loadState().scoreboard || emptyBoard());
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/scoreboard") {
      const b = await readBody(req);
      const state = loadState();
      try {
        state.scoreboard = record(state.scoreboard || emptyBoard(), String(b.model || ""), String(b.steerId || ""), b.outcome);
      } catch (e) {
        send(res, 400, { error: e.message, code: "bad_outcome" });
        return;
      }
      saveState(state);
      send(res, 200, state.scoreboard);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      const state = loadState();
      const lemon = await lemonadeHealth(state.lemonade.base);
      send(res, 200, { lcon: true, port: PORT, lemonade: lemon });
      return;
    }
    if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/api/v1/chat/completions")) {
      await proxyChat(req, res, loadState());
      return;
    }
    if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/api/v1/models")) {
      const state = loadState();
      const base = String(state.lemonade.base || "").replace(/\/$/, "");
      const upstream = await fetch(`${base}/models`, {
        headers: upstreamHeaders(),
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers.get("content-type") || "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(text);
      return;
    }

    if (req.method === "GET" && serveStatic(req, res)) return;
    send(res, 404, { error: "not found" });
  } catch (err) {
    // Surface undici's real cause — err.message alone is just "fetch failed".
    if (err?.cause) console.error("[l-con] upstream error:", err.cause);
    send(res, err.status || 500, {
      error: err.message,
      code: err.code || "error",
      cause: err?.cause?.code || err?.cause?.message,
    });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const bound = server.address().port;
  console.log(`L-con panel  http://127.0.0.1:${bound}`);
  console.log(`OpenAI hook  http://127.0.0.1:${bound}/v1  (prepends the compiled contract)`);
});
