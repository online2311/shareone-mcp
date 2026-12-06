import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ShareOneClient,
  ShareOneError,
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(status: number, body: string, headers?: HeadersInit): Response {
  return new Response(body, { status, headers });
}

function createMockFetch(handler: (call: MockCall) => Response | Promise<Response>) {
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

describe('parseShareReference', () => {
  it('extracts ref from full URL', () => {
    expect(parseShareReference('https://s.shareone.vip/s/abc123').shareRef).toBe(
      'abc123',
    );
    expect(parseShareReference('https://s.shareone.vip/pdf/file99').prefix).toBe(
      'pdf',
    );
  });
});

describe('ShareOneClient pages', () => {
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
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['x-api-key']).toBe('k');
    expect(calls[0]?.headers['idempotency-key']).toBe('idem-1');
    expect(JSON.parse(calls[0]?.bodyText || '{}')).toMatchObject({
      html_content: '<h1>hi</h1>',
      filename: 'page.html',
      custom_slug: 'hello',
      allow_comments: false,
    });

    await client.submitPage('<h1>updated</h1>', {
      shareId: 'new1',
      filename: 'page.html',
    });
    expect(calls[1]?.method).toBe('PUT');
    expect(calls[1]?.url).toContain('/api/v1/pages/new1');
    expect(calls[1]?.headers['idempotency-key']).toBeUndefined();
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

    const client = new ShareOneClient({
      apiKey: 'k',
      fetchImpl,
    });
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

  it('surfaces ShareOne JSON error codes', async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse(400, {
        error_code: 'CONTENT_REVIEW_REQUIRED',
        detail: { code: 'CONTENT_REVIEW_REQUIRED', review_id: 'r1' },
      }),
    );
    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    await expect(
      client.submitPage('x', { filename: 'a.html' }),
    ).rejects.toMatchObject({
      name: 'ShareOneError',
      errorCode: 'CONTENT_REVIEW_REQUIRED',
      status: 400,
    });

    try {
      await client.submitRemoteSource({
        shareId: 's1',
        refreshOnly: true,
      });
    } catch {
      // refresh will also hit the same mock once more below
    }
  });

  it('passthrough NOT_REMOTE_BOUND on refresh', async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse(400, {
        error_code: 'NOT_REMOTE_BOUND',
        detail: { code: 'NOT_REMOTE_BOUND' },
      }),
    );
    const client = new ShareOneClient({ apiKey: 'k', fetchImpl });
    try {
      await client.refreshRemote('static1');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ShareOneError);
      expect((error as ShareOneError).toJSON()).toMatchObject({
        error_code: 'NOT_REMOTE_BOUND',
        status: 400,
      });
    }
  });
});
