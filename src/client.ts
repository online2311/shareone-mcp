import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_BASE_URL = 'https://s.shareone.vip';
export const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const PUBLIC_ORIGINS = new Set([
  'https://shareone.app',
  'https://shareone.vip',
  'https://s.shareone.vip',
]);

const WORD_SOURCE_HOSTS = new Set([
  's.shareone.vip',
  'shareone.vip',
  'shareone.app',
]);

const VIEW_PREFIXES = new Set(['s', 'md', 'pdf', 'ppt', 'word', 'file']);
const AUTH_HEADER_NAMES = new Set(['x-api-key', 'authorization', 'cookie']);

export const COMMENT_FILTERS = [
  'all',
  'unresolved',
  'open',
  'in_progress',
  'resolved',
  'dismissed',
] as const;
export type CommentFilter = (typeof COMMENT_FILTERS)[number];

export const COMMENT_STATUSES = [
  'open',
  'in_progress',
  'resolved',
  'dismissed',
] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

export const AGENT_REPLY_STATES = [
  'resolved-agree',
  'open-disagree',
  'open-need-input',
] as const;
export type AgentReplyState = (typeof AGENT_REPLY_STATES)[number];

export const VIEWER_SCOPES = ['link', 'owner_and_collaborators'] as const;
export type ViewerScope = (typeof VIEWER_SCOPES)[number];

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
  readonly retryAfter?: string;

  constructor(
    status: number,
    body: ShareOneJson,
    message?: string,
    retryAfter?: string,
  ) {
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
    this.retryAfter = retryAfter;
  }

  toJSON(): ShareOneJson {
    return {
      status: this.status,
      ...(this.errorCode ? { error_code: this.errorCode } : {}),
      ...(this.retryAfter ? { retry_after: this.retryAfter } : {}),
      ...this.body,
    };
  }
}

export interface ShareOneClientOptions {
  apiKey?: string;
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
  viewerScope?: ViewerScope;
  idempotencyKey?: string;
  remoteUrl?: string;
  unbindRemote?: boolean;
  apiKey?: string;
}

export interface BinaryOptions {
  filename: string;
  contentType?: string;
  password?: string;
  watermark?: string;
  customSlug?: string;
  idempotencyKey?: string;
  apiKey?: string;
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
  viewerScope?: ViewerScope;
  idempotencyKey?: string;
  refreshOnly?: boolean;
  apiKey?: string;
}

export interface MetadataOptions {
  shareRef: string;
  resourceType?: 'auto' | 'page' | 'file';
  password?: string;
  watermark?: string;
  customSlug?: string;
  allowComments?: boolean;
  allowData?: boolean;
  viewerScope?: ViewerScope;
  apiKey?: string;
}

export interface DownloadShareOptions {
  shareRef: string;
  password?: string;
  publicOnly?: boolean;
  apiKey?: string;
}

export interface DownloadShareResult {
  shareRef: string;
  data: Buffer;
  bytes: number;
  sha256: string;
  filename: string | null;
  contentType: string;
  remoteSourceUrl: string | null;
  downloadMode: 'owner' | 'public';
}

export interface WordShareOptions {
  shareRef: string;
  remoteUrl?: string;
  data?: Buffer;
  extension?: '.doc' | '.docx';
  apiKey?: string;
}

export interface ListCommentsOptions {
  status?: CommentFilter;
  includeHighlighterData?: boolean;
  publicOnly?: boolean;
  apiKey?: string;
}

export interface ReplyCommentOptions {
  shareRef: string;
  commentId: string;
  content: string;
  state: AgentReplyState;
  idempotencyKey?: string;
  apiKey?: string;
}

export interface UpdateCommentStatusOptions {
  shareRef: string;
  commentId: string;
  status: CommentStatus;
  note?: string;
  apiKey?: string;
}

export interface ReattachCommentAnchorOptions {
  shareRef: string;
  commentId: string;
  expectedRevision: number;
  replacement: ShareOneJson;
  reason?: string;
  allowObjectChange?: boolean;
  apiKey?: string;
}

export interface ManageCollaboratorsOptions {
  shareRef: string;
  action: 'list' | 'add' | 'remove';
  usernames?: string[];
  apiKey?: string;
}

export interface SubmitContentReviewOptions {
  shareRef: string;
  remoteUrl: string;
  note?: string;
  sourceAgent?: string;
  automaticReview?: boolean;
  filename?: string;
  isPublic?: boolean;
  hasPassword?: boolean;
  requireViewerEmail?: boolean;
  apiKey?: string;
}

export interface WaitContentReviewOptions {
  timeoutSeconds?: number;
  pollSeconds?: number;
  apiKey?: string;
}

export interface NotificationConsumerOptions {
  action: 'register' | 'poll' | 'renew' | 'ack' | 'release';
  consumer: string;
  shareRef?: string;
  start?: 'beginning' | 'now';
  waitSeconds?: number;
  limit?: number;
  allActors?: boolean;
  leaseToken?: string;
  apiKey?: string;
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
        detail: {
          message: 'The share URL does not belong to a trusted service origin.',
        },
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
        detail: {
          message: 'The share URL does not belong to a trusted service origin.',
        },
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

export function parseFilenameFromDisposition(
  disposition: string | null | undefined,
): string | null {
  if (!disposition) return null;
  const utf8Match = /filename\*=utf-8''([^;]+)/i.exec(disposition);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // Fall through to plain filename parsing.
    }
  }
  const quotedMatch = /filename="([^"]+)"/i.exec(disposition);
  if (quotedMatch?.[1]) return quotedMatch[1].trim();
  const plainMatch = /filename=([^;\s]+)/i.exec(disposition);
  return plainMatch?.[1] ? plainMatch[1].trim() : null;
}

export function guessMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html',
    '.htm': 'text/html',
    '.md': 'text/markdown',
    '.markdown': 'text/markdown',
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
  file: {
    fieldName: string;
    filename: string;
    contentType: string;
    data: Buffer;
  },
): { body: Buffer; contentType: string } {
  const boundary = `----ShareOneBoundary${randomBytes(16).toString('hex')}`;
  const parts: Buffer[] = [];

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    parts.push(Buffer.from(`--${boundary}\r\n`));
    parts.push(
      Buffer.from(`Content-Disposition: form-data; name="${key}"\r\n\r\n`),
    );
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
    return {
      error_code: `HTTP_${response.status}`,
      detail: { message: response.statusText },
    };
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

function stripAuthHeaders(headers: Headers): Headers {
  const next = new Headers();
  headers.forEach((value, key) => {
    if (!AUTH_HEADER_NAMES.has(key.toLowerCase())) {
      next.set(key, value);
    }
  });
  return next;
}

function projectComment(
  comment: ShareOneJson,
  includeHighlighterData: boolean,
): ShareOneJson {
  const rawReplies = Array.isArray(comment.replies) ? comment.replies : [];
  const projectedReplies = rawReplies
    .filter((item): item is ShareOneJson => isRecord(item))
    .map((item) => projectComment(item, includeHighlighterData));

  const out: ShareOneJson = {};
  for (const [key, value] of Object.entries(comment)) {
    if (!includeHighlighterData && key === 'highlighter_data') continue;
    if (key === 'replies') continue;
    out[key] = value;
  }
  out.reply_count = projectedReplies.length;
  out.replies = projectedReplies;
  return out;
}

function assertValidReviewId(reviewId: string): void {
  if (!/^[A-Za-z0-9-]{1,100}$/.test(reviewId)) {
    throw new ShareOneError(400, {
      error_code: 'BAD_ARGS',
      detail: { message: 'Invalid review ID.' },
    });
  }
}

export class ShareOneClient {
  readonly apiKey: string | undefined;
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ShareOneClientOptions = {}) {
    const trimmed = options.apiKey?.trim();
    this.apiKey = trimmed || undefined;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || fetch;
  }

  resolveApiKey(override?: string): string | undefined {
    const key = (override ?? this.apiKey ?? '').trim();
    return key || undefined;
  }

  requireApiKey(override?: string): string {
    const key = this.resolveApiKey(override);
    if (!key) {
      throw new ShareOneError(401, {
        error_code: 'KEY_NOT_FOUND',
        detail: {
          code: 'KEY_NOT_FOUND',
          message: 'SHAREONE_API_KEY (or tool api_key) is required for this operation',
        },
      });
    }
    return key;
  }

  requireShareRef(input: string): string {
    const parsed = parseShareReference(input, this.baseUrl);
    if (!parsed.shareRef) {
      throw new ShareOneError(400, {
        error_code: 'MISSING_SHARE_REF',
        detail: { message: 'share_ref is required' },
      });
    }
    return parsed.shareRef;
  }

  private authHeaders(
    extra?: HeaderInput,
    options: { auth?: boolean; apiKey?: string } = {},
  ): Headers {
    const headers = new Headers(extra);
    if (options.auth !== false) {
      const key = this.resolveApiKey(options.apiKey);
      if (key) {
        headers.set('X-API-Key', key);
      }
    }
    return headers;
  }

  private async sendRequest(
    url: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
      timeoutMs?: number;
    },
    redirectsLeft = MAX_REDIRECTS,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method || 'GET',
        headers,
        body: init.body ?? undefined,
        redirect: 'manual',
        ...(init.timeoutMs
          ? { signal: AbortSignal.timeout(Math.max(1, Math.ceil(init.timeoutMs))) }
          : {}),
      });
    } catch (error) {
      const errName = error instanceof Error ? error.name : '';
      if (errName === 'TimeoutError' || errName === 'AbortError') {
        throw new ShareOneError(504, {
          error_code: 'ETIMEDOUT',
          detail: { code: 'ETIMEDOUT', message: 'Request timed out' },
        });
      }
      throw error;
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location) {
        await response.body?.cancel().catch(() => {});
        if (redirectsLeft <= 0) {
          throw new ShareOneError(502, {
            error_code: 'TOO_MANY_REDIRECTS',
            detail: { message: 'Maximum redirect count exceeded' },
          });
        }
        const current = new URL(url);
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new ShareOneError(502, {
            error_code: 'INVALID_REDIRECT',
            detail: { message: 'Invalid redirect Location header' },
          });
        }
        const sameOrigin = next.origin === current.origin;
        if (
          !['http:', 'https:'].includes(next.protocol) ||
          (current.protocol === 'https:' && next.protocol !== 'https:') ||
          (!sameOrigin && init.body != null)
        ) {
          throw new ShareOneError(403, {
            error_code: 'UNSAFE_REDIRECT',
            detail: {
              code: 'UNSAFE_REDIRECT',
              message: 'An insecure or unsupported redirect was refused.',
            },
          });
        }
        const nextHeaders = sameOrigin ? headers : stripAuthHeaders(headers);
        return this.sendRequest(
          next.toString(),
          { ...init, headers: nextHeaders },
          redirectsLeft - 1,
        );
      }
    }

    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after') || undefined;
      throw new ShareOneError(
        response.status,
        await parseErrorBody(response),
        undefined,
        retryAfter,
      );
    }

    return response;
  }

  private async requestJsonValue(
    apiPath: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
      auth?: boolean;
      apiKey?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<JsonValue> {
    const method = (init.method || 'GET').toUpperCase();
    const headers = this.authHeaders(init.headers, {
      auth: init.auth,
      apiKey: init.apiKey,
    });
    if (init.body != null && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await this.sendRequest(appendPath(this.baseUrl, apiPath), {
      method,
      headers,
      body: init.body,
      timeoutMs: init.timeoutMs,
    });

    if (response.status === 204) return {};
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text) as JsonValue;
    } catch {
      throw new ShareOneError(response.status, {
        error_code: 'INVALID_RESPONSE',
        detail: { message: 'Response was not JSON' },
      });
    }
  }

  async requestJson(
    apiPath: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
      auth?: boolean;
      apiKey?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<ShareOneJson> {
    const parsed = await this.requestJsonValue(apiPath, init);
    if (isRecord(parsed)) return parsed as ShareOneJson;
    return { value: parsed };
  }

  private async requestRaw(
    url: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
      auth?: boolean;
      apiKey?: string;
      timeoutMs?: number;
    },
  ): Promise<Response> {
    const headers = this.authHeaders(init.headers, {
      auth: init.auth,
      apiKey: init.apiKey,
    });
    return this.sendRequest(url, {
      method: init.method || 'GET',
      headers,
      body: init.body,
      timeoutMs: init.timeoutMs,
    });
  }

  private async requestBuffer(
    apiPath: string,
    init: {
      method?: string;
      headers?: HeaderInput;
      body?: string | Buffer | null;
      auth?: boolean;
      apiKey?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{ status: number; headers: Headers; data: Buffer }> {
    const response = await this.requestRaw(
      appendPath(this.baseUrl, apiPath),
      init,
    );
    const data = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      headers: response.headers,
      data,
    };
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

  async submitPage(
    content: string,
    options: PageOptions = {},
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    this.assertPageSize(content);

    const filename =
      options.filename || (options.shareId ? undefined : 'page.html');

    const payload: ShareOneJson = {
      html_content: content,
    };
    if (filename) payload.filename = filename;
    if (options.password !== undefined) payload.password = options.password;
    if (options.watermark !== undefined) payload.watermark = options.watermark;
    if (options.customSlug !== undefined) {
      payload.custom_slug = options.customSlug;
    }
    if (options.allowComments !== undefined) {
      payload.allow_comments = options.allowComments;
    } else if (!options.shareId) {
      payload.allow_comments = false;
    }
    if (options.allowData !== undefined) payload.allow_data = options.allowData;
    if (options.viewerScope !== undefined) {
      payload.viewer_scope = options.viewerScope;
    }
    if (options.unbindRemote) payload.remote_url = '';

    const shareId = options.shareId
      ? parseShareReference(options.shareId, this.baseUrl).shareRef ||
        options.shareId
      : undefined;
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
      apiKey,
    });
  }

  async submitRemoteSource(
    options: RemoteSourceOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    if (options.refreshOnly) {
      if (!options.shareId) {
        throw new ShareOneError(400, {
          error_code: 'BAD_REQUEST',
          detail: { message: 'refresh_only requires share_id' },
        });
      }
      return this.refreshRemote(options.shareId, { apiKey });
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
    if (options.customSlug !== undefined) {
      payload.custom_slug = options.customSlug;
    }
    if (options.allowComments !== undefined) {
      payload.allow_comments = options.allowComments;
    } else if (!options.shareId) {
      payload.allow_comments = false;
    }
    if (options.allowData !== undefined) payload.allow_data = options.allowData;
    if (options.viewerScope !== undefined) {
      payload.viewer_scope = options.viewerScope;
    }

    const shareId = options.shareId
      ? parseShareReference(options.shareId, this.baseUrl).shareRef ||
        options.shareId
      : undefined;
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
      apiKey,
    });
  }

  async refreshRemote(
    shareRef: string,
    options: { apiKey?: string } = {},
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const ref = this.requireShareRef(shareRef);
    const result = await this.requestJson(
      `/api/v1/pages/${encodeURIComponent(ref)}/refresh`,
      {
        method: 'POST',
        apiKey,
      },
    );
    if (
      result.remote_fetch_status === 'error' ||
      result.remote_fetch_status === 'busy' ||
      Boolean(result.remote_last_error)
    ) {
      const code =
        (typeof result.remote_error_code === 'string' &&
          result.remote_error_code) ||
        (result.remote_fetch_status === 'busy'
          ? 'REMOTE_SOURCE_BUSY'
          : 'REMOTE_SOURCE_UNAVAILABLE');
      const status = result.remote_fetch_status === 'busy' ? 409 : 502;
      throw new ShareOneError(status, {
        ...result,
        error_code: code,
        detail: {
          code,
          message: String(
            result.remote_last_error ||
              'The source was not refreshed; the accepted cache remains unchanged.',
          ),
        },
      });
    }
    return result;
  }

  async submitBinary(
    data: Buffer,
    options: BinaryOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const filename = options.filename;
    const contentType = options.contentType || guessMimeType(filename);

    if (options.idempotencyKey) {
      return this.uploadMultipart(data, filename, contentType, options, apiKey);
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
        apiKey,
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
            if (value !== undefined && value !== null) {
              fields[key] = String(value);
            }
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
      if (options.password !== undefined) {
        confirmPayload.password = options.password;
      }
      if (options.watermark !== undefined) {
        confirmPayload.watermark = options.watermark;
      }
      if (options.customSlug !== undefined) {
        confirmPayload.custom_slug = options.customSlug;
      }

      const confirmed = await this.requestJson('/api/v1/files/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(confirmPayload),
        apiKey,
      });
      return {
        ...confirmed,
        upload_mode: 'direct',
        ...(uploadType ? { upload_type: uploadType } : {}),
      };
    } catch (error) {
      if (error instanceof ShareOneError && shouldFallbackToMultipart(error)) {
        return this.uploadMultipart(data, filename, contentType, options, apiKey);
      }
      throw error;
    }
  }

  private async uploadMultipart(
    data: Buffer,
    filename: string,
    contentType: string,
    options: BinaryOptions,
    apiKey: string,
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
      apiKey,
    });
    return {
      ...uploaded,
      upload_mode: 'multipart',
    };
  }

  async updateMetadata(options: MetadataOptions): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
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
    if (options.customSlug !== undefined) {
      payload.custom_slug = options.customSlug;
    }
    if (options.allowComments !== undefined) {
      payload.allow_comments = options.allowComments;
    }
    if (options.allowData !== undefined) payload.allow_data = options.allowData;
    if (options.viewerScope !== undefined) {
      payload.viewer_scope = options.viewerScope;
    }

    if (Object.keys(payload).length === 0) {
      throw new ShareOneError(400, {
        error_code: 'NO_SETTINGS_PROVIDED',
        detail: {
          message:
            'Provide at least one of password, watermark, custom_slug, allow_comments, allow_data, viewer_scope',
        },
      });
    }

    const resourceType = options.resourceType || 'auto';
    const pagePath = `/api/v1/pages/${encodeURIComponent(shareRef)}`;
    const filePath = `/api/v1/files/${encodeURIComponent(shareRef)}`;
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };

    if (resourceType === 'page') {
      return this.requestJson(pagePath, { method: 'PUT', headers, body, apiKey });
    }
    if (resourceType === 'file') {
      return this.requestJson(filePath, { method: 'PUT', headers, body, apiKey });
    }

    const fileOnly = endpointForPrefix(parsed.prefix, shareRef);
    if (fileOnly && fileOnly.startsWith('/api/v1/files/')) {
      return this.requestJson(fileOnly, { method: 'PUT', headers, body, apiKey });
    }

    try {
      return await this.requestJson(pagePath, {
        method: 'PUT',
        headers,
        body,
        apiKey,
      });
    } catch (error) {
      if (error instanceof ShareOneError && shouldRetryMetadataAsFile(error)) {
        return this.requestJson(filePath, {
          method: 'PUT',
          headers,
          body,
          apiKey,
        });
      }
      throw error;
    }
  }

  async downloadShare(
    options: DownloadShareOptions,
  ): Promise<DownloadShareResult> {
    const shareRef = this.requireShareRef(options.shareRef);
    const key = options.publicOnly ? undefined : this.resolveApiKey(options.apiKey);

    let result: { status: number; headers: Headers; data: Buffer } | null = null;
    let downloadMode: 'owner' | 'public' = 'public';

    if (key) {
      try {
        result = await this.requestBuffer(
          `/api/v1/shares/${encodeURIComponent(shareRef)}/download`,
          {
            method: 'GET',
            auth: true,
            apiKey: key,
          },
        );
        downloadMode = 'owner';
      } catch (error) {
        if (
          !(error instanceof ShareOneError) ||
          ![401, 403, 404].includes(error.status)
        ) {
          throw error;
        }
      }
    }

    if (!result) {
      const rawRef = options.shareRef.trim();
      if (options.password !== undefined) {
        result = await this.requestBuffer('/api/v1/public-download', {
          method: 'POST',
          auth: false,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref: rawRef, password: options.password }),
        });
      } else {
        result = await this.requestBuffer(
          `/api/v1/public-download?ref=${encodeURIComponent(rawRef)}`,
          {
            method: 'GET',
            auth: false,
          },
        );
      }
      downloadMode = 'public';
    }

    const filename = parseFilenameFromDisposition(
      result.headers.get('content-disposition'),
    );
    const contentType =
      result.headers.get('x-shareone-content-type') ||
      result.headers.get('content-type') ||
      'application/octet-stream';
    const remoteSourceUrl = result.headers.get('x-remote-source-url') || null;

    return {
      shareRef,
      data: result.data,
      bytes: result.data.length,
      sha256: contentHash(result.data),
      filename,
      contentType,
      remoteSourceUrl,
      downloadMode,
    };
  }

  async deleteShare(
    shareRefInput: string,
    options: { apiKey?: string } = {},
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(shareRefInput);
    const res = await this.requestJson(
      `/api/v1/pages/${encodeURIComponent(shareRef)}`,
      {
        method: 'DELETE',
        apiKey,
      },
    );
    const cascaded = Array.isArray(res.cascaded_pointers)
      ? res.cascaded_pointers
      : [];
    return {
      share_id: shareRef,
      deleted: true,
      cascaded_pointers: cascaded,
      pointers_invalidated_count: cascaded.length,
      ...res,
    };
  }

  async updateWordShare(options: WordShareOptions): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const parsed = parseShareReference(options.shareRef, this.baseUrl);
    if (!parsed.shareRef || (parsed.prefix && parsed.prefix !== 'word')) {
      throw new ShareOneError(400, {
        error_code: 'BAD_ARGS',
        detail: { message: 'Provide a Word share URL or ID.' },
      });
    }
    if ((options.remoteUrl !== undefined) === (options.data !== undefined)) {
      throw new ShareOneError(400, {
        error_code: 'BAD_ARGS',
        detail: {
          message: 'Provide exactly one of remote_url or replacement file data.',
        },
      });
    }

    const basePath = `/api/v1/files/${encodeURIComponent(parsed.shareRef)}`;
    let result: ShareOneJson;

    if (options.remoteUrl !== undefined) {
      let source: URL;
      try {
        source = new URL(options.remoteUrl);
      } catch {
        throw new ShareOneError(400, {
          error_code: 'BAD_ARGS',
          detail: { message: 'Provide a ShareOne Word source URL.' },
        });
      }
      const apiParsed = new URL(this.baseUrl);
      const trustedHost =
        WORD_SOURCE_HOSTS.has(source.hostname) ||
        (apiParsed.protocol === 'https:' &&
          source.hostname === apiParsed.hostname);
      if (
        source.protocol !== 'https:' ||
        !trustedHost ||
        source.username ||
        source.password ||
        !/^\/word\/[^/]+$/.test(source.pathname) ||
        source.search ||
        source.hash
      ) {
        throw new ShareOneError(400, {
          error_code: 'BAD_ARGS',
          detail: {
            message:
              'Provide an HTTPS ShareOne Word source URL (/word/<id>) without credentials or query parameters.',
          },
        });
      }
      result = await this.requestJson(basePath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remote_url: source.href }),
        apiKey,
      });
    } else {
      const ext = options.extension;
      const data = options.data!;
      if (
        (ext !== '.doc' && ext !== '.docx') ||
        data.length === 0 ||
        data.length > MAX_PAGE_BYTES
      ) {
        throw new ShareOneError(400, {
          error_code: 'BAD_ARGS',
          detail: {
            message:
              'Replacement must be a nonempty .doc or .docx file of at most 16 MiB.',
          },
        });
      }
      const multipart = buildMultipart(
        {},
        {
          fieldName: 'file',
          filename: `replacement${ext}`,
          contentType: guessMimeType(`replacement${ext}`),
          data,
        },
      );
      result = await this.requestJson(`${basePath}/content`, {
        method: 'PUT',
        headers: {
          'Content-Type': multipart.contentType,
          'Content-Length': String(multipart.body.length),
        },
        body: multipart.body,
        apiKey,
      });
    }

    if (!result.share_id || !result.share_url) {
      throw new ShareOneError(502, {
        error_code: 'INVALID_RESPONSE',
        detail: { message: 'Word update did not return a confirmed share.' },
      });
    }

    return {
      ...result,
      ...(options.data
        ? {
            bytes: options.data.length,
            content_sha256: contentHash(options.data),
          }
        : {}),
    };
  }

  async listComments(
    shareRefInput: string,
    options: ListCommentsOptions = {},
  ): Promise<ShareOneJson> {
    const shareRef = this.requireShareRef(shareRefInput);
    const status = options.status || 'all';
    const includeHighlighter = Boolean(options.includeHighlighterData);
    const auth = !options.publicOnly && Boolean(this.resolveApiKey(options.apiKey));

    const rows = await this.requestJsonValue(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments?status=${encodeURIComponent(status)}`,
      {
        method: 'GET',
        auth,
        apiKey: options.apiKey,
      },
    );
    if (!Array.isArray(rows)) {
      throw new ShareOneError(502, {
        error_code: 'INVALID_RESPONSE',
        detail: { message: 'Expected a comment array.' },
      });
    }

    const comments = rows
      .filter((item): item is ShareOneJson => isRecord(item))
      .map((item) => projectComment(item, includeHighlighter));

    return {
      share: shareRef,
      status,
      count: comments.length,
      comments,
    };
  }

  async getCommentsSummary(
    shareRefInput: string,
    options: { publicOnly?: boolean; apiKey?: string } = {},
  ): Promise<ShareOneJson> {
    const shareRef = this.requireShareRef(shareRefInput);
    const auth = !options.publicOnly && Boolean(this.resolveApiKey(options.apiKey));
    return this.requestJson(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments/summary`,
      {
        method: 'GET',
        auth,
        apiKey: options.apiKey,
      },
    );
  }

  async getCommentChanges(
    shareRefInput: string,
    options: {
      cursor?: string;
      limit?: number;
      publicOnly?: boolean;
      apiKey?: string;
    } = {},
  ): Promise<ShareOneJson> {
    const shareRef = this.requireShareRef(shareRefInput);
    const auth = !options.publicOnly && Boolean(this.resolveApiKey(options.apiKey));
    const params = new URLSearchParams();
    if (options.cursor !== undefined) params.set('cursor', options.cursor);
    if (options.limit !== undefined) {
      if (
        !Number.isInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > 200
      ) {
        throw new ShareOneError(400, {
          error_code: 'BAD_ARGS',
          detail: { message: 'limit must be an integer between 1 and 200' },
        });
      }
      params.set('limit', String(options.limit));
    }
    const qs = params.toString();
    return this.requestJson(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments/changes${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        auth,
        apiKey: options.apiKey,
      },
    );
  }

  async getCommentAnchorBindings(
    shareRefInput: string,
    commentId: string,
    options: { publicOnly?: boolean; apiKey?: string } = {},
  ): Promise<ShareOneJson> {
    const shareRef = this.requireShareRef(shareRefInput);
    const auth = !options.publicOnly && Boolean(this.resolveApiKey(options.apiKey));
    const raw = await this.requestJsonValue(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments/${encodeURIComponent(commentId)}/anchor-bindings`,
      {
        method: 'GET',
        auth,
        apiKey: options.apiKey,
      },
    );
    if (Array.isArray(raw)) {
      return {
        share: shareRef,
        comment_id: commentId,
        bindings: raw,
      };
    }
    if (isRecord(raw)) return raw as ShareOneJson;
    return { value: raw };
  }

  async replyComment(options: ReplyCommentOptions): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(options.shareRef);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    return this.requestJson(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          parent_id: options.commentId,
          content: options.content,
          author_role: 'agent',
          state: options.state,
        }),
        apiKey,
      },
    );
  }

  async updateCommentStatus(
    options: UpdateCommentStatusOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(options.shareRef);
    const payload: ShareOneJson = { status: options.status };
    if (options.note !== undefined) payload.note = options.note;
    return this.requestJson(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments/${encodeURIComponent(options.commentId)}/status`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        apiKey,
      },
    );
  }

  async deleteComment(
    shareRefInput: string,
    commentId: string,
    options: { apiKey?: string } = {},
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(shareRefInput);
    const res = await this.requestJson(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments/${encodeURIComponent(commentId)}`,
      {
        method: 'DELETE',
        apiKey,
      },
    );
    return {
      deleted: true,
      share: shareRef,
      comment_id: commentId,
      ...res,
    };
  }

  async reattachCommentAnchor(
    options: ReattachCommentAnchorOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(options.shareRef);
    const payload: ShareOneJson = {
      expected_revision: options.expectedRevision,
      replacement: options.replacement,
      allow_object_change: options.allowObjectChange ?? false,
    };
    if (options.reason !== undefined) payload.reason = options.reason;
    return this.requestJson(
      `/api/v1/shares/${encodeURIComponent(shareRef)}/comments/${encodeURIComponent(options.commentId)}/anchor-bindings`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        apiKey,
      },
    );
  }

  async manageCollaborators(
    options: ManageCollaboratorsOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(options.shareRef);
    const apiPath = `/api/v1/shares/${encodeURIComponent(shareRef)}/collaborators`;

    if (options.action === 'list') {
      const raw = await this.requestJsonValue(apiPath, {
        method: 'GET',
        apiKey,
      });
      if (Array.isArray(raw)) {
        return { share: shareRef, collaborators: raw };
      }
      if (isRecord(raw)) return raw as ShareOneJson;
      return { value: raw };
    }

    const usernames = (options.usernames || [])
      .map((name) => name.trim())
      .filter(Boolean);
    if (usernames.length === 0) {
      throw new ShareOneError(400, {
        error_code: 'MISSING_USERNAMES',
        detail: { message: `usernames is required for action ${options.action}` },
      });
    }

    const payload: ShareOneJson =
      options.action === 'add'
        ? { add_collaborators: usernames }
        : { remove_collaborators: usernames };

    return this.requestJson(apiPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      apiKey,
    });
  }

  async submitContentReview(
    options: SubmitContentReviewOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const shareRef = this.requireShareRef(options.shareRef);
    const payload: ShareOneJson = {
      remote_url: options.remoteUrl,
      automatic_review: options.automaticReview ?? true,
    };
    if (options.note !== undefined) payload.note = options.note;
    if (options.sourceAgent !== undefined) {
      payload.source_agent = options.sourceAgent;
    }
    if (options.filename !== undefined) payload.filename = options.filename;
    if (options.isPublic !== undefined) payload.is_public = options.isPublic;
    if (options.hasPassword !== undefined) {
      payload.has_password = options.hasPassword;
    }
    if (options.requireViewerEmail !== undefined) {
      payload.require_viewer_email = options.requireViewerEmail;
    }

    return this.requestJson(
      `/api/v1/pages/${encodeURIComponent(shareRef)}/content-reviews`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        apiKey,
      },
    );
  }

  async getContentReview(
    reviewId: string,
    options: { apiKey?: string; timeoutMs?: number } = {},
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    assertValidReviewId(reviewId);
    return this.requestJson(
      `/api/v1/content-reviews/${encodeURIComponent(reviewId)}`,
      {
        method: 'GET',
        apiKey,
        timeoutMs: options.timeoutMs,
      },
    );
  }

  async waitContentReview(
    reviewId: string,
    options: WaitContentReviewOptions = {},
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    assertValidReviewId(reviewId);

    const timeoutSeconds = options.timeoutSeconds ?? 30;
    const pollSeconds = options.pollSeconds ?? 3;
    if (
      !Number.isFinite(timeoutSeconds) ||
      timeoutSeconds <= 0 ||
      timeoutSeconds > 300
    ) {
      throw new ShareOneError(400, {
        error_code: 'BAD_ARGS',
        detail: { message: 'timeout_seconds must be > 0 and <= 300.' },
      });
    }
    if (
      !Number.isFinite(pollSeconds) ||
      pollSeconds <= 0 ||
      pollSeconds > 60
    ) {
      throw new ShareOneError(400, {
        error_code: 'BAD_ARGS',
        detail: { message: 'poll_seconds must be > 0 and <= 60.' },
      });
    }

    const budgetMs = timeoutSeconds * 1000;
    const intervalMs = pollSeconds * 1000;
    const deadline = performance.now() + budgetMs;
    let lastReview: ShareOneJson | undefined;

    while (true) {
      if (lastReview && performance.now() >= deadline) {
        return { ...lastReview, wait_timed_out: true };
      }

      const remainingAtRequest = deadline - performance.now();
      let review: ShareOneJson;
      try {
        review = await this.getContentReview(reviewId, {
          apiKey,
          timeoutMs: Math.min(30000, Math.max(1, remainingAtRequest)),
        });
      } catch (error) {
        if (
          !lastReview ||
          !(error instanceof ShareOneError) ||
          error.errorCode !== 'ETIMEDOUT' ||
          remainingAtRequest > 30000
        ) {
          throw error;
        }
        const remaining = deadline - performance.now();
        if (remaining > 0) await sleep(remaining);
        return { ...lastReview, wait_timed_out: true };
      }

      if (review.approved === true) {
        return review;
      }
      if (review.approved === false) {
        throw new ShareOneError(403, {
          error_code: 'CONTENT_REVIEW_DENIED',
          detail: review,
          message: String(review.reviewer_note || 'Review rejected.'),
        });
      }
      if (review.approved !== null) {
        throw new ShareOneError(502, {
          error_code: 'INVALID_RESPONSE',
          detail: {
            message: 'Review response has no authoritative decision.',
          },
        });
      }
      if (review.status !== 'automatic_pending') {
        throw new ShareOneError(409, {
          error_code: 'CONTENT_REVIEW_REQUIRED',
          detail: review,
          hint:
            review.status === 'resubmission_required'
              ? 'Keep the share unchanged. Submit the current source bytes and access scope as a new review; this obsolete candidate cannot approve the changed publication.'
              : 'Keep the share unchanged. Root reviewers can inspect this record in /root-admin; do not retry publication.',
        });
      }

      lastReview = review;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return { ...lastReview, wait_timed_out: true };
      }
      await sleep(Math.min(intervalMs, remaining));
    }
  }

  async downloadContentReview(
    reviewId: string,
    options: { apiKey?: string } = {},
  ): Promise<{ data: Buffer; contentType: string; sha256: string; bytes: number }> {
    const apiKey = this.requireApiKey(options.apiKey);
    assertValidReviewId(reviewId);
    const res = await this.requestBuffer(
      `/api/v1/content-reviews/${encodeURIComponent(reviewId)}/content`,
      {
        method: 'GET',
        apiKey,
      },
    );
    return {
      data: res.data,
      contentType:
        res.headers.get('content-type') || 'application/octet-stream',
      sha256: contentHash(res.data),
      bytes: res.data.length,
    };
  }

  async manageNotificationConsumer(
    options: NotificationConsumerOptions,
  ): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(options.consumer)) {
      throw new ShareOneError(400, {
        error_code: 'BAD_ARGS',
        detail: {
          message:
            'consumer must start with alphanumeric and contain up to 80 [a-zA-Z0-9_.-] chars',
        },
      });
    }

    const root = `/api/v1/agent-consumers/${encodeURIComponent(options.consumer)}`;

    if (options.action === 'register') {
      const shareId = options.shareRef
        ? this.requireShareRef(options.shareRef)
        : null;
      return this.requestJson(root, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          share_id: shareId,
          start: options.start ?? 'beginning',
        }),
        apiKey,
      });
    }

    if (options.action === 'poll') {
      const waitSeconds = options.waitSeconds ?? 0;
      const limit = options.limit ?? 50;
      if (
        !Number.isInteger(waitSeconds) ||
        waitSeconds < 0 ||
        waitSeconds > 25
      ) {
        throw new ShareOneError(400, {
          error_code: 'BAD_ARGS',
          detail: { message: 'wait_seconds must be an integer between 0 and 25' },
        });
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ShareOneError(400, {
          error_code: 'BAD_ARGS',
          detail: { message: 'limit must be an integer between 1 and 100' },
        });
      }
      const batch = await this.requestJson(`${root}/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wait_seconds: waitSeconds, limit }),
        apiKey,
        timeoutMs: Math.max(35000, (waitSeconds + 15) * 1000),
      });
      if (Array.isArray(batch.events) && !options.allActors) {
        const rawCount = batch.events.length;
        const filtered = batch.events.filter(
          (ev) => isRecord(ev) && ev.actor_role === 'visitor',
        );
        return {
          ...batch,
          raw_event_count: rawCount,
          events: filtered,
        };
      }
      return batch;
    }

    if (!options.leaseToken) {
      throw new ShareOneError(400, {
        error_code: 'BAD_ARGS',
        detail: {
          message: `lease_token is required for action ${options.action}`,
        },
      });
    }

    return this.requestJson(`${root}/${options.action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lease_token: options.leaseToken }),
      apiKey,
    });
  }

  async whoami(options: { apiKey?: string } = {}): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const me = await this.requestJson('/api/v1/me', {
      method: 'GET',
      apiKey,
    });
    return {
      valid: true,
      ...me,
    };
  }

  async createGuestKey(): Promise<ShareOneJson> {
    const res = await this.requestJson('/api/v1/agent-guest-key', {
      method: 'POST',
      auth: false,
    });
    if (typeof res.api_key !== 'string' || res.api_key.length === 0) {
      throw new ShareOneError(502, {
        error_code: 'INVALID_RESPONSE',
        detail: {
          message: 'The guest credential response contains no key.',
        },
      });
    }
    return {
      ...res,
      persisted: false,
    };
  }

  async sendBindEmailCode(options: {
    email: string;
    lang?: 'en' | 'zh';
    apiKey?: string;
  }): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    const payload: ShareOneJson = {
      email: options.email,
      api_key: apiKey,
    };
    if (options.lang) payload.lang = options.lang;
    const res = await this.requestJson('/api/v1/auth/email/send-code', {
      method: 'POST',
      auth: false,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return {
      code_sent: true,
      email: options.email,
      ...res,
    };
  }

  async verifyBindEmailCode(options: {
    email: string;
    code: string;
    apiKey?: string;
  }): Promise<ShareOneJson> {
    const apiKey = this.requireApiKey(options.apiKey);
    if (!/^\d{6}$/.test(options.code)) {
      throw new ShareOneError(400, {
        error_code: 'INVALID_CODE_FORMAT',
        detail: { message: 'Code must be exactly 6 digits.' },
      });
    }
    const res = await this.requestJson('/api/v1/auth/email/verify', {
      method: 'POST',
      auth: false,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: options.email,
        code: options.code,
        api_key: apiKey,
      }),
    });
    return {
      bound: true,
      email: options.email,
      ...res,
    };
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
