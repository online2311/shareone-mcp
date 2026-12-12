---
name: shareone-mcp
description: Publish, read/download, update, delete, and manage ShareOne shares, comments, collaborators, content reviews, durable notification consumers, accounts, and QR codes via the shareone-mcp MCP server.
---

# ShareOne MCP

Stateless MCP implementation of the full ShareOne skill capability surface (`sudoprivacy/shareone-skill`), exposed as 14 cohesive tools.

## Prerequisites: configure the MCP server

1. Set `SHAREONE_API_KEY` from your ShareOne account/dashboard (or mint a temporary guest key via `shareone_account` `action: "create_guest_key"`).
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

Default transport is **stdio**; set `MCP_TRANSPORT=http` only for the HTTP endpoint.
Optional env: `SHAREONE_BASE_URL` (default `https://s.shareone.vip`).
Anonymous/public operations (`shareone_get_content` public download, `shareone_get_comments` on open shares, `shareone_account` `create_guest_key`, and offline `shareone_make_qr`) work without `SHAREONE_API_KEY`. Every network tool also accepts an optional per-call `api_key` override.

## Tool routing

| Intent | Tool |
| --- | --- |
| Publish or update HTML, Markdown, text, or JSON page | `shareone_submit_data` |
| Upload PDF / PPT / Word / binary file | `shareone_submit_binary` |
| Bind/update `remote_url` page, or refresh a remote share | `shareone_submit_remote_source` |
| Change password / watermark / slug / allow_comments / allow_data / viewer_scope only | `shareone_update_metadata` |
| Read or download ShareOne link content (owner or public) | `shareone_get_content` |
| Soft-delete a share (page or file) | `shareone_delete_share` |
| Bind Word pointer or replace `.doc`/`.docx` base in place | `shareone_update_word_share` |
| View comments, summary, incremental changes, or anchor bindings | `shareone_get_comments` |
| Reply to comment (with mandatory stance), update status, delete, or reattach anchor | `shareone_manage_comment` |
| List, add, or remove share collaborators | `shareone_manage_collaborators` |
| Submit, poll/wait, or download formal content review candidates | `shareone_content_review` |
| Register, poll, renew, ack, or release durable notification consumer leases | `shareone_poll_notifications` |
| Validate API key (`whoami`), create guest key, or bind email | `shareone_account` |
| Generate zero-dependency SVG/path/JSON QR code | `shareone_make_qr` |

Do not re-upload content when the user only wants settings changes — use `shareone_update_metadata`.

## Key workflows & parameter rules

### Publishing & updates
- **`shareone_submit_data`**: `format`: `html` | `markdown` | `text` | `json` (wrapped as fenced Markdown, default `data.md`). Pass `share_id` for in-place `PUT`. Default `allow_comments` is `false` on new pages; omit unspecified flags on `PUT`.
- **`shareone_submit_binary`**: `filename` required (not `.html`/`.md`/`.txt`). Provide **exactly one** of `base64_content` or `file_path`. Uses credential → Azure/S3 direct upload → confirm, with automatic multipart fallback.
- **`shareone_submit_remote_source`**: Pass `remote_url` to bind/rebind, or `refresh_only: true` + `share_id` to force refetch. Surfaces `REMOTE_SOURCE_BUSY` / `REMOTE_SOURCE_UNAVAILABLE` / `remote_error_code` if `remote_fetch_status` is `error` or `busy`.
- **`shareone_update_word_share`**: For `/word/<id>` shares. Provide **exactly one** of `remote_url` (`https://<trusted-host>/word/<id>`), `file_path`, or `base64_content` + `filename` (`.doc`/`.docx`, <= 16 MiB).

### Reading & deleting shares
- **`shareone_get_content`**: Tries owner download (`GET /api/v1/shares/{ref}/download`) when an API key is available, automatically falling back to public download (`/api/v1/public-download`, using `POST` when `password` is supplied) on `401`/`403`/`404` or when `public_only: true`. If `remote_source_url` / `edit_hint: "EDIT_AT_SOURCE"` is returned, edit at the source rather than overwriting the cache.
- **`shareone_delete_share`**: Soft-deletes via `DELETE /api/v1/pages/{ref}` (works for both pages and files). Check `cascaded_pointers` in the response and inform the user of any invalidated pointer links.

### Viewing & processing comments
- **View only** (`shareone_get_comments`): Do **not** modify source files or comment statuses unless the user explicitly asks to process comments. Supports `mode`: `list` (default, strips bulky `highlighter_data` unless `include_highlighter_data: true`), `summary`, `changes` (`cursor`, `limit`), and `anchor_bindings` (`comment_id`).
- **Process feedback loop** (owner API key required):
  1. Claim before editing: `shareone_manage_comment` `action: "update_status"`, `status: "in_progress"`.
  2. Fetch source via `shareone_get_content` and check `remote_source_url`.
  3. Update in place: `shareone_submit_data` with `share_id` (or update source repo + `shareone_submit_remote_source` `refresh_only: true`). Never create a new share when fixing comments.
  4. Reply with mandatory `state` via `shareone_manage_comment` `action: "reply"`:
     - `resolved-agree`: understood, agreed, and fixed (`resolved`)
     - `open-disagree`: disagreed with explanation (keeps `open` — never unilaterally `dismiss` a valid disagreement)
     - `open-need-input`: blocked or needs human clarification (keeps `open`)
  5. Only `dismiss` irrelevant/spam comments after explicit owner confirmation.
  6. Only use `reattach_anchor` when the user explicitly selected and confirmed a replacement target (`expected_revision`, `replacement`).

### Collaborators, content review, notifications, account, QR
- **`shareone_manage_collaborators`**: `action`: `list` | `add` | `remove` with ShareOne `usernames` (not API keys).
- **`shareone_content_review`**: When publishing returns `CONTENT_REVIEW_REQUIRED`, `submit` an immutable `remote_url` candidate, then `get` or `wait` (up to 300s per call; repeat if `wait_timed_out: true`), or `download_content`.
- **`shareone_poll_notifications`**: Stateless consumer lease API (`register` → `poll` → `renew`/`ack`/`release`). By default `poll` filters `events` to `actor_role === "visitor"` (set `all_actors: true` for all).
- **`shareone_account`**: `whoami` (`GET /api/v1/me`), `create_guest_key` (`POST /api/v1/agent-guest-key`, returns key without writing local files), `send_bind_code`, `verify_bind_code` (6-digit code).
- **`shareone_make_qr`**: Local zero-dependency QR encoder (`svg`, `path`, `json`). Generates viewBox-only SVG with no external dependencies.

## Error handling

Tools return `isError: true` with JSON body containing `error_code` and `detail` (and `retry_after` when present). Surface `error_code` and `detail` directly; do not invent success URLs.

## Intentionally omitted (stateless MCP boundary)

Local stateful files (`.shareone_credentials`, `.shareone_active_task`, `.shareone_history.json`), Sudowork local auth-proxy integration, and long-running `scode` watcher daemon spawning are intentionally omitted from this stateless MCP server.
