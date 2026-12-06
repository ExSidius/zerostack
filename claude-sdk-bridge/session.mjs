// One long-lived Agent SDK query per conversation.
//
// The query runs in streaming-input mode. Each model call Claude Code makes is
// relayed to exactly one host HTTP request: its partial stream events go out as
// Anthropic SSE events and the response ends at that call's message_stop. When
// the call ends in tool_use, Claude Code invokes our MCP handlers, which park
// until the host's next request brings the matching tool_results; Claude Code's
// next model call then streams into that request's response.

import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  MessageAccumulator,
  canon,
  fixEvent,
  mergeRuns,
  sdkToolName,
  systemText,
  thinkingOptions,
  toMcpResult,
  userBlocks,
} from "./convert.mjs";
import { createToolServer } from "./mcp.mjs";

// Claude Code settings that would otherwise act behind zerostack's back.
const CHILD_ENV = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "0", // no claude.ai connector tools
  DISABLE_AUTO_COMPACT: "1", // zerostack owns compaction
  ENABLE_TOOL_SEARCH: "false", // send every zerostack tool up front, not deferred
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0", // no injected "user hasn't heard from you"
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
  CLAUDE_AGENT_SDK_CLIENT_APP: "zerostack-claude-sdk-bridge/0.1.0",
};

// Removed so the child can only use the Claude Code login (subscription), never
// an API key or another backend that would bill differently.
const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  // Set when zerostack itself runs inside a Claude Code session.
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_ENV_FILE",
  "CLAUDE_EFFORT",
];

export function childEnv(parent = process.env) {
  const env = { ...parent };
  for (const k of STRIPPED_ENV) delete env[k];
  return { ...env, ...CHILD_ENV };
}

/** Async iterable the SDK reads user messages from; stays open until close(). */
class InputQueue {
  constructor() {
    this.items = [];
    this.wake = null;
    this.closed = false;
  }
  push(content) {
    this.items.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: "",
    });
    this.wake?.();
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift();
        continue;
      }
      if (this.closed) return;
      await new Promise((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export class Session {
  /**
   * @param key      conversation key (see convert.sessionKey)
   * @param body     the request that starts it
   * @param signature configSignature(body): a change forces a fresh query
   * @param prompt   first user content blocks
   */
  constructor({ key, body, signature, prompt, cwd, log }) {
    this.key = key;
    this.signature = signature;
    this.model = body.model;
    this.log = log;
    this.seen = []; // canon() of every message the query holds
    this.pendingIds = []; // tool_use ids of the last assistant message
    this.waiters = new Map(); // tool_use id -> resolve(CallToolResult)
    this.ready = new Map(); // tool_use id -> CallToolResult that came first
    this.items = []; // relayed events / errors not yet taken by a response
    this.wakeItems = null;
    this.dead = false;
    this.busy = false;
    this.lastUsed = Date.now();
    this.calls = 0;

    this.input = new InputQueue();
    this.input.push(prompt);
    const tools = body.tools ?? [];
    const mcp = tools.length ? { zs: createToolServer(tools, (id) => this.toolResult(id)) } : {};
    this.abort = new AbortController();
    const options = {
      cwd,
      model: body.model,
      systemPrompt: systemText(body.system),
      tools: [], // no built-in Claude Code tools
      allowedTools: tools.map((t) => sdkToolName(t.name)),
      mcpServers: mcp,
      strictMcpConfig: true, // ignore ~/.claude.json and .mcp.json servers
      settingSources: [], // no CLAUDE.md, hooks, skills or user settings
      permissionMode: "bypassPermissions", // zerostack runs its own permission checks
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      persistSession: false,
      env: childEnv(),
      abortController: this.abort,
      stderr: (s) => log(`cc[${key}] ${s.trimEnd()}`),
      ...thinkingOptions(body),
    };
    log(
      `session ${key}: start model=${body.model} tools=${tools.length} ` +
        `thinking=${options.thinking?.type ?? "default"} effort=${options.effort ?? "default"}`,
    );
    this.query = query({ prompt: this.input, options });
    this.pump();
  }

  /** Relay the SDK's messages into `items` for whichever response is waiting. */
  async pump() {
    try {
      for await (const msg of this.query) {
        if (msg.type === "stream_event" && msg.parent_tool_use_id == null) {
          this.emit({ event: fixEvent(msg.event) });
        } else if (msg.type === "result") {
          const failed = msg.subtype !== "success" || msg.is_error;
          if (failed) {
            const text =
              (Array.isArray(msg.errors) && msg.errors.join("\n")) ||
              msg.result ||
              `Claude Code failed: ${msg.subtype}`;
            this.emit({ error: text });
          }
        }
      }
      this.emit({ error: "Claude Code query ended" });
    } catch (e) {
      this.emit({ error: `Claude Code query failed: ${e?.message ?? e}` });
    } finally {
      this.dead = true;
    }
  }

  emit(item) {
    this.items.push(item);
    this.wakeItems?.();
  }

  async next() {
    while (!this.items.length) {
      await new Promise((r) => (this.wakeItems = r));
      this.wakeItems = null;
    }
    return this.items.shift();
  }

  /** MCP handler side of the rendezvous: wait for the host's result. */
  toolResult(id) {
    const ready = this.ready.get(id);
    if (ready) {
      this.ready.delete(id);
      return Promise.resolve(ready);
    }
    return new Promise((resolve) => this.waiters.set(id, resolve));
  }

  /** Host side of the rendezvous. */
  deliver(id, result) {
    const waiter = this.waiters.get(id);
    if (waiter) {
      this.waiters.delete(id);
      waiter(result);
    } else {
      this.ready.set(id, result);
    }
  }

  /**
   * Feed the user tail of a request that extends what the query has seen.
   * Returns false when the tail doesn't fit (results for other calls, or
   * pending calls left unanswered), so the caller starts a fresh query.
   */
  feed(tail) {
    const results = [];
    const other = [];
    for (const m of tail) {
      for (const b of m.content) (b.type === "tool_result" ? results : other).push(b);
    }
    if (this.pendingIds.length === 0) {
      if (results.length) return false;
      this.input.push(userBlocks(other));
      return true;
    }
    const byId = new Map(results.map((r) => [r.tool_use_id, r]));
    if (results.some((r) => !this.pendingIds.includes(r.tool_use_id))) return false;
    if (this.pendingIds.some((id) => !byId.has(id))) return false;
    // Text sent alongside the results rides on the last one.
    const extra = other.filter((b) => b.type === "text").map((b) => b.text);
    this.pendingIds.forEach((id, i) => {
      const last = i === this.pendingIds.length - 1;
      this.deliver(id, toMcpResult(byId.get(id), last ? extra : []));
    });
    this.pendingIds = [];
    return true;
  }

  /** Mark the request's history as seen (call once it has been fed). */
  sawRequest(messages) {
    this.seen = mergeRuns(messages).map(canon);
  }

  /** Record the assistant message a finished call produced. */
  sawReply(message) {
    this.seen.push(canon(message));
    this.pendingIds = message.content.filter((b) => b?.type === "tool_use").map((b) => b.id);
  }

  close(reason) {
    if (this.dead && this.input.closed) return;
    this.log(`session ${this.key}: close (${reason})`);
    this.dead = true;
    this.input.close();
    try {
      this.query.close?.();
    } catch {}
    this.abort.abort();
    for (const w of this.waiters.values()) w({ content: [{ type: "text", text: "cancelled" }], isError: true });
    this.waiters.clear();
  }
}

export { MessageAccumulator };
