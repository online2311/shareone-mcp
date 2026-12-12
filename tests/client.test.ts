import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ShareOneClient,
  ShareOneError,
  parseFilenameFromDisposition,
  parseShareReference,
} from '../src/client.js';

type MockCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText?: string;
  bodyBuffer?: Buffer;
};

function headerRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function jsonResponse(
  status: number,
  body: unknown,
  headers?: HeadersInit,
): Response {
  const merged = new Headers(headers);
  if (!merged.has('content-type')) {
    merged.set('content-type', 'application/json');
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: merged,
  });
}

function textResponse(
  status: number,
  body: string,
  headers?: HeadersInit,
): Response {
  return new Response(body, { status, headers });
}

function createMockFetch(
  handler: (call: MockCall) => Response | Promise<Response>,
) {
  const calls: MockCall[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method || 'GET').toUpperCase();
    const headers = headerRecord(init.headers);
    let bodyText: string | undefined;
    let bodyBuffer: Buffer | undefined;
    if (typeof init.body === 'string') {
      bodyText = init.body;
    } else if (init.body instanceof Buffer) {
      bodyBuffer = init.body;
      bodyText = init.body.toString('utf8');
    } else if (init.body != null) {
      bodyBuffer = Buffer.from(await new Response(init.body).arrayBuffer());
      bodyText = bodyBuffer.toString('utf8');
    }
    const call: MockCall = { url, method, headers, bodyText, bodyBuffer };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseShareReference and Content-Disposition', () => {
  it('extracts ref from full URL', () => {
    expect(
      parseShareReference('https://s.shareone.vip/s/abc123').shareRef,
    ).toBe('abc123');
    expect(parseShareReference('https://s.shareone.vip/pdf/file99').prefix).toBe(
      'pdf',
    );
  });

  it('parses UTF-8 and ASCII filenames from Content-Disposition', () => {
    expect(
      parseFilenameFromDisposition(
        "attachment; filename=\"fallback.txt\"; filename*=utf-8''%E6%B5%8B%E8%AF%95.html",
      ),
    ).toBe('测试.html');
    expect(parseFilenameFromDisposition('inline; filename="report.pdf"')).toBe(
      'report.pdf',
    );
  });
});

describe('ShareOneClient redirect safety and errors', () => {
  it('follows same-origin 301 preserving method, body, and X-API-Key', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/v1/pages/x')) {
        return new Response(null, {
          status: 301,
          headers: { Location: '/api/v1/pages/x-final' },
        });
      }
      if (call.url.endsWith('/api/v1/pages/x-final')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(404, {});
    });

    const client = new ShareOneClient({
      apiKey: 'secret-key',
      baseUrl: 'https://s.shareone.vip',
      fetchImpl,
    });
    const res = await client.requestJson('/api/v1/pages/x', {
      method: 'DELETE',
      body: '{"k":1}',
    });
    expect(res).toEqual({});
    expect(calls).toHaveLength(2);
    expect(calls[1]!.method).toBe('DELETE');
    expect(calls[1]!.headers['x-api-key']).toBe('secret-key');
    expect(calls[1]!.bodyText).toBe('{"k":1}');
  });

  it('strips auth headers on cross-origin GET redirect and refuses cross-origin redirect with body', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.startsWith('https://s.shareone.vip')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cdn.example.test/obj' },
        });
      }
      return jsonResponse(200, { ok: true });
    });

    const client = new ShareOneClient({
      apiKey: 'secret-key',
      baseUrl: 'https://s.shareone.vip',
      fetchImpl,
    });
    const okRes = await client.requestJson('/api/v1/me');
    expect(okRes.ok).toBe(true);
    expect(calls[1]!.headers['x-api-key']).toBeUndefined();

    await expect(
      client.requestJson('/api/v1/pages', {
        method: 'POST',
        body: '{}',
      }),
    ).rejects.toMatchObject({
      errorCode: 'UNSAFE_REDIRECT',
      status: 403,
    });
  });

  it('bounds redirect loops and preserves Retry-After', async () => {
    const { fetchImpl } = createMockFetch(() =>
      new Response(null, { status: 301, headers: { Location: '/loop' } }),
    );
    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    await expect(client.requestJson('/loop')).rejects.toMatchObject({
      errorCode: 'TOO_MANY_REDIRECTS',
    });

    const rateLimited = createMockFetch(() =>
      jsonResponse(
        429,
        { error_code: 'RATE_LIMIT_EXCEEDED', detail: { message: 'slow down' } },
        { 'Retry-After': '3' },
      ),
    );
    const rlClient = new ShareOneClient({
      apiKey: 'k',
      fetchImpl: rateLimited.fetchImpl,
    });
    try {
      await rlClient.whoami();
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ShareOneError);
      expect((error as ShareOneError).toJSON()).toMatchObject({
        error_code: 'RATE_LIMIT_EXCEEDED',
        retry_after: '3',
        status: 429,
      });
    }
  });
});

describe('ShareOneClient pages and remote refresh', () => {
  it('POSTs html_content for create and PUTs for update', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === 'POST' && call.url.endsWith('/api/v1/pages')) {
        return jsonResponse(200, {
          share_id: 'new1',
          share_url: 'https://s.shareone.vip/s/new1',
        });
      }
      if (call.method === 'PUT' && call.url.endsWith('/api/v1/pages/new1')) {
        return jsonResponse(200, {
          share_id: 'new1',
          share_url: 'https://s.shareone.vip/s/new1',
        });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({
      apiKey: 'k',
      baseUrl: 'https://s.shareone.vip',
      fetchImpl,
    });

    await client.submitPage('<h1>hi</h1>', {
      filename: 'page.html',
      idempotencyKey: 'idem-1',
      customSlug: 'hello',
      viewerScope: 'owner_and_collaborators',
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['x-api-key']).toBe('k');
    expect(calls[0]?.headers['idempotency-key']).toBe('idem-1');
    expect(JSON.parse(calls[0]?.bodyText || '{}')).toMatchObject({
      html_content: '<h1>hi</h1>',
      filename: 'page.html',
      custom_slug: 'hello',
      allow_comments: false,
      viewer_scope: 'owner_and_collaborators',
    });

    await client.submitPage('<h1>updated</h1>', {
      shareId: 'new1',
      filename: 'page.html',
    });
    expect(calls[1]?.method).toBe('PUT');
    expect(calls[1]?.url).toContain('/api/v1/pages/new1');
    expect(calls[1]?.headers['idempotency-key']).toBeUndefined();
  });

  it('surfaces remote_fetch_status error/busy on refreshRemote', async () => {
    let payload: unknown = {
      share_id: 's1',
      remote_fetch_status: 'error',
      remote_error_code: 'REMOTE_SOURCE_ACCESS_DENIED',
      remote_last_error: '403 denied',
    };
    const { fetchImpl } = createMockFetch(() => jsonResponse(200, payload));
    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });

    await expect(client.refreshRemote('s1')).rejects.toMatchObject({
      errorCode: 'REMOTE_SOURCE_ACCESS_DENIED',
      status: 502,
    });

    payload = {
      share_id: 's1',
      remote_fetch_status: 'busy',
      remote_last_error: null,
    };
    await expect(client.refreshRemote('s1')).rejects.toMatchObject({
      errorCode: 'REMOTE_SOURCE_BUSY',
      status: 409,
    });

    payload = { share_id: 's1', remote_fetch_status: 'not_modified' };
    const ok = await client.refreshRemote('s1');
    expect(ok.remote_fetch_status).toBe('not_modified');
  });
});

describe('ShareOneClient binary', () => {
  it('uploads via azure three-step flow', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/v1/files/credential')) {
        return jsonResponse(200, {
          share_id: 'bin1',
          upload_type: 'azure',
          upload_url: 'https://azure.example/blob',
        });
      }
      if (call.url === 'https://azure.example/blob') {
        expect(call.method).toBe('PUT');
        expect(call.headers['x-ms-blob-type']).toBe('BlockBlob');
        return textResponse(201, '');
      }
      if (call.url.endsWith('/api/v1/files/confirm')) {
        return jsonResponse(200, {
          share_id: 'bin1',
          share_url: 'https://s.shareone.vip/pdf/bin1',
        });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const result = await client.submitBinary(Buffer.from('PDFDATA'), {
      filename: 'doc.pdf',
      contentType: 'application/pdf',
    });
    expect(result.share_id).toBe('bin1');
    expect(result.upload_mode).toBe('direct');
    expect(result.upload_type).toBe('azure');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'POST']);
  });

  it('uploads via s3 multipart direct upload', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/v1/files/credential')) {
        return jsonResponse(200, {
          share_id: 'bin2',
          upload_type: 's3',
          upload_url: 'https://s3.example/upload',
          upload_fields: { key: 'obj', policy: 'p' },
        });
      }
      if (call.url === 'https://s3.example/upload') {
        expect(call.method).toBe('POST');
        expect(call.headers['content-type']).toMatch(/^multipart\/form-data;/);
        expect(call.bodyText).toContain('name="key"');
        expect(call.bodyText).toContain('name="file"');
        return textResponse(200, '');
      }
      if (call.url.endsWith('/api/v1/files/confirm')) {
        return jsonResponse(200, { share_id: 'bin2' });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const result = await client.submitBinary(Buffer.from('IMG'), {
      filename: 'a.png',
      contentType: 'image/png',
    });
    expect(calls).toHaveLength(3);
    expect(result.upload_mode).toBe('direct');
    expect(result.upload_type).toBe('s3');
  });

  it('falls back to multipart on direct-upload 400', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/v1/files/credential')) {
        return jsonResponse(400, {
          error_code: 'BAD_REQUEST',
          detail: {
            message: 'Direct upload is only supported for configured storage',
          },
        });
      }
      if (call.url.endsWith('/api/v1/files') && call.method === 'POST') {
        expect(call.headers['content-type']).toMatch(/^multipart\/form-data;/);
        return jsonResponse(200, {
          share_id: 'fallback1',
          share_url: 'https://s.shareone.vip/pdf/fallback1',
        });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const result = await client.submitBinary(Buffer.from('X'), {
      filename: 'a.bin',
    });
    expect(result.share_id).toBe('fallback1');
    expect(result.upload_mode).toBe('multipart');
    expect(calls).toHaveLength(2);
  });

  it('uses multipart immediately when idempotency_key is set', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/v1/files')) {
        expect(call.headers['idempotency-key']).toBe('idem-bin');
        return jsonResponse(200, { share_id: 'idem1' });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const result = await client.submitBinary(Buffer.from('X'), {
      filename: 'a.bin',
      idempotencyKey: 'idem-bin',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('/api/v1/files');
    expect(result.upload_mode).toBe('multipart');
  });
});

describe('ShareOneClient metadata and errors', () => {
  it('falls back from pages 404 to files', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.includes('/api/v1/pages/')) {
        return jsonResponse(404, { error_code: 'NOT_FOUND' });
      }
      if (call.url.includes('/api/v1/files/')) {
        return jsonResponse(200, { share_id: 'f1', settings: { watermark: '' } });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const result = await client.updateMetadata({
      shareRef: 'https://s.shareone.vip/s/f1',
      watermark: '',
      password: '',
    });
    expect(result.share_id).toBe('f1');
    expect(calls[0]?.url).toContain('/api/v1/pages/f1');
    expect(calls[1]?.url).toContain('/api/v1/files/f1');
    expect(JSON.parse(calls[1]?.bodyText || '{}')).toEqual({
      watermark: '',
      password: '',
    });
  });

  it('falls back on pages 400 HTML/Markdown hint (skill behavior)', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.includes('/api/v1/pages/')) {
        return jsonResponse(400, {
          detail: { message: 'This endpoint is only for HTML/Markdown pages' },
        });
      }
      if (call.url.includes('/api/v1/files/')) {
        return jsonResponse(200, { share_id: 'binmeta' });
      }
      return jsonResponse(500, { error_code: 'UNEXPECTED' });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    await client.updateMetadata({
      shareRef: 'binmeta',
      customSlug: 'x',
    });
    expect(calls).toHaveLength(2);
  });

  it('surfaces ShareOne JSON error codes and passthrough NOT_REMOTE_BOUND', async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse(400, {
        error_code: 'NOT_REMOTE_BOUND',
        detail: { code: 'NOT_REMOTE_BOUND' },
      }),
    );
    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    await expect(client.refreshRemote('static1')).rejects.toMatchObject({
      name: 'ShareOneError',
      errorCode: 'NOT_REMOTE_BOUND',
      status: 400,
    });
  });
});

describe('ShareOneClient download, delete, and Word shares', () => {
  it('downloads via owner, falls back to public on 403/404, and posts password', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.includes('/api/v1/shares/owner1/download')) {
        return textResponse(200, '<h1>hello</h1>', {
          'content-type': 'application/octet-stream',
          'x-shareone-content-type': 'text/html',
          'content-disposition': "attachment; filename*=utf-8''index.html",
          'x-remote-source-url': 'https://github.com/org/repo/blob/main/a.html',
        });
      }
      if (call.url.includes('/api/v1/shares/pw1/download')) {
        return jsonResponse(403, { error_code: 'FORBIDDEN' });
      }
      if (call.url.endsWith('/api/v1/public-download') && call.method === 'POST') {
        expect(call.headers['x-api-key']).toBeUndefined();
        return textResponse(200, 'secret body', {
          'content-type': 'text/plain',
          'content-disposition': 'attachment; filename="note.txt"',
        });
      }
      if (call.url.includes('/api/v1/public-download?ref=')) {
        expect(call.headers['x-api-key']).toBeUndefined();
        return textResponse(200, 'anon body', { 'content-type': 'text/plain' });
      }
      return jsonResponse(404, {});
    });

    const ownerClient = new ShareOneClient({ apiKey: 'owner-key', fetchImpl });
    const ownerRes = await ownerClient.downloadShare({
      shareRef: 'https://s.shareone.vip/s/owner1',
    });
    expect(ownerRes.downloadMode).toBe('owner');
    expect(ownerRes.filename).toBe('index.html');
    expect(ownerRes.contentType).toBe('text/html');
    expect(ownerRes.remoteSourceUrl).toBe(
      'https://github.com/org/repo/blob/main/a.html',
    );
    expect(ownerRes.data.toString('utf8')).toBe('<h1>hello</h1>');

    const pwRes = await ownerClient.downloadShare({
      shareRef: 'pw1',
      password: '123',
    });
    expect(pwRes.downloadMode).toBe('public');
    expect(pwRes.filename).toBe('note.txt');
    expect(pwRes.data.toString('utf8')).toBe('secret body');

    const anonClient = new ShareOneClient({ fetchImpl });
    const anonRes = await anonClient.downloadShare({ shareRef: 'open1' });
    expect(anonRes.downloadMode).toBe('public');
    expect(anonRes.data.toString('utf8')).toBe('anon body');
    expect(calls.some((c) => c.url.includes('/shares/open1/download'))).toBe(
      false,
    );
  });

  it('soft-deletes share and returns cascaded pointers', async () => {
    const { fetchImpl } = createMockFetch((call) => {
      if (call.method === 'DELETE' && call.url.endsWith('/api/v1/pages/s1')) {
        return jsonResponse(200, {
          cascaded_pointers: [{ share_url: 'https://s.shareone.vip/s/p1' }],
        });
      }
      return new Response(null, { status: 204 });
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const res = await client.deleteShare('https://s.shareone.vip/s/s1');
    expect(res.deleted).toBe(true);
    expect(res.pointers_invalidated_count).toBe(1);

    const res204 = await client.deleteShare('s2');
    expect(res204.deleted).toBe(true);
    expect(res204.pointers_invalidated_count).toBe(0);
  });

  it('updates Word share via remote_url or multipart /content', async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/v1/files/w1') && call.method === 'PUT') {
        expect(JSON.parse(call.bodyText || '{}')).toEqual({
          remote_url: 'https://s.shareone.vip/word/base1',
        });
        return jsonResponse(200, {
          share_id: 'w1',
          share_url: 'https://s.shareone.vip/word/w1',
        });
      }
      if (
        call.url.endsWith('/api/v1/files/w1/content') &&
        call.method === 'PUT'
      ) {
        expect(call.headers['content-type']).toMatch(/^multipart\/form-data;/);
        return jsonResponse(200, {
          share_id: 'w1',
          share_url: 'https://s.shareone.vip/word/w1',
        });
      }
      return jsonResponse(400, {});
    });

    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    const bound = await client.updateWordShare({
      shareRef: 'https://s.shareone.vip/word/w1',
      remoteUrl: 'https://s.shareone.vip/word/base1',
    });
    expect(bound.share_id).toBe('w1');

    const replaced = await client.updateWordShare({
      shareRef: 'w1',
      data: Buffer.from('DOCX'),
      extension: '.docx',
    });
    expect(replaced.bytes).toBe(4);
    expect(calls).toHaveLength(2);

    await expect(
      client.updateWordShare({
        shareRef: 'w1',
        remoteUrl: 'https://evil.example/word/base1',
      }),
    ).rejects.toMatchObject({ errorCode: 'BAD_ARGS' });
  });
});

describe('ShareOneClient comments, collaborators, reviews, notifications, account', () => {
  it('reads, projects, replies, updates status, deletes, and reattaches comments', async () => {
    const sample = [
      {
        id: 'root',
        highlighter_data: 'bulky',
        screenshot_url: '/comment-screenshots/r/root.png',
        viewer_can_reattach: true,
        anchor_binding: { revision: 2, quote: 'Current' },
        replies: [{ id: 'rep1', highlighter_data: 'x', replies: [] }],
      },
    ];
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/comments?status=all')) {
        return jsonResponse(200, sample);
      }
      if (call.url.endsWith('/comments/summary')) {
        return jsonResponse(200, { total: 1, open: 1 });
      }
      if (call.url.includes('/comments/changes?')) {
        return jsonResponse(200, { reset: true, comments: [] });
      }
      if (call.url.endsWith('/anchor-bindings') && call.method === 'GET') {
        return jsonResponse(200, [{ revision: 1 }]);
      }
      if (call.url.endsWith('/comments') && call.method === 'POST') {
        expect(call.headers['idempotency-key']).toBe('k1');
        expect(JSON.parse(call.bodyText || '{}')).toMatchObject({
          parent_id: 'root',
          author_role: 'agent',
          state: 'resolved-agree',
        });
        return jsonResponse(201, { id: 'r1', parent_status: 'resolved' });
      }
      if (call.url.endsWith('/status') && call.method === 'PUT') {
        return jsonResponse(200, { id: 'root', status: 'in_progress' });
      }
      if (call.url.endsWith('/comments/r1') && call.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (call.url.endsWith('/anchor-bindings') && call.method === 'POST') {
        return jsonResponse(201, { id: 'root', anchor_binding: { revision: 3 } });
      }
      return jsonResponse(404, {});
    });

    const anon = new ShareOneClient({ fetchImpl });
    const listed = await anon.listComments('r');
    expect(listed.count).toBe(1);
    const first = (listed.comments as Array<Record<string, unknown>>)[0]!;
    expect(first.highlighter_data).toBeUndefined();
    expect(first.reply_count).toBe(1);
    expect(calls[0]!.headers['x-api-key']).toBeUndefined();

    const full = await anon.listComments('r', { includeHighlighterData: true });
    expect(
      (full.comments as Array<Record<string, unknown>>)[0]!.highlighter_data,
    ).toBe('bulky');

    expect((await anon.getCommentsSummary('r')).total).toBe(1);
    expect(
      (await anon.getCommentChanges('r', { cursor: 'c1', limit: 50 })).reset,
    ).toBe(true);
    expect(
      Array.isArray((await anon.getCommentAnchorBindings('r', 'root')).bindings),
    ).toBe(true);

    const owner = new ShareOneClient({ apiKey: 'k', fetchImpl });
    expect(
      (
        await owner.replyComment({
          shareRef: 'r',
          commentId: 'root',
          content: 'done',
          state: 'resolved-agree',
          idempotencyKey: 'k1',
        })
      ).parent_status,
    ).toBe('resolved');
    expect(
      (
        await owner.updateCommentStatus({
          shareRef: 'r',
          commentId: 'root',
          status: 'in_progress',
        })
      ).status,
    ).toBe('in_progress');
    expect((await owner.deleteComment('r', 'r1')).deleted).toBe(true);
    expect(
      (
        await owner.reattachCommentAnchor({
          shareRef: 'r',
          commentId: 'root',
          expectedRevision: 2,
          replacement: { version: 1, anchor_type: 'app_declared' },
        })
      ).id,
    ).toBe('root');
  });

  it('manages collaborators, content reviews, notification consumers, and account actions', async () => {
    let reviewCount = 0;
    const { fetchImpl } = createMockFetch((call) => {
      if (call.url.endsWith('/collaborators') && call.method === 'GET') {
        return jsonResponse(200, [{ username: 'alice' }]);
      }
      if (call.url.endsWith('/collaborators') && call.method === 'POST') {
        return jsonResponse(200, { added: ['bob'] });
      }
      if (call.url.endsWith('/content-reviews') && call.method === 'POST') {
        return jsonResponse(201, { id: 'rev-1', status: 'automatic_pending' });
      }
      if (call.url.endsWith('/content-reviews/rev-1')) {
        const approved = ++reviewCount >= 2;
        return jsonResponse(200, {
          id: 'rev-1',
          approved: approved ? true : null,
          status: approved ? 'approved' : 'automatic_pending',
        });
      }
      if (call.url.endsWith('/content-reviews/rev-1/content')) {
        return textResponse(200, '<p>ok</p>', { 'content-type': 'text/html' });
      }
      if (call.url.endsWith('/agent-consumers/c1') && call.method === 'PUT') {
        return jsonResponse(200, { consumer: 'c1' });
      }
      if (call.url.endsWith('/agent-consumers/c1/poll')) {
        return jsonResponse(200, {
          lease_token: 'lt1',
          events: [
            { id: '1', actor_role: 'visitor' },
            { id: '2', actor_role: 'agent' },
          ],
        });
      }
      if (call.url.endsWith('/agent-consumers/c1/ack')) {
        return jsonResponse(200, { cursor: 'cur-2' });
      }
      if (call.url.endsWith('/api/v1/me')) {
        return jsonResponse(200, { username: 'me' });
      }
      if (call.url.endsWith('/api/v1/agent-guest-key')) {
        expect(call.headers['x-api-key']).toBeUndefined();
        return jsonResponse(201, { api_key: 'guest-k' });
      }
      if (call.url.endsWith('/api/v1/auth/email/send-code')) {
        return jsonResponse(200, { ok: true });
      }
      if (call.url.endsWith('/api/v1/auth/email/verify')) {
        return jsonResponse(200, { username: 'me' });
      }
      return jsonResponse(404, {});
    });

    const client = new ShareOneClient({ apiKey: 'owner-k', fetchImpl });
    expect(
      (await client.manageCollaborators({ shareRef: 's1', action: 'list' }))
        .collaborators,
    ).toEqual([{ username: 'alice' }]);
    expect(
      (
        await client.manageCollaborators({
          shareRef: 's1',
          action: 'add',
          usernames: ['bob'],
        })
      ).added,
    ).toEqual(['bob']);

    expect(
      (
        await client.submitContentReview({
          shareRef: 's1',
          remoteUrl: 'https://github.com/org/repo/blob/sha/a.html',
        })
      ).id,
    ).toBe('rev-1');
    expect(
      (await client.waitContentReview('rev-1', { pollSeconds: 0.01 })).approved,
    ).toBe(true);

    const deniedClient = new ShareOneClient({
      apiKey: 'owner-k',
      fetchImpl: async () =>
        jsonResponse(200, {
          id: 'rev-denied',
          approved: false,
          status: 'rejected',
          reviewer_note: 'Blocked',
        }),
    });
    await expect(
      deniedClient.waitContentReview('rev-denied'),
    ).rejects.toMatchObject({
      errorCode: 'CONTENT_REVIEW_DENIED',
      status: 403,
    });

    const manualClient = new ShareOneClient({
      apiKey: 'owner-k',
      fetchImpl: async () =>
        jsonResponse(200, {
          id: 'rev-manual',
          approved: null,
          status: 'manual_required',
        }),
    });
    await expect(
      manualClient.waitContentReview('rev-manual'),
    ).rejects.toMatchObject({
      errorCode: 'CONTENT_REVIEW_REQUIRED',
      status: 409,
    });

    const timeoutClient = new ShareOneClient({
      apiKey: 'owner-k',
      fetchImpl: async () =>
        jsonResponse(200, {
          id: 'rev-pending',
          approved: null,
          status: 'automatic_pending',
        }),
    });
    const timedOut = await timeoutClient.waitContentReview('rev-pending', {
      timeoutSeconds: 0.05,
      pollSeconds: 0.01,
    });
    expect(timedOut.wait_timed_out).toBe(true);
    expect(
      (await client.downloadContentReview('rev-1')).data.toString('utf8'),
    ).toBe('<p>ok</p>');

    expect(
      (
        await client.manageNotificationConsumer({
          action: 'register',
          consumer: 'c1',
          shareRef: 's1',
        })
      ).consumer,
    ).toBe('c1');
    const polled = await client.manageNotificationConsumer({
      action: 'poll',
      consumer: 'c1',
    });
    expect(polled.raw_event_count).toBe(2);
    expect(polled.events).toEqual([{ id: '1', actor_role: 'visitor' }]);
    expect(
      (
        await client.manageNotificationConsumer({
          action: 'ack',
          consumer: 'c1',
          leaseToken: 'lt1',
        })
      ).cursor,
    ).toBe('cur-2');

    expect((await client.whoami()).valid).toBe(true);
    const anon = new ShareOneClient({ fetchImpl });
    expect(await anon.createGuestKey()).toEqual({
      api_key: 'guest-k',
      persisted: false,
    });
    expect(
      (await client.sendBindEmailCode({ email: 'a@example.com' })).code_sent,
    ).toBe(true);
    expect(
      (
        await client.verifyBindEmailCode({
          email: 'a@example.com',
          code: '123456',
        })
      ).bound,
    ).toBe(true);
  });
});
