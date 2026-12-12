import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AGENT_REPLY_STATES,
  COMMENT_FILTERS,
  COMMENT_STATUSES,
  loadBinaryInput,
  ShareOneClient,
  ShareOneError,
  VIEWER_SCOPES,
  type JsonValue,
  type ShareOneJson,
} from './client.js';
import { registerShareOneGuidance } from './guidance.js';
import { encodeQrText, qrToPathData, qrToSvg } from './qr.js';

const TEXT_EXTENSIONS = new Set(['.html', '.htm', '.md', '.markdown', '.txt']);
const TEXT_CONTENT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.svg',
  '.xml',
  '.csv',
  '.yaml',
  '.yml',
]);

function toolResult(data: ShareOneJson, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError,
  };
}

function toolError(error: unknown) {
  if (error instanceof ShareOneError) {
    return toolResult(error.toJSON(), true);
  }
  const message = error instanceof Error ? error.message : String(error);
  return toolResult(
    {
      error_code: 'INTERNAL_ERROR',
      detail: { message },
    },
    true,
  );
}

function extensionOf(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx).toLowerCase() : '';
}

function defaultFilenameForFormat(
  format: 'html' | 'markdown' | 'text' | 'json',
): string {
  switch (format) {
    case 'html':
      return 'page.html';
    case 'markdown':
      return 'page.md';
    case 'text':
      return 'page.txt';
    case 'json':
      return 'data.md';
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}

function wrapJsonAsMarkdown(content: string): string {
  let pretty = content;
  try {
    pretty = JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    // Keep raw content when it is not valid JSON text.
  }
  return ['```json', pretty, '```'].join('\n');
}

function isTextContentType(
  contentType: string,
  filename: string | null,
): boolean {
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() || '';
  if (
    normalized.startsWith('text/') ||
    normalized === 'application/json' ||
    normalized === 'application/javascript' ||
    normalized === 'application/xml' ||
    normalized === 'image/svg+xml' ||
    normalized.endsWith('+json') ||
    normalized.endsWith('+xml')
  ) {
    return true;
  }
  if (filename && TEXT_CONTENT_EXTENSIONS.has(extensionOf(filename))) {
    return true;
  }
  return false;
}

function encodeDownloadedPayload(
  data: Buffer,
  contentType: string,
  filename: string | null,
  requested: 'auto' | 'utf8' | 'base64' = 'auto',
): { encoding: 'utf8' | 'base64'; content: string } {
  const useUtf8 =
    requested === 'utf8' ||
    (requested === 'auto' && isTextContentType(contentType, filename));
  return {
    encoding: useUtf8 ? 'utf8' : 'base64',
    content: data.toString(useUtf8 ? 'utf8' : 'base64'),
  };
}

export function createShareOneClientFromEnv(
  fetchImpl?: typeof fetch,
): ShareOneClient {
  return new ShareOneClient({
    apiKey: process.env.SHAREONE_API_KEY || undefined,
    baseUrl: process.env.SHAREONE_BASE_URL,
    fetchImpl,
  });
}

export function registerShareOneTools(
  server: McpServer,
  clientFactory: () => ShareOneClient = createShareOneClientFromEnv,
): void {
  server.registerTool(
    'shareone_submit_data',
    {
      description:
        'Submit text/page data to ShareOne (/api/v1/pages). Formats: html, markdown, text, json (json is wrapped as fenced Markdown).',
      inputSchema: {
        content: z.string().describe('UTF-8 page body'),
        format: z
          .enum(['html', 'markdown', 'text', 'json'])
          .describe('Content format; json is wrapped into Markdown'),
        filename: z
          .string()
          .optional()
          .describe('Optional filename (.html/.md/.txt). Defaults by format.'),
        share_id: z
          .string()
          .optional()
          .describe('Existing share id/slug/URL for in-place PUT update'),
        custom_slug: z.string().optional(),
        password: z.string().optional(),
        watermark: z.string().optional(),
        allow_comments: z.boolean().optional(),
        allow_data: z.boolean().optional(),
        viewer_scope: z.enum(VIEWER_SCOPES).optional(),
        idempotency_key: z.string().optional(),
        unbind_remote: z
          .boolean()
          .optional()
          .describe('When updating, set remote_url to empty string to unbind'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const filename = args.filename || defaultFilenameForFormat(args.format);
        const ext = extensionOf(filename);
        if (ext && !TEXT_EXTENSIONS.has(ext)) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message:
                  'Text/page channel only accepts .html/.md/.txt filenames; use shareone_submit_binary for binary content',
                filename,
              },
            },
            true,
          );
        }

        const body =
          args.format === 'json'
            ? wrapJsonAsMarkdown(args.content)
            : args.content;

        const client = clientFactory();
        const result = await client.submitPage(body, {
          filename,
          shareId: args.share_id,
          customSlug: args.custom_slug,
          password: args.password,
          watermark: args.watermark,
          allowComments: args.allow_comments,
          allowData: args.allow_data,
          viewerScope: args.viewer_scope,
          idempotencyKey: args.idempotency_key,
          unbindRemote: args.unbind_remote,
          apiKey: args.api_key,
        });
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_submit_binary',
    {
      description:
        'Upload a binary file via ShareOne credential/direct-upload/confirm flow, with multipart fallback.',
      inputSchema: {
        filename: z
          .string()
          .min(1)
          .describe('Required target filename including extension'),
        base64_content: z
          .string()
          .optional()
          .describe('File bytes as base64 (mutually exclusive with file_path)'),
        file_path: z
          .string()
          .optional()
          .describe(
            'Local filesystem path (mutually exclusive with base64_content)',
          ),
        content_type: z.string().optional(),
        password: z.string().optional(),
        watermark: z.string().optional(),
        custom_slug: z.string().optional(),
        idempotency_key: z.string().optional(),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        if (!args.base64_content && !args.file_path) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: { message: 'Provide base64_content or file_path' },
            },
            true,
          );
        }
        if (args.base64_content && args.file_path) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message: 'Provide exactly one of base64_content or file_path',
              },
            },
            true,
          );
        }

        const ext = extensionOf(args.filename);
        if (TEXT_EXTENSIONS.has(ext)) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message:
                  'Binary tool rejected text-page extensions; use shareone_submit_data for .html/.md/.txt',
                filename: args.filename,
              },
            },
            true,
          );
        }

        const data = await loadBinaryInput({
          base64_content: args.base64_content,
          file_path: args.file_path,
        });
        const client = clientFactory();
        const result = await client.submitBinary(data, {
          filename: args.filename,
          contentType: args.content_type,
          password: args.password,
          watermark: args.watermark,
          customSlug: args.custom_slug,
          idempotencyKey: args.idempotency_key,
          apiKey: args.api_key,
        });
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_submit_remote_source',
    {
      description:
        'Create/update a remote_url bound page, or refresh an already bound share_id.',
      inputSchema: {
        remote_url: z
          .string()
          .url()
          .optional()
          .describe('Remote source URL (required unless refresh_only)'),
        share_id: z.string().optional(),
        refresh_only: z
          .boolean()
          .optional()
          .describe('If true, POST /api/v1/pages/{share_id}/refresh'),
        filename: z.string().optional(),
        custom_slug: z.string().optional(),
        password: z.string().optional(),
        watermark: z.string().optional(),
        allow_comments: z.boolean().optional(),
        allow_data: z.boolean().optional(),
        viewer_scope: z.enum(VIEWER_SCOPES).optional(),
        idempotency_key: z.string().optional(),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        if (args.refresh_only && !args.share_id) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: { message: 'refresh_only requires share_id' },
            },
            true,
          );
        }
        if (!args.refresh_only && !args.remote_url) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message: 'remote_url is required unless refresh_only is true',
              },
            },
            true,
          );
        }

        const client = clientFactory();
        const result = await client.submitRemoteSource({
          remoteUrl: args.remote_url,
          shareId: args.share_id,
          refreshOnly: args.refresh_only,
          filename: args.filename,
          customSlug: args.custom_slug,
          password: args.password,
          watermark: args.watermark,
          allowComments: args.allow_comments,
          allowData: args.allow_data,
          viewerScope: args.viewer_scope,
          idempotencyKey: args.idempotency_key,
          apiKey: args.api_key,
        });
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_update_metadata',
    {
      description:
        'Update share metadata (password/watermark/slug/flags/viewer_scope). Empty string clears password/watermark. share_ref accepts full URL.',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Share id, slug, or full ShareOne URL'),
        resource_type: z
          .enum(['auto', 'page', 'file'])
          .optional()
          .describe('Routing hint; auto tries pages then files'),
        password: z
          .string()
          .optional()
          .describe('Set password; empty string clears'),
        watermark: z
          .string()
          .optional()
          .describe('Set watermark; empty string clears'),
        custom_slug: z.string().optional(),
        allow_comments: z.boolean().optional(),
        allow_data: z.boolean().optional(),
        viewer_scope: z.enum(VIEWER_SCOPES).optional(),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        if (
          args.password === undefined &&
          args.watermark === undefined &&
          args.custom_slug === undefined &&
          args.allow_comments === undefined &&
          args.allow_data === undefined &&
          args.viewer_scope === undefined
        ) {
          return toolResult(
            {
              error_code: 'NO_SETTINGS_PROVIDED',
              detail: {
                message:
                  'Provide at least one of password, watermark, custom_slug, allow_comments, allow_data, viewer_scope',
              },
            },
            true,
          );
        }

        const client = clientFactory();
        const result = await client.updateMetadata({
          shareRef: args.share_ref,
          resourceType: args.resource_type,
          password: args.password,
          watermark: args.watermark,
          customSlug: args.custom_slug,
          allowComments: args.allow_comments,
          allowData: args.allow_data,
          viewerScope: args.viewer_scope,
          apiKey: args.api_key,
        });
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_get_content',
    {
      description:
        'Download or read ShareOne share content. Uses owner download when an API key is available (falling back to public download), or anonymous public download when public_only/no key.',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Share id, slug, or full ShareOne URL'),
        password: z
          .string()
          .optional()
          .describe('Access password for protected public downloads'),
        public_only: z
          .boolean()
          .optional()
          .describe('Skip owner download and force public download'),
        encoding: z
          .enum(['auto', 'utf8', 'base64'])
          .optional()
          .describe(
            'Payload encoding returned to caller (auto decodes text MIME/extensions as utf8, binary as base64)',
          ),
        output_path: z
          .string()
          .optional()
          .describe('Optional local file path to save the downloaded bytes'),
        return_content: z
          .boolean()
          .optional()
          .describe(
            'When output_path is set, also return decoded content in the tool response (default false)',
          ),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();
        const res = await client.downloadShare({
          shareRef: args.share_ref,
          password: args.password,
          publicOnly: args.public_only,
          apiKey: args.api_key,
        });

        if (args.output_path) {
          await mkdir(path.dirname(args.output_path), { recursive: true });
          await writeFile(args.output_path, res.data);
        }

        const includeContent = !args.output_path || args.return_content === true;
        const encoded = includeContent
          ? encodeDownloadedPayload(
              res.data,
              res.contentType,
              res.filename,
              args.encoding ?? 'auto',
            )
          : null;

        const payload: ShareOneJson = {
          share_ref: res.shareRef,
          download_mode: res.downloadMode,
          filename: res.filename,
          content_type: res.contentType,
          bytes: res.bytes,
          sha256: res.sha256,
          remote_source_url: res.remoteSourceUrl,
          ...(res.remoteSourceUrl ? { edit_hint: 'EDIT_AT_SOURCE' } : {}),
          ...(args.output_path ? { saved_to: args.output_path } : {}),
          ...(encoded
            ? {
                content_encoding: encoded.encoding,
                content: encoded.content,
              }
            : {}),
        };
        return toolResult(payload);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_delete_share',
    {
      description:
        'Soft-delete an owner-managed ShareOne share (page or file). Immediately invalidates the public link and any cascaded pointer shares.',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Share id, slug, or full ShareOne URL'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();
        const result = await client.deleteShare(args.share_ref, {
          apiKey: args.api_key,
        });
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_update_word_share',
    {
      description:
        'Bind an existing Word share (/word/<id>) to a same-owner ShareOne Word source URL, or replace a direct Word base in place with a .doc/.docx file (<= 16 MiB) preserving URL and settings.',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Word share id, slug, or /word/<id> URL'),
        remote_url: z
          .string()
          .url()
          .optional()
          .describe(
            'HTTPS ShareOne Word source URL (/word/<id>); mutually exclusive with file_path/base64_content',
          ),
        file_path: z
          .string()
          .optional()
          .describe('Local .doc/.docx replacement path'),
        base64_content: z
          .string()
          .optional()
          .describe('Base64-encoded .doc/.docx replacement bytes'),
        filename: z
          .string()
          .optional()
          .describe('Filename with .doc or .docx extension (required with base64_content)'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const providedCount = [
          args.remote_url !== undefined,
          args.file_path !== undefined,
          args.base64_content !== undefined,
        ].filter(Boolean).length;

        if (providedCount !== 1) {
          return toolResult(
            {
              error_code: 'BAD_ARGS',
              detail: {
                message:
                  'Provide exactly one of remote_url, file_path, or base64_content',
              },
            },
            true,
          );
        }

        const client = clientFactory();
        if (args.remote_url !== undefined) {
          const result = await client.updateWordShare({
            shareRef: args.share_ref,
            remoteUrl: args.remote_url,
            apiKey: args.api_key,
          });
          return toolResult(result);
        }

        const extSource = args.filename || args.file_path || '';
        const ext = extensionOf(extSource);
        if (ext !== '.doc' && ext !== '.docx') {
          return toolResult(
            {
              error_code: 'BAD_ARGS',
              detail: {
                message:
                  'Replacement must be a .doc or .docx file (provide filename when using base64_content).',
              },
            },
            true,
          );
        }

        const data = await loadBinaryInput({
          file_path: args.file_path,
          base64_content: args.base64_content,
        });
        const result = await client.updateWordShare({
          shareRef: args.share_ref,
          data,
          extension: ext,
          apiKey: args.api_key,
        });
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_get_comments',
    {
      description:
        'Read ShareOne comments (list, summary, incremental changes, or anchor bindings). Supports anonymous reads on open shares when no API key is configured.',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Share id, slug, or full ShareOne URL'),
        mode: z
          .enum(['list', 'summary', 'changes', 'anchor_bindings'])
          .optional()
          .describe('Query mode (default list)'),
        status: z
          .enum(COMMENT_FILTERS)
          .optional()
          .describe('Filter for list mode (default all)'),
        include_highlighter_data: z
          .boolean()
          .optional()
          .describe(
            'Include raw highlighter_data coordinates in list mode (default false)',
          ),
        cursor: z
          .string()
          .optional()
          .describe('Incremental cursor for changes mode'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Event limit for changes mode (1..200)'),
        comment_id: z
          .string()
          .optional()
          .describe('Root comment id (required for anchor_bindings mode)'),
        public_only: z
          .boolean()
          .optional()
          .describe('Omit X-API-Key header and read anonymously'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();
        const mode = args.mode || 'list';

        if (mode === 'summary') {
          return toolResult(
            await client.getCommentsSummary(args.share_ref, {
              publicOnly: args.public_only,
              apiKey: args.api_key,
            }),
          );
        }
        if (mode === 'changes') {
          return toolResult(
            await client.getCommentChanges(args.share_ref, {
              cursor: args.cursor,
              limit: args.limit,
              publicOnly: args.public_only,
              apiKey: args.api_key,
            }),
          );
        }
        if (mode === 'anchor_bindings') {
          if (!args.comment_id) {
            return toolResult(
              {
                error_code: 'BAD_REQUEST',
                detail: {
                  message: 'comment_id is required for mode=anchor_bindings',
                },
              },
              true,
            );
          }
          return toolResult(
            await client.getCommentAnchorBindings(
              args.share_ref,
              args.comment_id,
              {
                publicOnly: args.public_only,
                apiKey: args.api_key,
              },
            ),
          );
        }

        return toolResult(
          await client.listComments(args.share_ref, {
            status: args.status,
            includeHighlighterData: args.include_highlighter_data,
            publicOnly: args.public_only,
            apiKey: args.api_key,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_manage_comment',
    {
      description:
        'Manage a ShareOne comment thread: reply as agent (requires explicit state), update_status (claim/resolve/dismiss), delete a comment, or reattach_anchor.',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Share id, slug, or full ShareOne URL'),
        action: z
          .enum(['reply', 'update_status', 'delete', 'reattach_anchor'])
          .describe('Comment operation to perform'),
        comment_id: z
          .string()
          .min(1)
          .describe('Target root comment id (or comment id for delete)'),
        content: z
          .string()
          .optional()
          .describe('Reply body text (required for reply)'),
        state: z
          .enum(AGENT_REPLY_STATES)
          .optional()
          .describe(
            'Mandatory agent stance for reply: resolved-agree | open-disagree | open-need-input',
          ),
        status: z
          .enum(COMMENT_STATUSES)
          .optional()
          .describe(
            'Target status for update_status: open | in_progress | resolved | dismissed',
          ),
        note: z
          .string()
          .optional()
          .describe('Optional resolution/status note for update_status'),
        idempotency_key: z
          .string()
          .optional()
          .describe('Optional Idempotency-Key for reply'),
        expected_revision: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Current anchor binding revision (required for reattach_anchor)'),
        replacement: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Replacement anchor binding object (required for reattach_anchor)'),
        reason: z
          .string()
          .optional()
          .describe('Reason for reattach_anchor'),
        allow_object_change: z
          .boolean()
          .optional()
          .describe('Confirm changing bound object identity in reattach_anchor'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();

        if (args.action === 'reply') {
          if (!args.content) {
            return toolResult(
              {
                error_code: 'CONTENT_REQUIRED',
                detail: { message: 'content is required for action=reply' },
              },
              true,
            );
          }
          if (!args.state) {
            return toolResult(
              {
                error_code: 'STATE_REQUIRED',
                detail: {
                  message:
                    'state is required for action=reply (resolved-agree | open-disagree | open-need-input)',
                },
              },
              true,
            );
          }
          return toolResult(
            await client.replyComment({
              shareRef: args.share_ref,
              commentId: args.comment_id,
              content: args.content,
              state: args.state,
              idempotencyKey: args.idempotency_key,
              apiKey: args.api_key,
            }),
          );
        }

        if (args.action === 'update_status') {
          if (!args.status) {
            return toolResult(
              {
                error_code: 'BAD_REQUEST',
                detail: { message: 'status is required for action=update_status' },
              },
              true,
            );
          }
          return toolResult(
            await client.updateCommentStatus({
              shareRef: args.share_ref,
              commentId: args.comment_id,
              status: args.status,
              note: args.note,
              apiKey: args.api_key,
            }),
          );
        }

        if (args.action === 'delete') {
          return toolResult(
            await client.deleteComment(args.share_ref, args.comment_id, {
              apiKey: args.api_key,
            }),
          );
        }

        if (args.expected_revision === undefined || !args.replacement) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message:
                  'expected_revision and replacement are required for action=reattach_anchor',
              },
            },
            true,
          );
        }

        return toolResult(
          await client.reattachCommentAnchor({
            shareRef: args.share_ref,
            commentId: args.comment_id,
            expectedRevision: args.expected_revision,
            replacement: args.replacement as ShareOneJson,
            reason: args.reason,
            allowObjectChange: args.allow_object_change,
            apiKey: args.api_key,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_manage_collaborators',
    {
      description:
        'List, add, or remove share collaborators by ShareOne username (owner-only).',
      inputSchema: {
        share_ref: z
          .string()
          .min(1)
          .describe('Share id, slug, or full ShareOne URL'),
        action: z.enum(['list', 'add', 'remove']),
        usernames: z
          .array(z.string())
          .optional()
          .describe('ShareOne usernames (required for add/remove)'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();
        return toolResult(
          await client.manageCollaborators({
            shareRef: args.share_ref,
            action: args.action,
            usernames: args.usernames,
            apiKey: args.api_key,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_content_review',
    {
      description:
        'Submit a remote candidate for formal content review, inspect or wait for a review decision, or download reviewed candidate content.',
      inputSchema: {
        action: z.enum(['submit', 'get', 'wait', 'download_content']),
        share_ref: z
          .string()
          .optional()
          .describe('Target share id/slug/URL (required for submit)'),
        review_id: z
          .string()
          .optional()
          .describe('Review id (required for get/wait/download_content)'),
        remote_url: z
          .string()
          .url()
          .optional()
          .describe('Immutable candidate remote_url (required for submit)'),
        note: z.string().optional(),
        source_agent: z.string().optional(),
        automatic_review: z.boolean().optional(),
        filename: z.string().optional(),
        is_public: z.boolean().optional(),
        has_password: z.boolean().optional(),
        require_viewer_email: z.boolean().optional(),
        timeout_seconds: z
          .number()
          .optional()
          .describe('Wait timeout in seconds (1..300, default 30)'),
        poll_seconds: z
          .number()
          .optional()
          .describe('Poll interval in seconds (<= 60, default 3)'),
        output_path: z
          .string()
          .optional()
          .describe('Optional local path to save downloaded review candidate'),
        encoding: z.enum(['auto', 'utf8', 'base64']).optional(),
        return_content: z.boolean().optional(),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();

        if (args.action === 'submit') {
          if (!args.share_ref || !args.remote_url) {
            return toolResult(
              {
                error_code: 'BAD_REQUEST',
                detail: {
                  message:
                    'share_ref and remote_url are required for action=submit',
                },
              },
              true,
            );
          }
          return toolResult(
            await client.submitContentReview({
              shareRef: args.share_ref,
              remoteUrl: args.remote_url,
              note: args.note,
              sourceAgent: args.source_agent,
              automaticReview: args.automatic_review,
              filename: args.filename,
              isPublic: args.is_public,
              hasPassword: args.has_password,
              requireViewerEmail: args.require_viewer_email,
              apiKey: args.api_key,
            }),
          );
        }

        if (!args.review_id) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message: `review_id is required for action=${args.action}`,
              },
            },
            true,
          );
        }

        if (args.action === 'get') {
          return toolResult(
            await client.getContentReview(args.review_id, {
              apiKey: args.api_key,
            }),
          );
        }

        if (args.action === 'wait') {
          return toolResult(
            await client.waitContentReview(args.review_id, {
              timeoutSeconds: args.timeout_seconds,
              pollSeconds: args.poll_seconds,
              apiKey: args.api_key,
            }),
          );
        }

        const downloaded = await client.downloadContentReview(args.review_id, {
          apiKey: args.api_key,
        });
        if (args.output_path) {
          await mkdir(path.dirname(args.output_path), { recursive: true });
          await writeFile(args.output_path, downloaded.data);
        }
        const includeContent = !args.output_path || args.return_content === true;
        const encoded = includeContent
          ? encodeDownloadedPayload(
              downloaded.data,
              downloaded.contentType,
              args.output_path ?? null,
              args.encoding ?? 'auto',
            )
          : null;

        return toolResult({
          review_id: args.review_id,
          content_type: downloaded.contentType,
          bytes: downloaded.bytes,
          sha256: downloaded.sha256,
          ...(args.output_path ? { saved_to: args.output_path } : {}),
          ...(encoded
            ? {
                content_encoding: encoded.encoding,
                content: encoded.content,
              }
            : {}),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_poll_notifications',
    {
      description:
        'Stateless durable notification consumer API (/api/v1/agent-consumers/{consumer}): register, poll, renew, ack, or release leases.',
      inputSchema: {
        action: z.enum(['register', 'poll', 'renew', 'ack', 'release']),
        consumer: z
          .string()
          .min(1)
          .describe('Consumer name ([a-zA-Z0-9][a-zA-Z0-9_.-]{0,79})'),
        share_ref: z
          .string()
          .optional()
          .describe('Optional share scope for register'),
        start: z
          .enum(['beginning', 'now'])
          .optional()
          .describe('Initial cursor position for register (default beginning)'),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(25)
          .optional()
          .describe('Long-poll duration in seconds (0..25, default 0)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum events per poll (1..100, default 50)'),
        all_actors: z
          .boolean()
          .optional()
          .describe(
            'When false/omitted, poll filters events to actor_role=visitor',
          ),
        lease_token: z
          .string()
          .optional()
          .describe('Lease token (required for renew/ack/release)'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();
        return toolResult(
          await client.manageNotificationConsumer({
            action: args.action,
            consumer: args.consumer,
            shareRef: args.share_ref,
            start: args.start,
            waitSeconds: args.wait_seconds,
            limit: args.limit,
            allActors: args.all_actors,
            leaseToken: args.lease_token,
            apiKey: args.api_key,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_account',
    {
      description:
        'Validate current ShareOne API key (whoami), mint a guest API key without persistence (create_guest_key), or bind an email to an API key (send_bind_code / verify_bind_code).',
      inputSchema: {
        action: z.enum([
          'whoami',
          'create_guest_key',
          'send_bind_code',
          'verify_bind_code',
        ]),
        email: z
          .string()
          .optional()
          .describe('Email address (required for send_bind_code/verify_bind_code)'),
        code: z
          .string()
          .optional()
          .describe('6-digit verification code (required for verify_bind_code)'),
        lang: z
          .enum(['en', 'zh'])
          .optional()
          .describe('Verification email language for send_bind_code'),
        api_key: z
          .string()
          .optional()
          .describe('Optional ShareOne API key override'),
      },
    },
    async (args) => {
      try {
        const client = clientFactory();

        if (args.action === 'whoami') {
          return toolResult(await client.whoami({ apiKey: args.api_key }));
        }
        if (args.action === 'create_guest_key') {
          return toolResult(await client.createGuestKey());
        }
        if (!args.email) {
          return toolResult(
            {
              error_code: 'MISSING_EMAIL',
              detail: {
                message: `email is required for action=${args.action}`,
              },
            },
            true,
          );
        }
        if (args.action === 'send_bind_code') {
          return toolResult(
            await client.sendBindEmailCode({
              email: args.email,
              lang: args.lang,
              apiKey: args.api_key,
            }),
          );
        }
        if (!args.code) {
          return toolResult(
            {
              error_code: 'MISSING_CODE',
              detail: { message: 'code is required for action=verify_bind_code' },
            },
            true,
          );
        }
        return toolResult(
          await client.verifyBindEmailCode({
            email: args.email,
            code: args.code,
            apiKey: args.api_key,
          }),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    'shareone_make_qr',
    {
      description:
        'Generate a zero-dependency QR code locally (viewBox-only SVG, SVG path data, or module matrix JSON) for ShareOne URLs or UTF-8 text.',
      inputSchema: {
        text: z
          .string()
          .optional()
          .describe('UTF-8 content to encode (mutually exclusive with file_path)'),
        file_path: z
          .string()
          .optional()
          .describe('Local UTF-8 file path to encode'),
        ecc: z
          .enum(['L', 'M', 'Q', 'H'])
          .optional()
          .describe('Error correction level (default Q)'),
        format: z
          .enum(['svg', 'path', 'json'])
          .optional()
          .describe('Output format (default svg)'),
        margin: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Quiet zone in modules (default 4)'),
        color: z.string().optional().describe('Dark module color (default #000000)'),
        bg: z.string().optional().describe('Background color or none (default none)'),
        id: z.string().optional().describe('Optional id attribute on <svg>'),
        output_path: z
          .string()
          .optional()
          .describe('Optional local file path to write the rendered output'),
      },
    },
    async (args) => {
      try {
        if (args.text !== undefined && args.file_path !== undefined) {
          return toolResult(
            {
              error_code: 'BAD_REQUEST',
              detail: {
                message: 'text and file_path are mutually exclusive',
              },
            },
            true,
          );
        }

        let input = args.text;
        if (args.file_path !== undefined) {
          input = await readFile(args.file_path, 'utf8');
        }
        if (!input) {
          return toolResult(
            {
              error_code: 'MISSING_TEXT',
              detail: { message: 'Provide non-empty text or file_path' },
            },
            true,
          );
        }

        const margin = args.margin ?? 4;
        if (!Number.isInteger(margin) || margin < 0) {
          return toolResult(
            {
              error_code: 'INVALID_MARGIN',
              detail: { message: 'margin must be a non-negative integer' },
            },
            true,
          );
        }

        const ecc = args.ecc ?? 'Q';
        const format = args.format ?? 'svg';
        const qr = encodeQrText(input, ecc);

        let renderedText: string;
        let jsonModules: number[][] | undefined;
        if (format === 'svg') {
          renderedText = qrToSvg(qr, {
            margin,
            color: args.color ?? '#000000',
            bg: args.bg ?? 'none',
            id: args.id ?? null,
          });
        } else if (format === 'path') {
          renderedText = qrToPathData(qr, margin);
        } else {
          jsonModules = qr.modules.map((row) =>
            row.map((cell) => (cell ? 1 : 0)),
          );
          renderedText = JSON.stringify({
            version: qr.version,
            ecc: qr.ecc,
            size: qr.size,
            mask: qr.mask,
            modules: jsonModules,
          });
        }

        if (args.output_path) {
          await mkdir(path.dirname(args.output_path), { recursive: true });
          await writeFile(args.output_path, renderedText, 'utf8');
        }

        const payload: ShareOneJson = {
          version: qr.version,
          ecc: qr.ecc,
          size: qr.size,
          mask: qr.mask,
          format,
          ...(args.output_path
            ? {
                saved_to: args.output_path,
                bytes: Buffer.byteLength(renderedText, 'utf8'),
              }
            : jsonModules
              ? { modules: jsonModules as unknown as JsonValue }
              : { output: renderedText }),
        };
        return toolResult(payload);
      } catch (error) {
        return toolError(error);
      }
    },
  );
}

export function createConfiguredServer(
  clientFactory?: () => ShareOneClient,
): McpServer {
  const server = new McpServer({
    name: 'shareone-mcp',
    version: '0.2.0',
  });
  registerShareOneGuidance(server);
  registerShareOneTools(server, clientFactory);
  return server;
}
