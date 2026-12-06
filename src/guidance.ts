import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const GUIDANCE_URI = 'shareone://docs/skill';
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_PATH = join(PACKAGE_ROOT, 'skills', 'shareone-mcp', 'SKILL.md');

const FALLBACK_GUIDANCE = `# ShareOne MCP

Configure MCP with \`npx -y @online2311/shareone-mcp\` and \`SHAREONE_API_KEY\`.

Tools:
- shareone_submit_data — HTML/Markdown/text/json pages
- shareone_submit_binary — binary via base64_content XOR file_path
- shareone_submit_remote_source — remote_url or refresh_only+share_id
- shareone_update_metadata — password/watermark/slug/flags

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
        'When to use each ShareOne MCP tool, MCP install notes, parameters, and error handling',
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
        'Instructions for configuring shareone-mcp and choosing among the four submit/metadata tools',
    },
    async () => ({
      description: 'ShareOne MCP tool routing and setup',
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
