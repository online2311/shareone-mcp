import { describe, expect, it, vi } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ShareOneClient, ShareOneError } from '../src/client.js';
import { createConfiguredServer } from '../src/tools.js';

async function withConnectedClient(clientFactory: () => ShareOneClient) {
  const server = createConfiguredServer(clientFactory);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

describe('MCP tools', () => {
  it('lists exactly four tools', async () => {
    const { client, server } = await withConnectedClient(
      () => new ShareOneClient({ apiKey: 'k', fetchImpl: async () => new Response('{}') }),
    );
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      'shareone_submit_binary',
      'shareone_submit_data',
      'shareone_submit_remote_source',
      'shareone_update_metadata',
    ]);
    await client.close();
    await server.close();
  });

  it('exposes shareone usage prompt and skill resource', async () => {
    const { client, server } = await withConnectedClient(
      () => new ShareOneClient({ apiKey: 'k', fetchImpl: async () => new Response('{}') }),
    );

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toContain('shareone_usage');
    const prompt = await client.getPrompt({ name: 'shareone_usage' });
    const promptText = String(
      (prompt.messages[0]?.content as { text?: string } | undefined)?.text || '',
    );
    expect(promptText).toContain('shareone_submit_data');
    expect(promptText).toContain('@online2311/shareone-mcp');

    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain('shareone://docs/skill');
    const resource = await client.readResource({ uri: 'shareone://docs/skill' });
    const resourceText = String(resource.contents[0]?.text || '');
    expect(resourceText).toContain('shareone_submit_binary');
    expect(resourceText).toContain('idempotency_key');

    await client.close();
    await server.close();
  });

  it('rejects refresh_only without share_id', async () => {
    const { client, server } = await withConnectedClient(
      () => new ShareOneClient({ apiKey: 'k', fetchImpl: async () => new Response('{}') }),
    );
    const result = await client.callTool({
      name: 'shareone_submit_remote_source',
      arguments: { refresh_only: true },
    });
    expect(result.isError).toBe(true);
    const text = String((result.content as Array<{ text: string }>)[0]?.text || '');
    expect(text).toContain('refresh_only requires share_id');
    await client.close();
    await server.close();
  });

  it('rejects binary text extensions and missing filename channel misuse', async () => {
    const { client, server } = await withConnectedClient(
      () => new ShareOneClient({ apiKey: 'k', fetchImpl: async () => new Response('{}') }),
    );
    const binaryAsText = await client.callTool({
      name: 'shareone_submit_binary',
      arguments: {
        filename: 'notes.md',
        base64_content: Buffer.from('hi').toString('base64'),
      },
    });
    expect(binaryAsText.isError).toBe(true);

    const dataAsBinaryExt = await client.callTool({
      name: 'shareone_submit_data',
      arguments: {
        content: 'x',
        format: 'text',
        filename: 'photo.png',
      },
    });
    expect(dataAsBinaryExt.isError).toBe(true);
    await client.close();
    await server.close();
  });

  it('passthrough structured ShareOne errors from tools', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error_code: 'CONTENT_REVIEW_REQUIRED',
          detail: { code: 'CONTENT_REVIEW_REQUIRED' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );

    const { client, server } = await withConnectedClient(
      () => new ShareOneClient({ apiKey: 'k', fetchImpl }),
    );
    const result = await client.callTool({
      name: 'shareone_submit_data',
      arguments: {
        content: '<p>x</p>',
        format: 'html',
      },
    });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(
      String((result.content as Array<{ text: string }>)[0]?.text || '{}'),
    );
    expect(payload.error_code).toBe('CONTENT_REVIEW_REQUIRED');
    await client.close();
    await server.close();
  });

  it('wraps json format into markdown fence', async () => {
    const submitPage = vi.fn(async () => ({
      share_id: 'j1',
      share_url: 'https://s.shareone.vip/s/j1',
    }));
    const fake = {
      submitPage,
    } as unknown as ShareOneClient;

    const { client, server } = await withConnectedClient(() => fake);
    const result = await client.callTool({
      name: 'shareone_submit_data',
      arguments: {
        content: '{"a":1}',
        format: 'json',
      },
    });
    expect(result.isError).toBeFalsy();
    expect(submitPage).toHaveBeenCalledOnce();
    const [body, options] = submitPage.mock.calls[0]!;
    expect(String(body)).toContain('```json');
    expect(String(body)).toContain('"a": 1');
    expect(options).toMatchObject({ filename: 'data.md' });
    await client.close();
    await server.close();
  });

  it('propagates client factory ShareOneError objects', async () => {
    const fake = {
      updateMetadata: async () => {
        throw new ShareOneError(400, {
          error_code: 'NOT_REMOTE_BOUND',
          detail: { code: 'NOT_REMOTE_BOUND' },
        });
      },
    } as unknown as ShareOneClient;

    const { client, server } = await withConnectedClient(() => fake);
    const result = await client.callTool({
      name: 'shareone_update_metadata',
      arguments: {
        share_ref: 'abc',
        watermark: '',
      },
    });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(
      String((result.content as Array<{ text: string }>)[0]?.text || '{}'),
    );
    expect(payload.error_code).toBe('NOT_REMOTE_BOUND');
    await client.close();
    await server.close();
  });
});
