import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  loadBinaryInput,
  ShareOneClient,
  ShareOneError,
  type ShareOneJson,
} from './client.js';
import { registerShareOneGuidance } from './guidance.js';

const TEXT_EXTENSIONS = new Set(['.html', '.htm', '.md', '.txt']);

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

function defaultFilenameForFormat(format: 'html' | 'markdown' | 'text' | 'json'): string {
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

export function createShareOneClientFromEnv(
  fetchImpl?: typeof fetch,
): ShareOneClient {
  const apiKey = process.env.SHAREONE_API_KEY;
  if (!apiKey) {
    throw new Error('SHAREONE_API_KEY is required');
  }
  return new ShareOneClient({
    apiKey,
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
          .describe('Existing share id/slug for in-place PUT update'),
        custom_slug: z.string().optional(),
        password: z.string().optional(),
        watermark: z.string().optional(),
        allow_comments: z.boolean().optional(),
        allow_data: z.boolean().optional(),
        idempotency_key: z.string().optional(),
        unbind_remote: z
          .boolean()
          .optional()
          .describe('When updating, set remote_url to empty string to unbind'),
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
          args.format === 'json' ? wrapJsonAsMarkdown(args.content) : args.content;

        const client = clientFactory();
        const result = await client.submitPage(body, {
          filename,
          shareId: args.share_id,
          customSlug: args.custom_slug,
          password: args.password,
          watermark: args.watermark,
          allowComments: args.allow_comments,
          allowData: args.allow_data,
          idempotencyKey: args.idempotency_key,
          unbindRemote: args.unbind_remote,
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
        filename: z.string().min(1).describe('Required target filename including extension'),
        base64_content: z
          .string()
          .optional()
          .describe('File bytes as base64 (mutually exclusive with file_path)'),
        file_path: z
          .string()
          .optional()
          .describe('Local filesystem path (mutually exclusive with base64_content)'),
        content_type: z.string().optional(),
        password: z.string().optional(),
        watermark: z.string().optional(),
        custom_slug: z.string().optional(),
        idempotency_key: z.string().optional(),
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
        idempotency_key: z.string().optional(),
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
          idempotencyKey: args.idempotency_key,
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
        'Update share metadata (password/watermark/slug/flags). Empty string clears password/watermark. share_ref accepts full URL.',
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
      },
    },
    async (args) => {
      try {
        if (
          args.password === undefined &&
          args.watermark === undefined &&
          args.custom_slug === undefined &&
          args.allow_comments === undefined &&
          args.allow_data === undefined
        ) {
          return toolResult(
            {
              error_code: 'NO_SETTINGS_PROVIDED',
              detail: {
                message:
                  'Provide at least one of password, watermark, custom_slug, allow_comments, allow_data',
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
        });
        return toolResult(result);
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
    version: '0.1.0',
  });
  registerShareOneGuidance(server);
  registerShareOneTools(server, clientFactory);
  return server;
}
