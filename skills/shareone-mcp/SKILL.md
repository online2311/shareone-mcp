---
name: shareone-mcp
description: Submit text pages, binary files, or remote sources to ShareOne via the shareone-mcp MCP server, and update share metadata. Use when publishing HTML/Markdown/text/JSON, uploading PDF/PPT/Word, binding a remote_url, refreshing a remote share, or changing password/watermark/slug/flags through MCP tools.
---

# ShareOne MCP

Teach the agent to call the **shareone-mcp** MCP tools (data-submit subset). This skill does **not** cover account binding, comments, QR codes, collaborators, download, or delete — use `sudoprivacy/shareone-skill` for those workflows.

## Prerequisites: configure the MCP server

1. Get a ShareOne API key from your ShareOne account / dashboard (header `X-API-Key`).
2. Add the MCP server to the client config (Cursor / Claude Desktop / other MCP hosts):

```json
{
  "mcpServers": {
    "shareone": {
      "command": "npx",
      "args": ["-y", "@online2311/shareone-mcp"],
      "env": {
        "SHAREONE_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

Cursor may also set `"type": "stdio"`. Default transport is **stdio**; set `MCP_TRANSPORT=http` only for the HTTP endpoint.

Optional env:

- `SHAREONE_BASE_URL` (default `https://s.shareone.vip`)

Install this skill (agents):

```bash
npx skills add online2311/shareone-mcp
# or pin skill + agent:
npx skills add online2311/shareone-mcp --skill shareone-mcp -a cursor -y
```

## Tool routing (pick exactly one)

| Intent | Tool |
| --- | --- |
| Publish/update HTML, Markdown, text, or JSON as a page | `shareone_submit_data` |
| Upload PDF / PPT / Word / other binary | `shareone_submit_binary` |
| Create/update a `remote_url` page, or force-refresh an existing remote share | `shareone_submit_remote_source` |
| Change password / watermark / slug / allow_comments / allow_data only | `shareone_update_metadata` |

Do not re-upload content when the user only wants settings changes — use `shareone_update_metadata`.

## Parameter notes

### `shareone_submit_data`

- `content` (string), `format`: `html` | `markdown` | `text` | `json`
- `json` is wrapped as a fenced Markdown code block before upload; default filename `data.md`
- Optional: `filename` (`.html` / `.md` / `.txt` only), `share_id` (in-place PUT), `custom_slug`, `password`, `watermark`, `allow_comments`, `allow_data`, `idempotency_key`, `unbind_remote`
- Default new pages: `allow_comments` false unless the user asks for comments
- Set `allow_data: true` only when the page needs ShareOne page-data persistence
- Prefer `idempotency_key` for create retries to avoid duplicate shares

### `shareone_submit_binary`

- `filename` required (must **not** be `.html`/`.md`/`.txt`)
- Provide **exactly one** of `base64_content` or `file_path`
  - Agent/cloud without local disk access → `base64_content`
  - Local file on the MCP host → `file_path`
- Optional: `content_type`, `password`, `watermark`, `custom_slug`, `idempotency_key`

### `shareone_submit_remote_source`

- Create/update: pass `remote_url` (and optional `share_id` to rebind)
- Refresh only: `refresh_only: true` **and** `share_id` (no `remote_url` required)
- Optional sharing flags same as page create

### `shareone_update_metadata`

- `share_ref`: share id, slug, or full ShareOne URL
- `resource_type`: `auto` (default) | `page` | `file`
- At least one of: `password`, `watermark`, `custom_slug`, `allow_comments`, `allow_data`
- Empty string for `password` / `watermark` clears that setting

## Error handling

Tools return `isError: true` with JSON body when ShareOne fails. Surface `error_code` and `detail` to the user; do not invent success URLs.

Common codes (non-exhaustive):

- `BAD_REQUEST` / channel misuse (wrong tool or extension)
- `PAYLOAD_TOO_LARGE` (text page UTF-8 limit 16 MiB)
- `CONTENT_REVIEW_REQUIRED` / content rejected — keep existing share; do not bypass
- `NO_SETTINGS_PROVIDED` — metadata call with no fields
- `NOT_REMOTE_BOUND` — refresh on a non-remote share
- Auth / rate-limit errors — check `SHAREONE_API_KEY` and retry policy

On success, use the returned `share_url` / `share_id` as-is; do not hand-build public links.

## Out of scope

Account bind, guest keys, comments, QR, collaborators, download, delete share, Sudowork — not provided by this MCP. Point users to the full ShareOne skill when needed.
