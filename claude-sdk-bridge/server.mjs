#!/usr/bin/env node
// zerostack <-> Claude Agent SDK bridge.
//
// A local HTTP server speaking the Anthropic Messages API (POST /v1/messages,
// streaming SSE or a whole JSON reply) that runs every model call through the
// Claude Agent SDK, so Claude models run on the Claude Code login (a Claude
// subscription) instead of an API key. See docs/PROVIDERS.md "claude-sdk".
//
// Environment:
//   ZS_CLAUDE_SDK_PORT       port to listen on (default 0: any free port)
//   ZS_CLAUDE_SDK_TOKEN      if set, requests must send it as x-api-key
//   ZS_CLAUDE_SDK_CWD        cwd for Claude Code (default: this process's cwd)
//   ZS_CLAUDE_SDK_USAGE_LOG  append one JSON line per model call to this file
//   ZS_CLAUDE_SDK_EXIT_ON_STDIN_EOF=1  exit when stdin closes (parent died)
//
// Prints "zerostack-claude-sdk-bridge listening http://127.0.0.1:<port>" on
// stdout once it accepts requests; logs go to stderr.

import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import {
  MessageAccumulator,
  classify,
  configSignature,
  seedPrompt,
  sessionKey,
  usageRecord,
} from "./convert.mjs";
import { Session } from "./session.mjs";

const TOKEN = process.env.ZS_CLAUDE_SDK_TOKEN || "";
const CWD = process.env.ZS_CLAUDE_SDK_CWD || process.cwd();
const USAGE_LOG = process.env.ZS_CLAUDE_SDK_USAGE_LOG || "";
const IDLE_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 32;

const log = (msg) => process.stderr.write(`${new Date().toISOString()} ${msg}\n`);

/** key -> Session */
const sessions = new Map();

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

function apiError(res, status, type, message) {
  sendJson(res, status, { type: "error", error: { type, message } });
}

/** HTTP status and Anthropic error type for a Claude Code failure message. */
function classifyError(message) {
  const api = /API Error: (\d{3})/.exec(message);
  if (api) {
    const status = Number(api[1]);
    const type = { 400: "invalid_request_error", 401: "authentication_error", 403: "permission_error", 404: "not_found_error", 413: "request_too_large", 429: "rate_limit_error", 529: "overloaded_error" }[status] ?? "api_error";
    return [status, type];
  }
  if (/rate.?limit|429|usage limit/i.test(message)) return [429, "rate_limit_error"];
  if (/overloaded|529/i.test(message)) return [529, "overloaded_error"];
  if (/auth|login|401|403|credential/i.test(message)) return [401, "authentication_error"];
  if (/prompt is too long|context/i.test(message)) return [400, "invalid_request_error"];
  return [500, "api_error"];
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function evictIdle() {
  const now = Date.now();
  for (const [key, s] of sessions) {
    if (!s.busy && (s.dead || now - s.lastUsed > IDLE_MS)) {
      s.close("idle");
      sessions.delete(key);
    }
  }
  while (sessions.size > MAX_SESSIONS) {
    const [key, s] = [...sessions].filter(([, s]) => !s.busy).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0] ?? [];
    if (!key) break;
    s.close("too many sessions");
    sessions.delete(key);
  }
}

/** The live session this request continues, fed with its new user content, or a fresh one. */
function sessionFor(body) {
  const key = sessionKey(body.system, body.messages);
  const signature = configSignature(body);
  let s = sessions.get(key);
  let why = "new conversation";
  if (s) {
    if (s.dead) why = "previous query ended";
    else if (s.busy) why = "concurrent request on the same conversation";
    else if (s.signature !== signature) why = "model, system prompt, tools or thinking changed";
    else {
      const c = classify(s.seen, body.messages);
      if (c.kind === "extend" && s.feed(c.tail)) {
        log(`session ${key}: continue (${body.messages.length} msgs)`);
        return s;
      }
      why = "history no longer extends the live query";
    }
    s.close(why);
  }
  log(`session ${key}: fresh query (${why}; ${body.messages.length} msgs)`);
  s = new Session({ key, body, signature, prompt: seedPrompt(body.messages), cwd: CWD, log });
  sessions.set(key, s);
  evictIdle();
  return s;
}

/** Relay one model call of `s` into this response. */
async function relay(s, body, req, res) {
  const stream = body.stream === true;
  const acc = new MessageAccumulator();
  let started = false;
  let startUsage;
  let gone = false;
  const disconnected = new Promise((resolve) =>
    res.on("close", () => {
      if (!res.writableFinished) {
        gone = true;
        resolve(null);
      }
    }),
  );

  for (;;) {
    const item = await Promise.race([s.next(), disconnected]);
    if (gone || item == null) {
      s.close("client disconnected mid-reply");
      return;
    }
    if (item.error) {
      log(`session ${s.key}: error: ${item.error}`);
      s.close("error");
      const [status, type] = classifyError(item.error);
      if (!started) return apiError(res, status, type, item.error);
      res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message: item.error } })}\n\n`);
      return res.end();
    }
    const ev = item.event;
    acc.push(ev);
    if (ev.type === "message_start") startUsage = ev.message?.usage;
    if (stream) {
      if (!started) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
      }
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    started = true;
    if (ev.type === "message_stop") break;
  }

  const message = acc.message;
  s.sawReply(message);
  s.calls += 1;
  const usage = usageRecord(startUsage, message.usage);
  const toolUses = s.pendingIds.length;
  log(
    `session ${s.key}: call ${s.calls} done stop=${message.stop_reason} tool_uses=${toolUses} ` +
      `in=${usage.input_tokens} out=${usage.output_tokens} cache_read=${usage.cache_read_input_tokens} ` +
      `cache_write=${usage.cache_creation_input_tokens}`,
  );
  if (USAGE_LOG) {
    const rec = {
      ts: new Date().toISOString(),
      session: s.key,
      call: s.calls,
      model: message.model ?? body.model,
      stop_reason: message.stop_reason,
      tool_uses: toolUses,
      ...usage,
    };
    try {
      appendFileSync(USAGE_LOG, JSON.stringify(rec) + "\n");
    } catch (e) {
      log(`usage log write failed: ${e.message}`);
    }
  }
  if (stream) res.end();
  else sendJson(res, 200, message);
}

async function handleMessages(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return apiError(res, 400, "invalid_request_error", "body is not JSON");
  }
  if (!body?.model || !Array.isArray(body.messages) || body.messages.length === 0) {
    return apiError(res, 400, "invalid_request_error", "model and messages are required");
  }
  const s = sessionFor(body);
  s.busy = true;
  s.lastUsed = Date.now();
  s.sawRequest(body.messages);
  try {
    await relay(s, body, req, res);
  } finally {
    s.busy = false;
    s.lastUsed = Date.now();
  }
}

const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"];

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") return sendJson(res, 200, { ok: true });
    if (TOKEN && req.headers["x-api-key"] !== TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
      return apiError(res, 401, "authentication_error", "bad bridge token");
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      return sendJson(res, 200, {
        data: MODELS.map((id) => ({ type: "model", id, display_name: id })),
        has_more: false,
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/messages") return await handleMessages(req, res);
    apiError(res, 404, "not_found_error", `${req.method} ${url.pathname} is not served by the bridge`);
  } catch (e) {
    log(`request failed: ${e?.stack ?? e}`);
    if (!res.headersSent) apiError(res, 500, "api_error", String(e?.message ?? e));
    else res.end();
  }
});

// Model calls can take minutes; never time a request out on the server side.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 120_000;

function shutdown(code) {
  for (const s of sessions.values()) s.close("shutdown");
  server.close();
  process.exit(code);
}
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
if (process.env.ZS_CLAUDE_SDK_EXIT_ON_STDIN_EOF === "1") {
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdin.resume();
}
setInterval(evictIdle, 60_000).unref();

server.listen(Number(process.env.ZS_CLAUDE_SDK_PORT || 0), "127.0.0.1", () => {
  const { port } = server.address();
  log(`listening on 127.0.0.1:${port} cwd=${CWD}${USAGE_LOG ? ` usage_log=${USAGE_LOG}` : ""}`);
  process.stdout.write(`zerostack-claude-sdk-bridge listening http://127.0.0.1:${port}\n`);
});
