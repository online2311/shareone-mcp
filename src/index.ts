#!/usr/bin/env node
import express from 'express';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createConfiguredServer } from './tools.js';

function readEnv(name: string, fallback?: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return value;
}

function unauthorized(res: express.Response): void {
  res.status(401).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Unauthorized' },
    id: null,
  });
}

function checkBearerAuth(
  req: express.Request,
  authToken: string | undefined,
): boolean {
  if (!authToken) return true;
  const header = req.header('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return Boolean(match && match[1] === authToken);
}

async function startStdio(): Promise<void> {
  const server = createConfiguredServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function startHttp(): Promise<void> {
  const host = readEnv('MCP_BIND_HOST', '127.0.0.1')!;
  const port = Number(readEnv('MCP_PORT', '3100'));
  const authToken = readEnv('MCP_AUTH_TOKEN');

  const app = express();
  app.use(express.json({ limit: '25mb' }));

  app.post('/mcp', async (req, res) => {
    if (!checkBearerAuth(req, authToken)) {
      unauthorized(res);
      return;
    }

    const server = createConfiguredServer();
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
    } catch (error) {
      console.error('Error handling MCP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });

  app.delete('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, transport: 'http' });
  });

  await new Promise<void>((resolve) => {
    app.listen(port, host, () => {
      console.error(`shareone-mcp listening on http://${host}:${port}/mcp`);
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const transport = (readEnv('MCP_TRANSPORT', 'http') || 'http').toLowerCase();
  if (transport === 'stdio') {
    await startStdio();
    return;
  }
  if (transport === 'http') {
    await startHttp();
    return;
  }
  throw new Error(`Unsupported MCP_TRANSPORT=${transport} (use http|stdio)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
