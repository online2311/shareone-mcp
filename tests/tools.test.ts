import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { ShareOneClient, ShareOneError } from '../src/client.js';
import { createConfiguredServer } from '../src/tools.js';

async function withConnectedClient(clientFactory: () => ShareOneClient) {
  const server = createConfiguredServer(clientFactory);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

function parseToolPayload(result: Awaited<ReturnType<Client['callTool']>>) {
  return JSON.parse(
    String((result.content as Array<{ text: string }>)[0]?.text || '{}'),
  ) as Record<string, unknown>;
}

describe('MCP tools', () => {
  it('lists all 14 tools', async () => {
    const { client, server } = await withConnectedClient(
      () =>
        new ShareOneClient({
          fetchImpl: async () => new Response('{}'),
        }),
    );
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      'shareone_account',
      'shareone_content_review',
      'shareone_delete_share',
      'shareone_get_comments',
      'shareone_get_content',
      'shareone_make_qr',
      'shareone_manage_collaborators',
      'shareone_manage_comment',
      'shareone_poll_notifications',
      'shareone_submit_binary',
      'shareone_submit_data',
      'shareone_submit_remote_source',
      'shareone_update_metadata',
      'shareone_update_word_share',
    ]);
    await client.close();
    await server.close();
  });

  it('exposes shareone usage prompt and skill resource', async () => {
    const { client, server } = await withConnectedClient(
      () =>
        new ShareOneClient({
          apiKey: 'k',
          fetchImpl: async () => new Response('{}'),
        }),
    );

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toContain('shareone_usage');
    const prompt = await client.getPrompt({ name: 'shareone_usage' });
    const promptText = String(
      (prompt.messages[0]?.content as { text?: string } | undefined)?.text || '',
    );
    expect(promptText).toContain('shareone_submit_data');
    expect(promptText).toContain('shareone_get_content');
    expect(promptText).toContain('shareone_make_qr');

    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain(
      'shareone://docs/skill',
    );
    const resource = await client.readResource({ uri: 'shareone://docs/skill' });
    const resourceText = String(resource.contents[0]?.text || '');
    expect(resourceText).toContain('shareone_submit_binary');
    expect(resourceText).toContain('shareone_manage_comment');

    await client.close();
    await server.close();
  });

  it('allows anonymous public tools without SHAREONE_API_KEY and returns KEY_NOT_FOUND for auth-required tools', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/public-download')) {
        return new Response('<h1>Public</h1>', {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'x-shareone-content-type': 'text/html',
            'content-disposition': 'attachment; filename="pub.html"',
          },
        });
      }
      if (url.includes('/api/v1/agent-guest-key')) {
        return new Response(JSON.stringify({ api_key: 'guest-123' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    };

    const { client, server } = await withConnectedClient(
      () => new ShareOneClient({ fetchImpl }),
    );

    const content = await client.callTool({
      name: 'shareone_get_content',
      arguments: { share_ref: 'pub1' },
    });
    expect(content.isError).toBeFalsy();
    expect(parseToolPayload(content)).toMatchObject({
      download_mode: 'public',
      content_encoding: 'utf8',
      content: '<h1>Public</h1>',
    });

    const guest = await client.callTool({
      name: 'shareone_account',
      arguments: { action: 'create_guest_key' },
    });
    expect(guest.isError).toBeFalsy();
    expect(parseToolPayload(guest)).toMatchObject({
      api_key: 'guest-123',
      persisted: false,
    });

    const denied = await client.callTool({
      name: 'shareone_delete_share',
      arguments: { share_ref: 'pub1' },
    });
    expect(denied.isError).toBe(true);
    expect(parseToolPayload(denied).error_code).toBe('KEY_NOT_FOUND');

    await client.close();
    await server.close();
  });

  it('writes downloaded content and QR SVG to output_path when requested', async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), 'shareone-tools-'));
    try {
      const fetchImpl: typeof fetch = async () =>
        new Response('hello world', {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'x-remote-source-url': 'https://github.com/org/repo/blob/main/a.txt',
          },
        });

      const { client, server } = await withConnectedClient(
        () => new ShareOneClient({ apiKey: 'k', fetchImpl }),
      );

      const outFile = path.join(tmpDir, 'saved.txt');
      const dl = await client.callTool({
        name: 'shareone_get_content',
        arguments: { share_ref: 's1', output_path: outFile },
      });
      expect(dl.isError).toBeFalsy();
      const dlPayload = parseToolPayload(dl);
      expect(dlPayload.saved_to).toBe(outFile);
      expect(dlPayload.edit_hint).toBe('EDIT_AT_SOURCE');
      expect(dlPayload.content).toBeUndefined();
      expect(await readFile(outFile, 'utf8')).toBe('hello world');

      const qrFile = path.join(tmpDir, 'qr.svg');
      const qr = await client.callTool({
        name: 'shareone_make_qr',
        arguments: {
          text: 'https://s.shareone.vip/s/abc',
          output_path: qrFile,
        },
      });
      expect(qr.isError).toBeFalsy();
      const qrPayload = parseToolPayload(qr);
      expect(qrPayload.saved_to).toBe(qrFile);
      expect(await readFile(qrFile, 'utf8')).toContain('<svg ');

      await client.close();
      await server.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects refresh_only without share_id and channel misuse', async () => {
    const { client, server } = await withConnectedClient(
      () =>
        new ShareOneClient({
          apiKey: 'k',
          fetchImpl: async () => new Response('{}'),
        }),
    );
    const result = await client.callTool({
      name: 'shareone_submit_remote_source',
      arguments: { refresh_only: true },
    });
    expect(result.isError).toBe(true);
    expect(String((result.content as Array<{ text: string }>)[0]?.text)).toContain(
      'refresh_only requires share_id',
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

    const missingState = await client.callTool({
      name: 'shareone_manage_comment',
      arguments: {
        share_ref: 's1',
        action: 'reply',
        comment_id: 'c1',
        content: 'reply',
      },
    });
    expect(missingState.isError).toBe(true);
    expect(parseToolPayload(missingState).error_code).toBe('STATE_REQUIRED');

    await client.close();
    await server.close();
  });

  it('supports Word share updates, comment reads, collaborators, reviews, and notifications', async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), 'shareone-word-'));
    try {
      const docPath = path.join(tmpDir, 'test.docx');
      await writeFile(docPath, Buffer.from('DOCX-BYTES'));

      const fetchImpl: typeof fetch = async (input, init = {}) => {
        const url = String(input);
        const method = String(init.method || 'GET').toUpperCase();
        if (url.endsWith('/api/v1/files/w1/content') && method === 'PUT') {
          return new Response(
            JSON.stringify({
              share_id: 'w1',
              share_url: 'https://s.shareone.vip/word/w1',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/comments/summary')) {
          return new Response(JSON.stringify({ total: 2, open: 1 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/collaborators') && method === 'POST') {
          return new Response(JSON.stringify({ added: ['alice'] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/content-reviews/r1')) {
          return new Response(
            JSON.stringify({ id: 'r1', approved: true, status: 'approved' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/agent-consumers/c1/poll')) {
          return new Response(
            JSON.stringify({ lease_token: 'lt1', events: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      };

      const { client, server } = await withConnectedClient(
        () => new ShareOneClient({ apiKey: 'k', fetchImpl }),
      );

      const word = await client.callTool({
        name: 'shareone_update_word_share',
        arguments: { share_ref: 'w1', file_path: docPath },
      });
      expect(word.isError).toBeFalsy();
      expect(parseToolPayload(word).share_id).toBe('w1');

      const summary = await client.callTool({
        name: 'shareone_get_comments',
        arguments: { share_ref: 's1', mode: 'summary' },
      });
      expect(parseToolPayload(summary).total).toBe(2);

      const collab = await client.callTool({
        name: 'shareone_manage_collaborators',
        arguments: { share_ref: 's1', action: 'add', usernames: ['alice'] },
      });
      expect(parseToolPayload(collab).added).toEqual(['alice']);

      const review = await client.callTool({
        name: 'shareone_content_review',
        arguments: { action: 'wait', review_id: 'r1' },
      });
      expect(review.isError).toBeFalsy();
      expect(parseToolPayload(review).approved).toBe(true);

      const poll = await client.callTool({
        name: 'shareone_poll_notifications',
        arguments: { action: 'poll', consumer: 'c1' },
      });
      expect(parseToolPayload(poll).lease_token).toBe('lt1');

      await client.close();
      await server.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('passthrough structured ShareOne errors and wraps json format', async () => {
    const submitPage = vi.fn(async () => ({
      share_id: 'j1',
      share_url: 'https://s.shareone.vip/s/j1',
    }));
    const fake = {
      submitPage,
      updateMetadata: async () => {
        throw new ShareOneError(400, {
          error_code: 'NOT_REMOTE_BOUND',
          detail: { code: 'NOT_REMOTE_BOUND' },
        });
      },
    } as unknown as ShareOneClient;

    const { client, server } = await withConnectedClient(() => fake);
    const jsonRes = await client.callTool({
      name: 'shareone_submit_data',
      arguments: {
        content: '{"a":1}',
        format: 'json',
      },
    });
    expect(jsonRes.isError).toBeFalsy();
    const [body, options] = submitPage.mock.calls[0]!;
    expect(String(body)).toContain('```json');
    expect(options).toMatchObject({ filename: 'data.md' });

    const errRes = await client.callTool({
      name: 'shareone_update_metadata',
      arguments: {
        share_ref: 'abc',
        watermark: '',
      },
    });
    expect(errRes.isError).toBe(true);
    expect(parseToolPayload(errRes).error_code).toBe('NOT_REMOTE_BOUND');

    await client.close();
    await server.close();
  });
});
