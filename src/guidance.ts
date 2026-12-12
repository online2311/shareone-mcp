import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const GUIDANCE_URI = 'shareone://docs/skill';
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_PATH = join(PACKAGE_ROOT, 'skills', 'shareone-mcp', 'SKILL.md');

const FALLBACK_GUIDANCE = `# ShareOne MCP

Configure MCP with \`npx -y @online2311/shareone-mcp\` and optional \`SHAREONE_API_KEY\` (required for owner/write operations; optional for public reads, guest key creation, and QR generation).

Tools:
- shareone_submit_data — HTML/Markdown/text/json pages
- shareone_submit_binary — binary via base64_content XOR file_path
- shareone_submit_remote_source — remote_url or refresh_only+share_id
- shareone_update_metadata — password/watermark/slug/flags/viewer_scope
- shareone_get_content — owner or public download/read
- shareone_delete_share — soft-delete share and inspect cascaded pointers
- shareone_update_word_share — bind Word pointer or replace .doc/.docx base in place
- shareone_get_comments — list/summary/changes/anchor_bindings
- shareone_manage_comment — reply (mandatory state), update_status, delete, reattach_anchor
- shareone_manage_collaborators — list/add/remove collaborators
- shareone_content_review — submit/get/wait/download_content for formal review
- shareone_poll_notifications — stateless durable consumer register/poll/renew/ack/release
- shareone_account — whoami, create_guest_key, send_bind_code, verify_bind_code
- shareone_make_qr — zero-dependency QR SVG/path/JSON generator

On tool errors, surface error_code and detail from the JSON body.
`;

export function loadShareOneGuidance(): string {
  try {
    return readFileSync(SKILL_PATH, 'utf8');
  } catch {
    return FALLBACK_GUIDANCE;
  }
}

export function registerShareOneGuidance(server: McpServer): void {
  const text = loadShareOneGuidance();

  server.registerResource(
    'shareone-skill',
    GUIDANCE_URI,
    {
      title: 'ShareOne MCP usage guide',
      description:
        'Tool routing, workflows, parameters, and error handling for all 14 stateless ShareOne MCP tools',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text,
        },
      ],
    }),
  );

  server.registerPrompt(
    'shareone_usage',
    {
      title: 'ShareOne MCP usage',
      description:
        'Instructions for configuring shareone-mcp and choosing among the 14 ShareOne MCP tools',
    },
    async () => ({
      description: 'ShareOne MCP tool routing, workflows, and setup',
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text,
          },
        },
      ],
    }),
  );
}
