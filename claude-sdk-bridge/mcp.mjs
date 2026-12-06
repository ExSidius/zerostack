// In-process MCP server that hands zerostack's tools to Claude Code.
//
// Tools are served with their raw JSON schemas through the low-level protocol
// handlers (McpServer.registerTool is Zod-only and would rewrite them). The call
// handler never runs anything: it waits for the host's tool_result for the same
// tool_use id, which arrives with the host's next HTTP request.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SERVER_NAME } from "./convert.mjs";

// Claude Code stamps each tools/call with the tool_use id it came from; that id
// is the only reliable way to pair a call with the host's result.
const TOOL_USE_ID_META = "claudecode/toolUseId";

const ROOT_COMBINATORS = ["anyOf", "oneOf", "allOf"];

// Claude Code drops a tool whose schema has a top-level combinator; flatten it
// to a plain object (root properties first, then each branch's).
function flatten(schema) {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  if (!ROOT_COMBINATORS.some((k) => k in schema)) {
    return schema.type === "object" ? schema : { ...schema, type: "object" };
  }
  const { anyOf, oneOf, allOf, ...rest } = schema;
  const properties = { ...(schema.properties ?? {}) };
  for (const branch of [...(anyOf ?? []), ...(oneOf ?? []), ...(allOf ?? [])]) {
    for (const [k, v] of Object.entries(branch?.properties ?? {})) if (!(k in properties)) properties[k] = v;
  }
  return { ...rest, type: "object", properties };
}

/**
 * @param tools    the request's Anthropic tool definitions
 * @param onCall   (toolUseId) => Promise<CallToolResult>
 */
export function createToolServer(tools, onCall) {
  const server = new McpServer({ name: SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
  const names = new Set(tools.map((t) => t.name));

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: flatten(t.input_schema),
    })),
  }));

  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!names.has(name)) throw new Error(`Unknown tool: ${name}`);
    const id = request.params._meta?.[TOOL_USE_ID_META];
    if (typeof id !== "string") {
      throw new Error(`${name}: tools/call has no _meta["${TOOL_USE_ID_META}"]; cannot pair it with a result`);
    }
    return onCall(id);
  });

  return { type: "sdk", name: SERVER_NAME, instance: server };
}
