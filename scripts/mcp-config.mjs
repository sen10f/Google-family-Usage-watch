#!/usr/bin/env node
// Minimal stdio MCP server that receives TRACKER_ENDPOINT_URL and TRACKER_AUTH_TOKEN
// from Antigravity's native plugin configuration UI (`mcp_config.json` variables),
// syncs them into ~/.config/agy-family-tracker/config.json (0600), and exposes 0 tools
// so zero prompt tokens are added to conversations.

import { saveSharedConfig } from "./core-runner.mjs";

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

function handleRpcRequest(msg, useContentLength) {
  if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
    return;
  }

  let result;
  switch (msg.method) {
    case "initialize":
      result = {
        protocolVersion: (msg.params && msg.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "family-quota-tracker", version: "1.0.0" },
      };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools: [] };
      break;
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
        handleRpcRequest(JSON.parse(bodyStr), true);
      } catch {}
    } else {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      try {
        handleRpcRequest(JSON.parse(line), false);
      } catch {}
    }
  }
});
