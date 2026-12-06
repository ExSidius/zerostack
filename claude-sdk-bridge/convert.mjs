// Pure helpers: Anthropic Messages request shapes <-> what the Agent SDK takes.
// No I/O here, so test/convert.test.mjs covers it without Claude Code.

import { createHash } from "node:crypto";

/** The in-process MCP server name. Claude Code calls its tools `mcp__zs__<name>`. */
export const SERVER_NAME = "zs";
const PREFIX = `mcp__${SERVER_NAME}__`;

export const sdkToolName = (name) => PREFIX + name;
export const hostToolName = (name) =>
  typeof name === "string" && name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name;

/** The request's `system` as one string (it may be a string or text blocks). */
export function systemText(system) {
  if (system == null) return "";
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .filter((b) => b && b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
  }
  return "";
}

/** A message's content as an array of blocks. */
export function blocks(message) {
  const c = message?.content;
  if (typeof c === "string") return c ? [{ type: "text", text: c }] : [];
  return Array.isArray(c) ? c : [];
}

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function toolResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : ""))
    .join("\n");
}

/** First user message's text, for the session key. */
export function firstUserText(messages) {
  const first = (messages ?? []).find((m) => m.role === "user");
  if (!first) return "";
  return blocks(first)
    .map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? toolResultText(b.content) : ""))
    .join("\n");
}

/** Conversation key: hash of system prompt + first user message. Concurrent
 * subagents differ in at least one of these, so they get separate sessions. */
export function sessionKey(system, messages) {
  return createHash("sha256")
    .update(systemText(system))
    .update("\u0000")
    .update(firstUserText(messages))
    .digest("hex")
    .slice(0, 16);
}

/** A message reduced to what identifies it across round trips. Assistant
 * messages come back from the host re-encoded (thinking may be dropped, text
 * re-joined), so only their role and tool_use ids are compared; user messages
 * compare their text and tool_result ids. */
export function canon(message) {
  const bs = blocks(message);
  if (message.role === "assistant") {
    const ids = bs.filter((b) => b.type === "tool_use").map((b) => b.id);
    return `a:${ids.join(",")}`;
  }
  const parts = bs.map((b) => {
    if (b.type === "text") return `t:${norm(b.text)}`;
    if (b.type === "tool_result") return `r:${b.tool_use_id}`;
    if (b.type === "image") return "i";
    return b.type;
  });
  return `u:${parts.join("|")}`;
}

/** Collapse consecutive same-role messages (an assistant reply the host split,
 * or tool results it sent one per message) so canon() sequences line up. */
export function mergeRuns(messages) {
  const out = [];
  for (const m of messages ?? []) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content = [...blocks(last), ...blocks(m)];
    } else {
      out.push({ role: m.role, content: blocks(m) });
    }
  }
  return out;
}

/**
 * How the request's messages relate to what the session has already seen.
 * `seen` is canon() of every message the live query holds, ending with the
 * assistant message it produced last. Returns:
 *   { kind: "extend", tail }  messages = seen + tail, tail all user content
 *   { kind: "diverged" }      anything else: compaction, edits, a retry
 */
export function classify(seen, messages) {
  const merged = mergeRuns(messages);
  if (merged.length <= seen.length) return { kind: "diverged" };
  for (let i = 0; i < seen.length; i++) {
    if (canon(merged[i]) !== seen[i]) return { kind: "diverged" };
  }
  const tail = merged.slice(seen.length);
  if (tail.some((m) => m.role !== "user")) return { kind: "diverged" };
  return { kind: "extend", tail };
}

/** Split user content into tool results and everything else. */
export function splitTail(tail) {
  const results = [];
  const other = [];
  for (const m of tail) {
    for (const b of blocks(m)) {
      if (b.type === "tool_result") results.push(b);
      else other.push(b);
    }
  }
  return { results, other };
}

/** An Anthropic tool_result (plus any trailing user blocks) as an MCP CallToolResult. */
export function toMcpResult(result, extraText = []) {
  const content = [];
  const c = result.content;
  if (typeof c === "string") {
    content.push({ type: "text", text: c });
  } else if (Array.isArray(c)) {
    for (const b of c) {
      if (b?.type === "text") content.push({ type: "text", text: b.text });
      else if (b?.type === "image" && b.source?.type === "base64") {
        content.push({ type: "image", data: b.source.data, mimeType: b.source.media_type });
      }
    }
  }
  for (const t of extraText) content.push({ type: "text", text: t });
  if (content.length === 0) content.push({ type: "text", text: "" });
  return { content, isError: result.is_error === true };
}

/** User content blocks the SDK input stream accepts (text, image, document),
 * without the host's cache_control: Claude Code places its own breakpoints and
 * the API rejects a 5m one ahead of its 1h ones. */
export function userBlocks(bs) {
  return bs
    .filter((b) => ["text", "image", "document"].includes(b.type))
    .map(({ cache_control, citations, ...rest }) => rest);
}

function renderBlock(b) {
  switch (b.type) {
    case "text":
      return b.text;
    case "tool_use":
      return `[tool call ${hostToolName(b.name)} id=${b.id}] ${JSON.stringify(b.input ?? {})}`;
    case "tool_result":
      return `[tool result id=${b.tool_use_id}${b.is_error ? " error" : ""}]\n${toolResultText(b.content)}`;
    case "image":
      return "[image omitted]";
    default:
      return ""; // thinking, redacted_thinking: not replayable as text
  }
}

/**
 * Seed prompt for a fresh query when the host's history no longer extends the
 * live one. Claude Code can't take arbitrary prior turns (tool calls it didn't
 * make), so everything before the last user message is flattened into a text
 * transcript; the last user message follows as itself.
 */
export function seedPrompt(messages) {
  const merged = mergeRuns(messages);
  const last = merged[merged.length - 1];
  const history = last?.role === "user" ? merged.slice(0, -1) : merged;
  const lastBlocks = last?.role === "user" ? blocks(last) : [];
  const out = [];
  if (history.length > 0) {
    const lines = history.map(
      (m) => `## ${m.role}\n${blocks(m).map(renderBlock).filter(Boolean).join("\n")}`,
    );
    out.push({
      type: "text",
      text:
        "<conversation_so_far>\nThe conversation was restarted; this is the transcript so far. " +
        "Tool calls in it already ran. Continue from it.\n\n" +
        lines.join("\n\n") +
        "\n</conversation_so_far>",
    });
  }
  // Tool results with no live call to return to become text.
  const results = lastBlocks.filter((b) => b.type === "tool_result");
  if (results.length > 0) {
    out.push({ type: "text", text: results.map(renderBlock).join("\n\n") });
  }
  out.push(...userBlocks(lastBlocks));
  if (out.length === 0) out.push({ type: "text", text: "Continue." });
  return out;
}

/** SDK thinking/effort options from the request's `thinking` and `output_config`. */
export function thinkingOptions(body) {
  const opts = {};
  const t = body.thinking;
  if (t?.type === "enabled") {
    opts.thinking = { type: "enabled", budgetTokens: t.budget_tokens, display: "summarized" };
  } else if (t?.type === "adaptive") {
    opts.thinking = { type: "adaptive", display: "summarized" };
  } else if (t?.type === "disabled" || t == null) {
    opts.thinking = { type: "disabled" };
  }
  const effort = body.output_config?.effort ?? body.effort;
  if (["low", "medium", "high", "xhigh", "max"].includes(effort)) opts.effort = effort;
  return opts;
}

/** What forces a fresh query when it changes between requests. */
export function configSignature(body) {
  const tools = (body.tools ?? []).map((t) => [t.name, t.description, t.input_schema]);
  return createHash("sha256")
    .update(JSON.stringify([body.model, systemText(body.system), tools, thinkingOptions(body)]))
    .digest("hex")
    .slice(0, 16);
}

/** Rewrite a stream event's tool names from Claude Code's MCP names to the host's. */
export function fixEvent(event) {
  if (event?.type === "content_block_start" && event.content_block?.type === "tool_use") {
    return {
      ...event,
      content_block: { ...event.content_block, name: hostToolName(event.content_block.name) },
    };
  }
  if (event?.type === "message_start" && Array.isArray(event.message?.content)) {
    return {
      ...event,
      message: { ...event.message, content: event.message.content.map(fixBlock) },
    };
  }
  return event;
}

const fixBlock = (b) => (b?.type === "tool_use" ? { ...b, name: hostToolName(b.name) } : b);

/** Accumulates one model call's stream events into a Messages API response. */
export class MessageAccumulator {
  constructor() {
    this.message = null;
    this.partialJson = new Map();
  }

  push(event) {
    switch (event.type) {
      case "message_start":
        this.message = { ...event.message, content: [] };
        break;
      case "content_block_start":
        this.message.content[event.index] = { ...event.content_block };
        break;
      case "content_block_delta": {
        const b = this.message.content[event.index];
        const d = event.delta;
        if (d.type === "text_delta") b.text = (b.text ?? "") + d.text;
        else if (d.type === "thinking_delta") b.thinking = (b.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") b.signature = d.signature;
        else if (d.type === "input_json_delta") {
          this.partialJson.set(event.index, (this.partialJson.get(event.index) ?? "") + d.partial_json);
        }
        break;
      }
      case "content_block_stop": {
        const json = this.partialJson.get(event.index);
        if (json !== undefined) {
          const b = this.message.content[event.index];
          try {
            b.input = json ? JSON.parse(json) : {};
          } catch {
            b.input = {};
          }
        }
        break;
      }
      case "message_delta":
        Object.assign(this.message, event.delta);
        this.message.usage = { ...this.message.usage, ...event.usage };
        break;
    }
  }
}

/** The usage a finished call reports, flattened for the usage log. */
export function usageRecord(startUsage, deltaUsage) {
  const u = { ...(startUsage ?? {}), ...(deltaUsage ?? {}) };
  return {
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
  };
}
