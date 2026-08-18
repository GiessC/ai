#!/usr/bin/env node
// A minimal MCP server over stdio, used to prove Conduit's MCP host end to end.
// Exposes three tools: one that succeeds, one that fails, and one that echoes
// its arguments so tests can assert on what the agent actually sent.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const notes = new Map();

const server = new McpServer({ name: "mock-notes", version: "0.0.1" });

server.registerTool(
  "create_note",
  {
    description: "Create a note with a title and body.",
    inputSchema: { title: z.string(), body: z.string() },
  },
  async ({ title, body }) => {
    notes.set(title, body);
    return { content: [{ type: "text", text: `created ${title} (${body.length} chars)` }] };
  },
);

server.registerTool(
  "search_notes",
  {
    description: "Search notes by substring.",
    inputSchema: { query: z.string() },
  },
  async ({ query }) => {
    const hits = [...notes.entries()]
      .filter(([title, body]) => title.includes(query) || body.includes(query))
      .map(([title]) => title);
    return { content: [{ type: "text", text: JSON.stringify({ hits }) }] };
  },
);

server.registerTool(
  "always_fails",
  { description: "A tool that always reports an error.", inputSchema: {} },
  async () => ({ content: [{ type: "text", text: "this tool is broken" }], isError: true }),
);

await server.connect(new StdioServerTransport());
