import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://s.shareone.vip';
export const MAX_PAGE_BYTES = 16 * 1024 * 1024;

const PUBLIC_ORIGINS = new Set([
  'https://shareone.app',
  'https://shareone.vip',
  'https://s.shareone.vip',
]);

const VIEW_PREFIXES = new Set(['s', 'md', 'pdf', 'ppt', 'word', 'file']);

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ShareOneJson = { [key: string]: JsonValue };

export class ShareOneError extends Error {
  readonly status: number;
  readonly body: ShareOneJson;
  readonly errorCode?: string;

  constructor(status: number, body: ShareOneJson, message?: string) {
    const code =
      (typeof body.error_code === 'string' && body.error_code) ||
      (isRecord(body.detail) && typeof body.detail.code === 'string'
        ? body.detail.code
        : undefined);
    super(message || code || `ShareOne HTTP ${status}`);
    this.name = 'ShareOneError';
    this.status = status;
    this.body = body;
    this.errorCode = code;
  }

  toJSON(): ShareOneJson {
    return {
      status: this.status,
      ...(this.errorCode ? { error_code: this.errorCode } : {}),
      ...this.body,
    };
  }
}

export interface ShareOneClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface PageOptions {
  filename?: string;
  shareId?: string;
  customSlug?: string;
  password?: string;
  watermark?: string;
  allowComments?: boolean;
  allowData?: boolean;
  idempotencyKey?: string;
  remoteUrl?: string;
  unbindRemote?: boolean;
}

export interface BinaryOptions {
  filename: string;
  contentType?: string;
  password?: string;
  watermark?: string;
  customSlug?: string;
  idempotencyKey?: string;
}

export interface RemoteSourceOptions {
  remoteUrl?: string;
  shareId?: string;
  filename?: string;
  customSlug?: string;
  password?: string;
  watermark?: string;
  allowComments?: boolean;
  allowData?: boolean;
  idempotencyKey?: string;
  refreshOnly?: boolean;
}

export interface MetadataOptions {
  shareRef: string;
  resourceType?: 'auto' | 'page' | 'file';
  password?: string;
  watermark?: string;
  customSlug?: string;
  allowComments?: boolean;
  allowData?: boolean;
}

export interface ParsedShareReference {
  prefix: string | null;
  shareRef: string | null;
}

type HeaderInput = Headers | Record<string, string> | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseShareReference(
  value: string,
  apiBaseUrl: string = DEFAULT_BASE_URL,
): ParsedShareReference {
  const raw = String(value || '').trim();
  let pathname = raw.split('?')[0]?.split('#')[0] ?? '';

  if (raw.includes('://') || raw.startsWith('//')) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new ShareOneError(400, {
        error_code: 'UNTRUSTED_SHARE_ORIGIN',
        detail: { message: 'The share URL does not belong to a trusted service origin.' },
      });
    }

    const apiOrigin = new URL(apiBaseUrl).origin;
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      (!PUBLIC_ORIGINS.has(parsed.origin) && parsed.origin !== apiOrigin)
    ) {
      throw new ShareOneError(400, {
        error_code: 'UNTRUSTED_SHARE_ORIGIN',
        detail: { message: 'The share URL does not belong to a trusted service origin.' },
      });
    }
    pathname = parsed.pathname;
  }

  const parts = pathname.split('/').filter(Boolean);
  if (VIEW_PREFIXES.has(parts[0] ?? '')) {
    return { prefix: parts[0] ?? null, shareRef: parts[1] || null };
  }
  if (parts[0] === 'api' && parts.includes('shares')) {
    return {
      prefix: null,
      shareRef: parts[parts.indexOf('shares') + 1] || null,
    };
  }
  return { prefix: null, shareRef: parts.at(-1) || null };
}

export function guessMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html',
    '.htm': 'text/html',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.pdf': 'application/pdf',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx':
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.doc': 'application/msword',
    '.docx':
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.zip': 'application/zip',
  };
  return mimeTypes[ext] || 'application/octet-stream';
}

function appendPath(baseUrl: string, apiPath: string): string {
  const trimmedBase = String(baseUrl).replace(/\/+$/, '');
  const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  return `${trimmedBase}${normalizedPath}`;
}

function buildMultipart(
  fields: Record<string, string | undefined>,
  file: { fieldName: string; filename: string; contentType: string; data: Buffer },
): { body: Buffer; contentType: string } {
  const boundary = `----ShareOneBoundary${randomBytes(16).toString('hex')}`;
  const parts: Buffer[] = [];

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    parts.push(Buffer.from(`--${boundary}\r\n`));
    parts.push(Buffer.from(`Content-Disposition: form-data; name="${key}"\r\n\r\n`));
    parts.push(Buffer.from(`${value}\r\n`));
  }

  parts.push(Buffer.from(`--${boundary}\r\n`));
  parts.push(
    Buffer.from(
      `Content-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\n`,
    ),
  );
  parts.push(Buffer.from(`Content-Type: ${file.contentType}\r\n\r\n`));
  parts.push(file.data);
  parts.push(Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));

  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function parseErrorBody(response: Response): Promise<ShareOneJson> {
  const text = await response.text();
  if (!text) {
    return { error_code: `HTTP_${response.status}`, detail: { message: response.statusText } };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) return parsed as ShareOneJson;
    return { detail: { message: text } };
  } catch {
    return { detail: { message: text } };
  }
}

function shouldFallbackToMultipart(error: ShareOneError): boolean {
  const detail = JSON.stringify(error.body);
  return (
    error.status === 400 && detail.includes('Direct upload is only supported')
  );
}

function shouldRetryMetadataAsFile(error: ShareOneError): boolean {
  if (error.status === 404) return true;
  if (error.status !== 400) return false;
  const text = JSON.stringify(error.body);
  return /only for HTML\/Markdown|Use \/api\/v1\/files|HTML\/Markdown pages/i.test(
    text,
  );
}

function endpointForPrefix(prefix: string | null, shareRef: string): string | null {
  const encoded = encodeURIComponent(shareRef);
  if (prefix === 's' || prefix === 'md') return `/api/v1/pages/${encoded}`;
  if (prefix === 'pdf' || prefix === 'ppt' || prefix === 'word') {
    return `/api/v1/files/${encoded}`;
  }
  return null;
}

export class ShareOneClient {
  readonly apiKey: string;
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ShareOneClientOptions) {
    if (!options.apiKey) {
      throw new Error('SHAREONE_API_KEY is required');
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || fetch;
  }

  private authHeaders(extra?: HeaderInput): Headers {
    const headers = new Headers(extra);
    headers.set('X-API-Key', this.apiKey);
    return headers;
  }

  async requestJson(
    apiPath: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
    } = {},
  ): Promise<ShareOneJson> {
    const method = (init.method || 'GET').toUpperCase();
    const headers = this.authHeaders(init.headers);
    if (init.body != null && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await this.fetchImpl(appendPath(this.baseUrl, apiPath), {
      method,
      headers,
      body: init.body ?? undefined,
    });

    if (!response.ok) {
      throw new ShareOneError(response.status, await parseErrorBody(response));
    }

    if (response.status === 204) return {};
    const text = await response.text();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isRecord(parsed)) return parsed as ShareOneJson;
      return { value: parsed as JsonValue };
    } catch {
      throw new ShareOneError(response.status, {
        error_code: 'INVALID_RESPONSE',
        detail: { message: 'Response was not JSON' },
      });
    }
  }

  private async requestRaw(
    url: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
      auth?: boolean;
    },
  ): Promise<Response> {
    const headers = init.auth === false ? new Headers(init.headers) : this.authHeaders(init.headers);
    const response = await this.fetchImpl(url, {
      method: init.method || 'GET',
      headers,
      body: init.body ?? undefined,
    });
    if (!response.ok) {
      throw new ShareOneError(response.status, await parseErrorBody(response));
    }
    return response;
  }

  assertPageSize(content: string): void {
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_PAGE_BYTES) {
      throw new ShareOneError(413, {
        error_code: 'PAYLOAD_TOO_LARGE',
        detail: {
          message: `Page content exceeds ${MAX_PAGE_BYTES} UTF-8 bytes`,
          bytes,
        },
      });
    }
  }

  async submitPage(content: string, options: PageOptions = {}): Promise<ShareOneJson> {
    this.assertPageSize(content);

    const filename =
      options.filename ||
      (options.shareId ? undefined : 'page.html');

    const payload: ShareOneJson = {
      html_content: content,
    };
    if (filename) payload.filename = filename;
    if (options.password !== undefined) payload.password = options.password;
    if (options.watermark !== undefined) payload.watermark = options.watermark;
    if (options.customSlug !== undefined) payload.custom_slug = options.customSlug;
    if (options.allowComments !== undefined) {
      payload.allow_comments = options.allowComments;
    } else if (!options.shareId) {
      payload.allow_comments = false;
    }
    if (options.allowData !== undefined) payload.allow_data = options.allowData;
    if (options.unbindRemote) payload.remote_url = '';

    const shareId = options.shareId;
    const apiPath = shareId
      ? `/api/v1/pages/${encodeURIComponent(shareId)}`
      : '/api/v1/pages';
    const method = shareId ? 'PUT' : 'POST';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (!shareId && options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    return this.requestJson(apiPath, {
      method,
      headers,
      body: JSON.stringify(payload),
    });
  }

  async submitRemoteSource(options: RemoteSourceOptions): Promise<ShareOneJson> {
    if (options.refreshOnly) {
      if (!options.shareId) {
        throw new ShareOneError(400, {
          error_code: 'BAD_REQUEST',
          detail: { message: 'refresh_only requires share_id' },
        });
      }
      return this.refreshRemote(options.shareId);
    }

    if (!options.remoteUrl) {
      throw new ShareOneError(400, {
        error_code: 'BAD_REQUEST',
        detail: { message: 'remote_url is required unless refresh_only is true' },
      });
    }

    const payload: ShareOneJson = { remote_url: options.remoteUrl };
    if (options.filename) payload.filename = options.filename;
    if (options.password !== undefined) payload.password = options.password;
    if (options.watermark !== undefined) payload.watermark = options.watermark;
    if (options.customSlug !== undefined) payload.custom_slug = options.customSlug;
    if (options.allowComments !== undefined) {
      payload.allow_comments = options.allowComments;
    } else if (!options.shareId) {
      payload.allow_comments = false;
    }
    if (options.allowData !== undefined) payload.allow_data = options.allowData;

    const shareId = options.shareId;
    const apiPath = shareId
      ? `/api/v1/pages/${encodeURIComponent(shareId)}`
      : '/api/v1/pages';
    const method = shareId ? 'PUT' : 'POST';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (!shareId && options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    return this.requestJson(apiPath, {
      method,
      headers,
      body: JSON.stringify(payload),
    });
  }

  async refreshRemote(shareRef: string): Promise<ShareOneJson> {
    const parsed = parseShareReference(shareRef, this.baseUrl);
    const ref = parsed.shareRef || shareRef;
    return this.requestJson(`/api/v1/pages/${encodeURIComponent(ref)}/refresh`, {
      method: 'POST',
    });
  }

  async submitBinary(
    data: Buffer,
    options: BinaryOptions,
  ): Promise<ShareOneJson> {
    const filename = options.filename;
    const contentType = options.contentType || guessMimeType(filename);

    if (options.idempotencyKey) {
      return this.uploadMultipart(data, filename, contentType, options);
    }

    try {
      const credential = await this.requestJson('/api/v1/files/credential', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename,
          content_type: contentType,
          ...(options.customSlug ? { custom_slug: options.customSlug } : {}),
        }),
      });

      const uploadType = String(credential.upload_type || '');
      const uploadUrl = String(credential.upload_url || '');
      if (!uploadUrl) {
        throw new ShareOneError(500, {
          error_code: 'INVALID_RESPONSE',
          detail: { message: 'credential response missing upload_url' },
        });
      }

      if (uploadType === 'azure') {
        await this.requestRaw(uploadUrl, {
          method: 'PUT',
          auth: false,
          headers: {
            'x-ms-blob-type': 'BlockBlob',
            'Content-Type': contentType,
            'Content-Length': String(data.length),
          },
          body: data,
        });
      } else {
        const fields: Record<string, string> = {};
        if (isRecord(credential.upload_fields)) {
          for (const [key, value] of Object.entries(credential.upload_fields)) {
            if (value !== undefined && value !== null) fields[key] = String(value);
          }
        }
        const multipart = buildMultipart(fields, {
          fieldName: 'file',
          filename,
          contentType,
          data,
        });
        await this.requestRaw(uploadUrl, {
          method: 'POST',
          auth: false,
          headers: {
            'Content-Type': multipart.contentType,
            'Content-Length': String(multipart.body.length),
          },
          body: multipart.body,
        });
      }

      const confirmPayload: ShareOneJson = {
        share_id: credential.share_id,
        filename,
        content_type: contentType,
      };
      if (options.password !== undefined) confirmPayload.password = options.password;
      if (options.watermark !== undefined) confirmPayload.watermark = options.watermark;
      if (options.customSlug !== undefined) confirmPayload.custom_slug = options.customSlug;

      const confirmed = await this.requestJson('/api/v1/files/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(confirmPayload),
      });
      return {
        ...confirmed,
        upload_mode: 'direct',
        ...(uploadType ? { upload_type: uploadType } : {}),
      };
    } catch (error) {
      if (error instanceof ShareOneError && shouldFallbackToMultipart(error)) {
        return this.uploadMultipart(data, filename, contentType, options);
      }
      throw error;
    }
  }

  private async uploadMultipart(
    data: Buffer,
    filename: string,
    contentType: string,
    options: BinaryOptions,
  ): Promise<ShareOneJson> {
    const fields: Record<string, string | undefined> = {
      password: options.password,
      watermark: options.watermark,
      custom_slug: options.customSlug,
    };
    const multipart = buildMultipart(fields, {
      fieldName: 'file',
      filename,
      contentType,
      data,
    });
    const headers: Record<string, string> = {
      'Content-Type': multipart.contentType,
      'Content-Length': String(multipart.body.length),
    };
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    const uploaded = await this.requestJson('/api/v1/files', {
      method: 'POST',
      headers,
      body: multipart.body,
    });
    return {
      ...uploaded,
      upload_mode: 'multipart',
    };
  }

  async updateMetadata(options: MetadataOptions): Promise<ShareOneJson> {
    const parsed = parseShareReference(options.shareRef, this.baseUrl);
    const shareRef = parsed.shareRef;
    if (!shareRef) {
      throw new ShareOneError(400, {
        error_code: 'MISSING_SHARE_REF',
        detail: { message: 'share_ref is required' },
      });
    }

    const payload: ShareOneJson = {};
    if (options.password !== undefined) payload.password = options.password;
    if (options.watermark !== undefined) payload.watermark = options.watermark;
    if (options.customSlug !== undefined) payload.custom_slug = options.customSlug;
    if (options.allowComments !== undefined) payload.allow_comments = options.allowComments;
    if (options.allowData !== undefined) payload.allow_data = options.allowData;

    if (Object.keys(payload).length === 0) {
      throw new ShareOneError(400, {
        error_code: 'NO_SETTINGS_PROVIDED',
        detail: {
          message:
            'Provide at least one of password, watermark, custom_slug, allow_comments, allow_data',
        },
      });
    }

    const resourceType = options.resourceType || 'auto';
    const pagePath = `/api/v1/pages/${encodeURIComponent(shareRef)}`;
    const filePath = `/api/v1/files/${encodeURIComponent(shareRef)}`;
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };

    if (resourceType === 'page') {
      return this.requestJson(pagePath, { method: 'PUT', headers, body });
    }
    if (resourceType === 'file') {
      return this.requestJson(filePath, { method: 'PUT', headers, body });
    }

    // File-ish URL prefixes go straight to /files. Page-ish or bare refs try
    // /pages first, then fall back on 404 or the skill's 400 HTML/Markdown hint.
    const fileOnly = endpointForPrefix(parsed.prefix, shareRef);
    if (fileOnly && fileOnly.startsWith('/api/v1/files/')) {
      return this.requestJson(fileOnly, { method: 'PUT', headers, body });
    }

    try {
      return await this.requestJson(pagePath, { method: 'PUT', headers, body });
    } catch (error) {
      if (error instanceof ShareOneError && shouldRetryMetadataAsFile(error)) {
        return this.requestJson(filePath, { method: 'PUT', headers, body });
      }
      throw error;
    }
  }
}

export async function loadBinaryInput(input: {
  base64_content?: string;
  file_path?: string;
}): Promise<Buffer> {
  if (input.base64_content && input.file_path) {
    throw new ShareOneError(400, {
      error_code: 'BAD_REQUEST',
      detail: { message: 'Provide exactly one of base64_content or file_path' },
    });
  }
  if (input.base64_content) {
    return Buffer.from(input.base64_content, 'base64');
  }
  if (input.file_path) {
    return readFile(input.file_path);
  }
  throw new ShareOneError(400, {
    error_code: 'BAD_REQUEST',
    detail: { message: 'base64_content or file_path is required' },
  });
}

export function contentHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
