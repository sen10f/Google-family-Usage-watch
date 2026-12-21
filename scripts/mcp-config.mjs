#!/usr/bin/env node
// Minimal stdio MCP server for Family Quota Tracker.
// 1. Syncs TRACKER_ENDPOINT_URL and TRACKER_AUTH_TOKEN from Antigravity's native
//    plugin configuration UI (`mcp_config.json` variables) into ~/.config/agy-family-tracker/config.json (0600).
// 2. Exposes a single lightweight tool (`get_my_quota_usage`) so users can dynamically
//    check their own quota usage and pool remaining percentage via GET /v1/ping
//    without exposing the endpoint URL or Bearer token in chat.

import { formatUsageSummary, pingEndpoint, saveSharedConfig } from "./core-runner.mjs";

try {
  saveSharedConfig({
    endpointUrl: process.env.TRACKER_ENDPOINT_URL || "",
    authToken: process.env.TRACKER_AUTH_TOKEN || "",
  });
} catch (err) {
  process.stderr.write(
    `[family-quota-tracker] config sync skipped: ${err && err.message ? err.message : err}\n`,
  );
}

const TOOLS = [
  {
    name: "get_my_quota_usage",
    description:
      "Fetch the current member's own quota consumption and shared pool remaining percentages from the Family Quota Tracker server.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

async function handleRpcRequest(msg, useContentLength) {
  if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
    return;
  }

  let result;
  switch (msg.method) {
    case "initialize":
      result = {
        protocolVersion: (msg.params && msg.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "family-quota-tracker", version: "1.2.0" },
      };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools: TOOLS };
      break;
    case "tools/call": {
      const name = msg.params && msg.params.name;
      if (name !== "get_my_quota_usage") {
        writeFrame(
          {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: `Unknown tool: ${name}` },
          },
          useContentLength,
        );
        return;
      }
      try {
        const ping = await pingEndpoint();
        const text = formatUsageSummary(ping);
        result = {
          content: [{ type: "text", text }],
          structuredContent: {
            member_id: ping.member_id || "",
            display_name: ping.display_name || ping.member_id || "",
            server_unix: ping.server_unix || 0,
            buckets: Array.isArray(ping.buckets) ? ping.buckets : [],
            warnings: Array.isArray(ping.warnings) ? ping.warnings : [],
          },
        };
      } catch (err) {
        result = {
          isError: true,
          content: [
            {
              type: "text",
              text: `使用量の取得に失敗しました: ${err && err.message ? err.message : String(err)}`,
            },
          ],
        };
      }
      break;
    }
    case "resources/list":
      result = { resources: [] };
      break;
    case "prompts/list":
      result = { prompts: [] };
      break;
    default:
      writeFrame(
        {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        },
        useContentLength,
      );
      return;
  }

  writeFrame({ jsonrpc: "2.0", id: msg.id, result }, useContentLength);
}

function writeFrame(obj, useContentLength) {
  const json = JSON.stringify(obj);
  if (useContentLength) {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length > 0) {
    const preview = buf.subarray(0, Math.min(buf.length, 32)).toString("utf8");
    if (preview.startsWith("Content-Length:")) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = buf.subarray(0, headerEnd).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(headerText);
      const len = m ? Number(m[1]) : 0;
      const bodyStart = headerEnd + 4;
      if (buf.length < bodyStart + len) break;
      const bodyStr = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
      buf = buf.subarray(bodyStart + len);
      try {
        void handleRpcRequest(JSON.parse(bodyStr), true);
      } catch {}
    } else {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      try {
        void handleRpcRequest(JSON.parse(line), false);
      } catch {}
    }
  }
});
