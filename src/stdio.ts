#!/usr/bin/env node
// Local entry point: run as a stdio MCP server (Claude Desktop, Claude Code, Cursor, ...).
// Configuration comes from environment variables; see README.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, vaultFromEnv } from "./config.js";
import { buildServer } from "./server.js";

declare const process: { env: Record<string, string | undefined>; exit(code: number): never; stderr: { write(s: string): void } };

try {
  const vault = vaultFromEnv(process.env);
  const server = buildServer(vault, { defaultTimezone: process.env.TIMEZONE });
  await server.connect(new StdioServerTransport());
} catch (e) {
  process.stderr.write(`obsidian-github-mcp: ${e instanceof ConfigError ? e.message : String(e)}\n`);
  process.exit(1);
}
