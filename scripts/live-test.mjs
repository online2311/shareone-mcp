#!/usr/bin/env node
/**
 * Live smoke test for shareone-mcp against a real ShareOne API.
 *
 * Required env:
 *   SHAREONE_API_KEY
 *
 * Optional env:
 *   SHAREONE_BASE_URL   (default https://s.shareone.vip; falls back to https://shareone.app)
 *   MCP_PORT            (default 3210 for this script's HTTP mode)
 *   LIVE_TRANSPORTS     (comma list: stdio,http — default both)
 *   LIVE_KEEP_SHARES=1  skip DELETE cleanup
 *
 * Never logs or writes the API key.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'index.js');

const DEFAULT_BASE = 'https://s.shareone.vip';
const FALLBACK_BASE = 'https://shareone.app';
const MARKER = `live-test-${Date.now()}`;

const results = [];
const createdShares = [];

function redact(value) {
  if (value == null) return value;
  const key = process.env.SHAREONE_API_KEY;
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (key) text = text.split(key).join('***');
  return text;
}

function summarize(data) {
  if (!data || typeof data !== 'object') return redact(data);
  const pick = {};
  for (const k of [
    'share_id',
    'share_url',
    'upload_type',
    'upload_mode',
    'error_code',
    'status',
    'custom_slug',
    'filename',
    'remote_url',
    'settings',
  ]) {
    if (data[k] !== undefined) pick[k] = data[k];
  }
  if (Object.keys(pick).length === 0) {
    return redact(JSON.stringify(data).slice(0, 240));
  }
  return redact(pick);
}

function record(name, ok, detail = {}) {
  const row = { name, ok, ...detail };
  results.push(row);
  const flag = ok ? 'PASS' : 'FAIL';
  console.log(`[${flag}] ${name}${detail.summary ? ` — ${redact(detail.summary)}` : ''}`);
  return ok;
}

function parseToolResult(result) {
  const text =
    Array.isArray(result?.content) && result.content[0]?.type === 'text'
      ? result.content[0].text
      : '';
  let data = result?.structuredContent;
  if (!data && text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  return {
    isError: Boolean(result?.isError),
    data: data || {},
    text,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callTool(client, name, args, { retries = 2 } = {}) {
  let attempt = 0;
  for (;;) {
    const result = await client.callTool({ name, arguments: args });
    const parsed = parseToolResult(result);
    const code = String(parsed.data?.error_code || '');
    if (
      parsed.isError &&
      code === 'RATE_LIMIT_EXCEEDED' &&
      attempt < retries
    ) {
      attempt += 1;
      const waitMs = 1500 * attempt;
      console.log(
        `  retry ${name} after RATE_LIMIT_EXCEEDED (attempt ${attempt}, wait ${waitMs}ms)`,
      );
      await sleep(waitMs);
      continue;
    }
    return parsed;
  }
}

async function probeBaseUrl(apiKey, preferred) {
  const candidates = [];
  if (preferred) candidates.push(preferred.replace(/\/+$/, ''));
  if (!candidates.includes(DEFAULT_BASE)) candidates.push(DEFAULT_BASE);
  if (!candidates.includes(FALLBACK_BASE)) candidates.push(FALLBACK_BASE);

  const tried = [];
  for (const base of candidates) {
    try {
      const res = await fetch(`${base}/api/v1/pages`, {
        method: 'POST',
        headers: {
          'X-API-Key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          html_content: `probe-${MARKER}`,
          filename: 'page.txt',
          allow_comments: false,
        }),
      });
      const body = await res.json().catch(() => ({}));
      tried.push({ base, status: res.status, error_code: body.error_code || null });
      if (res.ok && body.share_id) {
        // cleanup probe page
        await fetch(`${base}/api/v1/pages/${encodeURIComponent(body.share_id)}`, {
          method: 'DELETE',
          headers: { 'X-API-Key': apiKey },
        }).catch(() => {});
        return { baseUrl: base, tried, ok: true };
      }
    } catch (error) {
      tried.push({ base, status: 0, error_code: String(error) });
    }
  }
  return { baseUrl: null, tried, ok: false };
}

function minimalPdf() {
  // Tiny but widely accepted one-page PDF.
  const content = `%PDF-1.1
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 50 150 Td (hi) Tj ET
endstream
endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000214 00000 n 
trailer<< /Size 5 /Root 1 0 R >>
startxref
306
%%EOF
`;
  return Buffer.from(content, 'utf8');
}

function trackShare(data, kind = 'page') {
  if (data?.share_id) {
    createdShares.push({
      share_id: String(data.share_id),
      share_url: data.share_url ? String(data.share_url) : null,
      kind,
      password: null,
    });
  }
}

async function verifyShareReadable(shareUrl, { expectSubstring, password } = {}) {
  if (!shareUrl) return { ok: false, detail: 'missing share_url' };

  // Open HTML page (should 200 after redirects for public shares; password pages land on /password).
  const pageRes = await fetch(shareUrl, { redirect: 'follow' });
  const pageText = await pageRes.text();
  const pageOk = pageRes.ok;

  // Extract public-fetch URL / ref when present.
  const fetchMatch = pageText.match(
    /https?:\/\/[^"'\s]+\/api\/v1\/public-fetch\?ref=([^"'\s&]+)/,
  );
  let ref =
    fetchMatch?.[1] ||
    shareUrl.split('/').filter(Boolean).at(-1)?.replace(/\/password$/, '') ||
    null;

  // Prefer share_id from tracked list when URL slug-only.
  const tracked = createdShares.find((s) => s.share_url === shareUrl);
  if (tracked?.share_id) ref = tracked.share_id;

  const fetchBase = new URL(shareUrl).origin;
  let content = '';
  let contentStatus = 0;

  if (password) {
    const res = await fetch(`${fetchBase}/api/v1/public-fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref, password }),
    });
    contentStatus = res.status;
    content = await res.text();
  } else if (ref) {
    const res = await fetch(
      `${fetchBase}/api/v1/public-fetch?ref=${encodeURIComponent(ref)}`,
    );
    contentStatus = res.status;
    content = await res.text();
  }

  // Binary / SPA pages may not expose text via public-fetch; accept page load + optional marker.
  if (expectSubstring) {
    const found =
      content.includes(expectSubstring) || pageText.includes(expectSubstring);
    return {
      ok: pageOk && found,
      detail: {
        pageStatus: pageRes.status,
        contentStatus,
        found,
        finalUrl: pageRes.url,
      },
    };
  }

  if (password) {
    // Password gate: page should redirect to password UI, and public-fetch with password should succeed.
    const gated = /\/password(?:$|\?)/.test(pageRes.url) || /password/i.test(pageText);
    const unlocked = contentStatus === 200;
    return {
      ok: pageOk && gated && unlocked,
      detail: { pageStatus: pageRes.status, contentStatus, gated, unlocked },
    };
  }

  return {
    ok: pageOk && (contentStatus === 200 || contentStatus === 0 || contentStatus === 415),
    detail: { pageStatus: pageRes.status, contentStatus, finalUrl: pageRes.url },
  };
}

async function deleteShare(baseUrl, apiKey, share) {
  const id = share.share_id;
  // Pages API is the only documented DELETE.
  const res = await fetch(`${baseUrl}/api/v1/pages/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'X-API-Key': apiKey },
  });
  if (res.ok || res.status === 404) {
    return { ok: true, via: 'pages', status: res.status };
  }
  const body = await res.text();
  return { ok: false, via: 'pages', status: res.status, body: body.slice(0, 200) };
}

async function withStdioClient(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST],
    env: {
      MCP_TRANSPORT: 'stdio',
      SHAREONE_API_KEY: env.SHAREONE_API_KEY,
      SHAREONE_BASE_URL: env.SHAREONE_BASE_URL,
    },
    stderr: 'pipe',
    // Allow oversized-payload negative tests (>16 MiB page body) over stdio.
    maxBufferSize: 24 * 1024 * 1024,
  });
  const client = new Client({ name: 'shareone-live-test', version: '0.1.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function withHttpClient(env, port, fn) {
  const child = spawn(process.execPath, [DIST], {
    env: {
      ...process.env,
      MCP_TRANSPORT: 'http',
      MCP_BIND_HOST: '127.0.0.1',
      MCP_PORT: String(port),
      SHAREONE_API_KEY: env.SHAREONE_API_KEY,
      SHAREONE_BASE_URL: env.SHAREONE_BASE_URL,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const ready = await new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) {
          clearInterval(timer);
          resolve(true);
        }
      } catch {
        // keep waiting
      }
      if (Date.now() - started > 15000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 150);
  });

  if (!ready) {
    child.kill('SIGTERM');
    throw new Error(`HTTP server failed to start: ${redact(stderr).slice(0, 400)}`);
  }

  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp`),
  );
  const client = new Client({ name: 'shareone-live-test', version: '0.1.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  }
}

async function runSuite(label, client) {
  const prefix = `${label}`;

  // ---- 1) shareone_submit_data formats ----
  const formats = [
    { format: 'markdown', content: `# ${MARKER}\n\nmarkdown body`, expect: MARKER },
    { format: 'html', content: `<h1>${MARKER}</h1><p>html body</p>`, expect: MARKER },
    { format: 'text', content: `${MARKER}\nplain text body`, expect: MARKER },
    {
      format: 'json',
      content: JSON.stringify({ marker: MARKER, ok: true }),
      expect: MARKER,
    },
  ];

  const formatShares = {};
  for (const item of formats) {
    const created = await callTool(client, 'shareone_submit_data', {
      content: item.content,
      format: item.format,
    });
    const ok =
      !created.isError && Boolean(created.data.share_id) && Boolean(created.data.share_url);
    record(`${prefix}/submit_data/${item.format}/create`, ok, {
      summary: summarize(created.data),
    });
    if (ok) {
      trackShare(created.data, 'page');
      formatShares[item.format] = created.data;
      const readable = await verifyShareReadable(String(created.data.share_url), {
        expectSubstring: item.expect,
      });
      record(`${prefix}/submit_data/${item.format}/http_get`, readable.ok, {
        summary: redact(readable.detail),
      });
    }
  }

  // in-place update: URL must stay the same
  if (formatShares.markdown?.share_id) {
    const beforeUrl = formatShares.markdown.share_url;
    const updated = await callTool(client, 'shareone_submit_data', {
      content: `# ${MARKER}\n\nupdated markdown`,
      format: 'markdown',
      share_id: formatShares.markdown.share_id,
    });
    const urlSame =
      !updated.isError && String(updated.data.share_url || beforeUrl) === String(beforeUrl);
    // Some APIs omit share_url on PUT; then compare share_id identity.
    const ok =
      !updated.isError &&
      (urlSame ||
        (updated.data.share_url == null &&
          String(updated.data.share_id || formatShares.markdown.share_id) ===
            String(formatShares.markdown.share_id)));
    record(`${prefix}/submit_data/markdown/update_inplace`, ok, {
      summary: summarize({
        before_url: beforeUrl,
        after_url: updated.data.share_url || null,
        ...updated.data,
      }),
    });
  }

  // allow_data=true
  {
    const res = await callTool(client, 'shareone_submit_data', {
      content: `${MARKER} allow_data`,
      format: 'text',
      allow_data: true,
    });
    const ok = !res.isError && Boolean(res.data.share_id);
    record(`${prefix}/submit_data/allow_data`, ok, { summary: summarize(res.data) });
    if (ok) trackShare(res.data, 'page');
  }

  // password + watermark
  let passwordShare = null;
  {
    const password = 'live-pass-42';
    const res = await callTool(client, 'shareone_submit_data', {
      content: `${MARKER} password-protected`,
      format: 'markdown',
      password,
      watermark: 'LIVE-WM',
    });
    const ok = !res.isError && Boolean(res.data.share_id);
    record(`${prefix}/submit_data/password_watermark`, ok, {
      summary: summarize(res.data),
    });
    if (ok) {
      trackShare(res.data, 'page');
      createdShares[createdShares.length - 1].password = password;
      passwordShare = { ...res.data, password };
      const readable = await verifyShareReadable(String(res.data.share_url), {
        password,
        expectSubstring: MARKER,
      });
      record(`${prefix}/submit_data/password_watermark/http_get`, readable.ok, {
        summary: redact(readable.detail),
      });
    }
  }

  // idempotency: two creates with same key + same payload → same share_id (replay)
  {
    const idem = `live-idem-${randomUUID()}`;
    const payload = {
      content: `${MARKER} idem same-body`,
      format: 'text',
      idempotency_key: idem,
    };
    const a = await callTool(client, 'shareone_submit_data', payload);
    const b = await callTool(client, 'shareone_submit_data', payload);
    const ok =
      !a.isError &&
      !b.isError &&
      a.data.share_id &&
      a.data.share_id === b.data.share_id;
    record(`${prefix}/submit_data/idempotency`, ok, {
      summary: summarize({
        first: a.data,
        second: b.data,
        replayed: b.data.idempotency_replayed === true,
      }),
    });
    if (a.data.share_id) trackShare(a.data, 'page');
  }

  // ---- 2) shareone_submit_binary ----
  const pdf = minimalPdf();
  const pdfB64 = pdf.toString('base64');
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'shareone-live-'));
  const pdfPath = path.join(tmpDir, 'tiny.pdf');
  await writeFile(pdfPath, pdf);

  let binaryShare = null;
  {
    const res = await callTool(client, 'shareone_submit_binary', {
      filename: 'tiny-base64.pdf',
      base64_content: pdfB64,
    });
    const ok =
      !res.isError &&
      Boolean(res.data.share_id) &&
      (res.data.upload_mode === 'direct' || res.data.upload_mode == null);
    record(`${prefix}/submit_binary/base64_direct`, ok, {
      summary: summarize(res.data),
    });
    if (res.data.upload_type) {
      record(
        `${prefix}/submit_binary/upload_type`,
        res.data.upload_type === 'azure' || res.data.upload_type === 's3',
        { summary: `upload_type=${res.data.upload_type}` },
      );
    } else {
      record(`${prefix}/submit_binary/upload_type`, false, {
        summary: 'upload_type missing from tool result',
      });
    }
    if (ok) {
      trackShare(res.data, 'file');
      binaryShare = res.data;
      const readable = await verifyShareReadable(String(res.data.share_url));
      record(`${prefix}/submit_binary/base64_direct/http_get`, readable.ok, {
        summary: redact(readable.detail),
      });
    }
  }

  {
    const res = await callTool(client, 'shareone_submit_binary', {
      filename: 'tiny-path.pdf',
      file_path: pdfPath,
    });
    const ok = !res.isError && Boolean(res.data.share_id);
    record(`${prefix}/submit_binary/file_path_direct`, ok, {
      summary: summarize(res.data),
    });
    if (ok) trackShare(res.data, 'file');
  }

  {
    const idem = `bin-idem-${randomUUID()}`;
    const res = await callTool(client, 'shareone_submit_binary', {
      filename: 'tiny-idem.pdf',
      base64_content: pdfB64,
      idempotency_key: idem,
    });
    const ok =
      !res.isError &&
      Boolean(res.data.share_id) &&
      (res.data.upload_mode === 'multipart' || res.data.upload_mode == null);
    record(`${prefix}/submit_binary/idempotency_multipart`, ok, {
      summary: summarize(res.data),
    });
    if (ok) trackShare(res.data, 'file');
  }

  await rm(tmpDir, { recursive: true, force: true });

  // ---- 3) shareone_submit_remote_source ----
  let remoteShare = null;
  {
    const remoteUrl =
      'https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/main/README.md';
    const res = await callTool(client, 'shareone_submit_remote_source', {
      remote_url: remoteUrl,
      filename: 'page.md',
    });
    const ok = !res.isError && Boolean(res.data.share_id);
    record(`${prefix}/submit_remote_source/create`, ok, {
      summary: summarize(res.data),
    });
    if (ok) {
      trackShare(res.data, 'page');
      remoteShare = res.data;
      const readable = await verifyShareReadable(String(res.data.share_url));
      record(`${prefix}/submit_remote_source/http_get`, readable.ok, {
        summary: redact(readable.detail),
      });
    }
  }

  if (remoteShare?.share_id) {
    const refreshed = await callTool(client, 'shareone_submit_remote_source', {
      share_id: remoteShare.share_id,
      refresh_only: true,
    });
    record(`${prefix}/submit_remote_source/refresh_only`, !refreshed.isError, {
      summary: summarize(refreshed.data),
    });
  }

  // refresh on non-remote share → expect NOT_REMOTE_BOUND (or similar) + isError
  {
    const target =
      formatShares.text?.share_id ||
      formatShares.markdown?.share_id ||
      passwordShare?.share_id;
    if (target) {
      const res = await callTool(client, 'shareone_submit_remote_source', {
        share_id: target,
        refresh_only: true,
      });
      const code = String(res.data.error_code || res.data.detail?.code || '');
      const ok =
        res.isError &&
        (/NOT_REMOTE_BOUND|NOT_BOUND|REMOTE/i.test(code) ||
          /not.*remote|remote.*bound/i.test(JSON.stringify(res.data)));
      record(`${prefix}/submit_remote_source/refresh_non_remote`, ok, {
        summary: summarize(res.data),
      });
    }
  }

  // ---- 4) shareone_update_metadata ----
  const pageTarget = formatShares.html || formatShares.markdown || formatShares.text;
  if (pageTarget?.share_id) {
    const set = await callTool(client, 'shareone_update_metadata', {
      share_ref: pageTarget.share_id,
      resource_type: 'page',
      password: 'meta-pass',
      watermark: 'META-WM',
      custom_slug: `live-meta-${randomUUID().slice(0, 8)}`,
    });
    record(`${prefix}/update_metadata/page_set`, !set.isError, {
      summary: summarize(set.data),
    });
    const pageUrlAfterSlug = set.data.share_url || pageTarget.share_url;

    const clear = await callTool(client, 'shareone_update_metadata', {
      share_ref: pageTarget.share_id,
      resource_type: 'page',
      password: '',
      watermark: '',
    });
    record(`${prefix}/update_metadata/page_clear`, !clear.isError, {
      summary: summarize(clear.data),
    });

    // Prefer the post-slug share_url; also accept canonical /s/{share_id} URL.
    const pageFullUrl =
      clear.data.share_url ||
      pageUrlAfterSlug ||
      (pageTarget.share_url
        ? String(pageTarget.share_url).replace(
            /\/[^/]+$/,
            `/${pageTarget.share_id}`,
          )
        : null);
    if (pageFullUrl) {
      const viaUrl = await callTool(client, 'shareone_update_metadata', {
        share_ref: String(pageFullUrl),
        resource_type: 'auto',
        watermark: 'VIA-URL',
      });
      record(`${prefix}/update_metadata/full_url_auto`, !viaUrl.isError, {
        summary: summarize({ share_ref: pageFullUrl, ...viaUrl.data }),
      });
      // clear watermark again
      await callTool(client, 'shareone_update_metadata', {
        share_ref: pageTarget.share_id,
        resource_type: 'page',
        watermark: '',
      });
    }
  }

  if (binaryShare?.share_id) {
    const set = await callTool(client, 'shareone_update_metadata', {
      share_ref: binaryShare.share_id,
      resource_type: 'file',
      password: 'file-pass',
      watermark: 'FILE-WM',
      custom_slug: `live-file-${randomUUID().slice(0, 8)}`,
    });
    record(`${prefix}/update_metadata/file_set`, !set.isError, {
      summary: summarize(set.data),
    });
    const fileUrlAfterSlug = set.data.share_url || binaryShare.share_url;

    const clear = await callTool(client, 'shareone_update_metadata', {
      share_ref: binaryShare.share_id,
      resource_type: 'file',
      password: '',
      watermark: '',
    });
    record(`${prefix}/update_metadata/file_clear`, !clear.isError, {
      summary: summarize(clear.data),
    });

    // auto fallback path: bare file share_id should try pages then files
    const auto = await callTool(client, 'shareone_update_metadata', {
      share_ref: binaryShare.share_id,
      resource_type: 'auto',
      watermark: 'AUTO-FILE',
    });
    record(`${prefix}/update_metadata/auto_fallback_file`, !auto.isError, {
      summary: summarize(auto.data),
    });
    await callTool(client, 'shareone_update_metadata', {
      share_ref: binaryShare.share_id,
      resource_type: 'file',
      watermark: '',
    });

    const fileFullUrl =
      clear.data.share_url ||
      fileUrlAfterSlug ||
      (binaryShare.share_url
        ? String(binaryShare.share_url).replace(
            /\/[^/]+$/,
            `/${binaryShare.share_id}`,
          )
        : null);
    if (fileFullUrl) {
      const viaUrl = await callTool(client, 'shareone_update_metadata', {
        share_ref: String(fileFullUrl),
        resource_type: 'auto',
        watermark: 'FILE-URL',
      });
      record(`${prefix}/update_metadata/file_full_url`, !viaUrl.isError, {
        summary: summarize({ share_ref: fileFullUrl, ...viaUrl.data }),
      });
    }
  }

  // ---- 5) error paths ----
  {
    // illegal combo: both base64 and file_path
    const res = await callTool(client, 'shareone_submit_binary', {
      filename: 'x.pdf',
      base64_content: pdfB64,
      file_path: '/tmp/does-not-matter.pdf',
    });
    record(
      `${prefix}/errors/binary_both_inputs`,
      res.isError && /BAD_REQUEST/i.test(JSON.stringify(res.data)),
      { summary: summarize(res.data) },
    );
  }

  {
    // illegal: refresh_only without share_id
    const res = await callTool(client, 'shareone_submit_remote_source', {
      refresh_only: true,
    });
    record(`${prefix}/errors/refresh_without_share_id`, res.isError, {
      summary: summarize(res.data),
    });
  }

  {
    // oversized text (>16 MiB) — client-side guard should return PAYLOAD_TOO_LARGE
    try {
      const huge = 'x'.repeat(16 * 1024 * 1024 + 64);
      const res = await callTool(client, 'shareone_submit_data', {
        content: huge,
        format: 'text',
      });
      const code = String(res.data.error_code || '');
      record(
        `${prefix}/errors/payload_too_large`,
        res.isError &&
          /PAYLOAD_TOO_LARGE|413/i.test(code + JSON.stringify(res.data)),
        { summary: summarize(res.data) },
      );
    } catch (error) {
      record(`${prefix}/errors/payload_too_large`, false, {
        summary: redact(String(error?.message || error)),
      });
    }
  }

  // ---- 6) account, qr, get_content, comments, delete ----
  {
    const who = await callTool(client, 'shareone_account', { action: 'whoami' });
    record(`${prefix}/account/whoami`, !who.isError && who.data.valid === true, {
      summary: summarize(who.data),
    });

    const qr = await callTool(client, 'shareone_make_qr', {
      text: 'https://s.shareone.vip/s/live-qr',
      format: 'svg',
    });
    record(
      `${prefix}/make_qr/svg`,
      !qr.isError && String(qr.data.output || '').includes('<svg '),
      { summary: { version: qr.data.version, size: qr.data.size } },
    );
  }

  if (formatShares.markdown?.share_id) {
    const fetched = await callTool(client, 'shareone_get_content', {
      share_ref: formatShares.markdown.share_id,
    });
    record(
      `${prefix}/get_content/owner`,
      !fetched.isError &&
        fetched.data.download_mode === 'owner' &&
        String(fetched.data.content || '').includes(MARKER),
      {
        summary: {
          download_mode: fetched.data.download_mode,
          bytes: fetched.data.bytes,
          filename: fetched.data.filename,
        },
      },
    );
  }

  if (passwordShare?.share_id) {
    const pubPw = await callTool(client, 'shareone_get_content', {
      share_ref: passwordShare.share_id,
      password: passwordShare.password,
      public_only: true,
    });
    record(
      `${prefix}/get_content/public_password`,
      !pubPw.isError &&
        pubPw.data.download_mode === 'public' &&
        String(pubPw.data.content || '').includes(MARKER),
      { summary: { download_mode: pubPw.data.download_mode, bytes: pubPw.data.bytes } },
    );
  }

  if (formatShares.html?.share_id) {
    const summary = await callTool(client, 'shareone_get_comments', {
      share_ref: formatShares.html.share_id,
      mode: 'summary',
    });
    // allow_comments is false by default, so COMMENTS_DISABLED (403) is also expected.
    const ok =
      (!summary.isError && summary.data.total !== undefined) ||
      (summary.isError && summary.data.error_code === 'COMMENTS_DISABLED');
    record(`${prefix}/get_comments/summary`, ok, {
      summary: summarize(summary.data),
    });

    const del = await callTool(client, 'shareone_delete_share', {
      share_ref: formatShares.html.share_id,
    });
    record(
      `${prefix}/delete_share/page`,
      !del.isError && del.data.deleted === true,
      { summary: summarize(del.data) },
    );
  }
}

async function runBadKeyCase(baseUrl, transportMode, port) {
  const name = `${transportMode}/errors/bad_api_key`;
  try {
    if (transportMode === 'stdio') {
      await withStdioClient(
        { SHAREONE_API_KEY: 'definitely-invalid-key', SHAREONE_BASE_URL: baseUrl },
        async (client) => {
          const res = await callTool(client, 'shareone_submit_data', {
            content: 'should fail',
            format: 'text',
          });
          const ok =
            res.isError &&
            (res.data.status === 401 ||
              res.data.status === 403 ||
              /UNAUTHORIZED|FORBIDDEN|INVALID.*KEY|AUTH/i.test(
                JSON.stringify(res.data),
              ));
          record(name, ok, { summary: summarize(res.data) });
        },
      );
      return;
    }

    // HTTP: start a dedicated bad-key server on port+1
    const badPort = port + 1;
    await withHttpClient(
      { SHAREONE_API_KEY: 'definitely-invalid-key', SHAREONE_BASE_URL: baseUrl },
      badPort,
      async (client) => {
        const res = await callTool(client, 'shareone_submit_data', {
          content: 'should fail',
          format: 'text',
        });
        const ok =
          res.isError &&
          (res.data.status === 401 ||
            res.data.status === 403 ||
            /UNAUTHORIZED|FORBIDDEN|INVALID.*KEY|AUTH/i.test(JSON.stringify(res.data)));
        record(name, ok, { summary: summarize(res.data) });
      },
    );
  } catch (error) {
    record(name, false, { summary: redact(String(error)) });
  }
}

function printSummary() {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log('\n=== Summary ===');
  console.log(`passed=${passed} failed=${failed} total=${results.length}`);
  if (failed) {
    console.log('Failed cases:');
    for (const row of results.filter((r) => !r.ok)) {
      console.log(` - ${row.name}: ${redact(row.summary || '')}`);
    }
  }
  return failed === 0;
}

async function main() {
  const apiKey = process.env.SHAREONE_API_KEY;
  if (!apiKey) {
    console.error('SHAREONE_API_KEY is required');
    process.exit(2);
  }

  const preferred = process.env.SHAREONE_BASE_URL || DEFAULT_BASE;
  console.log(`Probing base URL (preferred=${preferred})…`);
  const probe = await probeBaseUrl(apiKey, preferred);
  console.log('Probe results:', redact(JSON.stringify(probe.tried)));
  if (!probe.ok) {
    console.error('No working SHAREONE_BASE_URL for this API key');
    process.exit(1);
  }
  record('probe/base_url', true, { summary: `effective=${probe.baseUrl}` });

  const env = {
    SHAREONE_API_KEY: apiKey,
    SHAREONE_BASE_URL: probe.baseUrl,
  };

  const transports = (process.env.LIVE_TRANSPORTS || 'stdio,http')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const httpPort = Number(process.env.MCP_PORT || 3210);

  for (const transport of transports) {
    console.log(`\n--- Running suite via ${transport} ---`);
    try {
      if (transport === 'stdio') {
        await withStdioClient(env, (client) => runSuite('stdio', client));
        await runBadKeyCase(probe.baseUrl, 'stdio', httpPort);
      } else if (transport === 'http') {
        await withHttpClient(env, httpPort, (client) => runSuite('http', client));
        await runBadKeyCase(probe.baseUrl, 'http', httpPort);
      } else {
        record(`${transport}/unsupported`, false, {
          summary: 'unknown transport',
        });
      }
    } catch (error) {
      record(`${transport}/suite`, false, {
        summary: redact(String(error?.stack || error)),
      });
    }
  }

  // Cleanup
  const leftovers = [];
  if (process.env.LIVE_KEEP_SHARES === '1') {
    leftovers.push(...createdShares);
    console.log('\nLIVE_KEEP_SHARES=1 — skipped cleanup');
  } else {
    console.log('\nCleaning up created shares…');
    const unique = new Map();
    for (const s of createdShares) unique.set(s.share_id, s);
    for (const share of unique.values()) {
      const del = await deleteShare(probe.baseUrl, apiKey, share);
      if (!del.ok) {
        leftovers.push({ ...share, delete: del });
        console.log(
          ` could not delete ${share.kind} ${share.share_id}: ${del.status}`,
        );
      } else {
        console.log(` deleted ${share.kind} ${share.share_id}`);
      }
    }
  }

  if (leftovers.length) {
    console.log('\nLeftover shares (manual cleanup may be needed):');
    for (const s of leftovers) {
      console.log(` - ${s.kind} ${s.share_id} ${s.share_url || ''}`);
    }
  }

  const allOk = printSummary();
  // Emit machine-readable summary for report generators (no secrets).
  console.log(
    '\n__LIVE_TEST_JSON__' +
      redact(
        JSON.stringify({
          baseUrl: probe.baseUrl,
          probeTried: probe.tried,
          passed: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).length,
          results,
          leftovers,
        }),
      ),
  );
  process.exit(allOk ? 0 : 1);
}

main().catch((error) => {
  console.error(redact(String(error?.stack || error)));
  process.exit(1);
});
