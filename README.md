# shareone-mcp

面向无状态交互的 [Model Context Protocol](https://modelcontextprotocol.io) 服务：将 [`sudoprivacy/shareone-skill`](https://github.com/sudoprivacy/shareone-skill) 的全部无状态能力封装为 **14 个 MCP 工具**，并附带可被 [`npx skills`](https://github.com/vercel-labs/skills) 发现的 Agent Skill。

基于 TypeScript + `@modelcontextprotocol/sdk` + Zod + Express，Node.js 20+，使用原生 `fetch` / `Buffer` 与零依赖内置 QR 编码器，纯无状态设计，不写本地凭据/任务锚点文件，不引入 Sudowork 代理或 `scode` 守护进程。

npm 包：[`@online2311/shareone-mcp`](https://www.npmjs.com/package/@online2311/shareone-mcp)

## 安装

### 1) MCP（推荐：`npx`）

在 Cursor / Claude Desktop / 其他 MCP 客户端的配置里：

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

Cursor 也可显式加上 `"type": "stdio"`。默认传输为 **stdio**；仅在需要 HTTP 时设置 `MCP_TRANSPORT=http`。

> 注：公开下载（`shareone_get_content`）、开放分享评论读取（`shareone_get_comments`）、创建临时访客 Key（`shareone_account` `create_guest_key`）以及本地二维码生成（`shareone_make_qr`）无需配置 `SHAREONE_API_KEY` 即可调用；写操作和 owner 权限接口需环境变量 `SHAREONE_API_KEY` 或工具入参 `api_key`。

可选环境变量：`SHAREONE_BASE_URL`（默认 `https://s.shareone.vip`）。

### 2) Agent Skill（`npx skills add`）

仓库布局符合 Vercel skills CLI：`skills/shareone-mcp/SKILL.md`（frontmatter 含 `name` / `description`）。

```bash
# 从 GitHub（合并到 main 后）
npx skills add online2311/shareone-mcp

# 指定 skill / agent / 非交互
npx skills add online2311/shareone-mcp --skill shareone-mcp -a cursor -y

# 全局安装
npx skills add online2311/shareone-mcp -g --skill shareone-mcp -y
```

也支持本地路径：`npx skills add ./path/to/shareone-mcp --skill shareone-mcp -a cursor -y`。

### 3) 两者配合

1. 用上面的 `mcp.json` 拉起 `@online2311/shareone-mcp`，按需设置 `SHAREONE_API_KEY`。
2. 用 `npx skills add online2311/shareone-mcp` 把使用指引装进 Agent。
3. Agent 按 skill 路由意图，实际动作走 MCP 的 14 个 tools；也可读取 MCP prompt `shareone_usage` 或 resource `shareone://docs/skill`。

## 工具（14 个）

| 工具 | 作用 |
| --- | --- |
| `shareone_submit_data` | 文本/页面通道 `POST/PUT /api/v1/pages`（`format`: html / markdown / text / json，支持 `viewer_scope`） |
| `shareone_submit_binary` | 二进制三段式上传（credential → 直传 → confirm），必要时 multipart 回退 |
| `shareone_submit_remote_source` | `remote_url` 创建/更新，或 `refresh_only` 刷新已绑定分享（校验 `remote_fetch_status`） |
| `shareone_update_metadata` | 更新密码 / 水印 / slug / 评论与数据开关 / `viewer_scope`；`auto` 路由可回退到 files |
| `shareone_get_content` | 查看/下载分享内容（有 Key 先尝试 owner 下载，无 Key 或 401/403/404 自动回退公开下载，支持密码与落盘） |
| `shareone_delete_share` | 软删除分享（`DELETE /api/v1/pages/{ref}`，对页面和文件通用，返回 `cascaded_pointers`） |
| `shareone_update_word_share` | Word 分享（`/word/<id>`）绑定同 owner Word 源链接，或原地替换 `.doc`/`.docx` 正文（<= 16 MiB） |
| `shareone_get_comments` | 读取评论：`list`（默认裁剪大体积 `highlighter_data`）、`summary`、`changes`（增量游标）、`anchor_bindings` |
| `shareone_manage_comment` | 处理评论：`reply`（强制 `state`：`resolved-agree` / `open-disagree` / `open-need-input`）、`update_status`、`delete`、`reattach_anchor` |
| `shareone_manage_collaborators` | 协作者管理：`list` / `add` / `remove`（按 ShareOne 用户名） |
| `shareone_content_review` | 内容正式复核：`submit`、`get`、`wait`（最长 300s 轮询）、`download_content` |
| `shareone_poll_notifications` | 无状态持久通知消费者：`register`、`poll`（默认过滤 `visitor` 事件）、`renew`、`ack`、`release` |
| `shareone_account` | 账号与凭据：`whoami`（`GET /api/v1/me`）、`create_guest_key`、`send_bind_code`、`verify_bind_code` |
| `shareone_make_qr` | 零依赖本地 QR 编码器，输出 viewBox-only `svg`、`path` 或 `json` 矩阵（可选写入 `output_path`） |

另暴露：

- Prompt：`shareone_usage`
- Resource：`shareone://docs/skill`（与 `skills/shareone-mcp/SKILL.md` 同文）

## 环境变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `SHAREONE_API_KEY` | ShareOne API Key（请求头 `X-API-Key`） | 可选（公开读/访客 Key/QR 无需；其余工具可传 `api_key` 覆盖） |
| `SHAREONE_BASE_URL` | API 根地址 | `https://s.shareone.vip` |
| `MCP_TRANSPORT` | `stdio` 或 `http` | `stdio` |
| `MCP_BIND_HOST` | HTTP 绑定地址 | `127.0.0.1` |
| `MCP_PORT` | HTTP 端口 | `3100` |
| `MCP_AUTH_TOKEN` | 可选；设置后 `/mcp` 需要 `Authorization: Bearer <token>` | 空 |

stdio 传输的读缓冲默认提高到 **24 MiB**（SDK 默认 10 MiB），以便略超 16 MiB 的页面提交能返回 `PAYLOAD_TOO_LARGE`，而不是直接断开连接。

## 快速开始（开发）

```bash
cp .env.example .env
# 编辑 .env，填入 SHAREONE_API_KEY

npm install
npm run build
npm test

# stdio（默认）
SHAREONE_API_KEY=... npm start

# HTTP
MCP_TRANSPORT=http SHAREONE_API_KEY=... npm run start:http
```

### HTTP 模式

- 监听：`POST http://127.0.0.1:3100/mcp`
- `express.json` limit：`25mb`
- 无状态：每个请求新建 `McpServer` + `StreamableHTTPServerTransport`（`sessionIdGenerator: undefined`）

```bash
curl -sS http://127.0.0.1:3100/healthz
```

## 协议要点（已对照 `sudoprivacy/shareone-skill`）

- 鉴权头：`X-API-Key`（跨源重定向自动剥离认证头，禁止跨源携带请求体或 HTTPS 降级 HTTP 重定向）
- 页面正文字段名：**`html_content`**（不是 `content` / `html`）
- 自定义短链字段：`custom_slug`；访问范围：`viewer_scope`（`link` | `owner_and_collaborators`）
- 文本页扩展：`.html` / `.htm` / `.md` / `.markdown` / `.txt`，UTF-8 最大 **16 MiB**
- 新建页默认 `allow_comments: false`（与 skill 脚本一致）
- 下载：`GET /api/v1/shares/{ref}/download`（owner）优先，遇 401/403/404 或 `public_only` 回退 `/api/v1/public-download`（有密码走 `POST`）；识别 `X-ShareOne-Content-Type` 与 `X-Remote-Source-URL`
- 二进制：`POST /api/v1/files/credential` → azure `PUT`（`x-ms-blob-type: BlockBlob`）或 s3 multipart POST → `POST /api/v1/files/confirm`；有 `Idempotency-Key` 或直传不支持时回退 `POST /api/v1/files` multipart
- Word 更新：绑定源 `PUT /api/v1/files/{ref}`，正文替换 `PUT /api/v1/files/{ref}/content`
- 远程刷新：`POST /api/v1/pages/{share_id}/refresh`，校验 `remote_fetch_status`（`error` / `busy` 抛结构化错误）
- 元数据：先 pages；**404** 或 skill 中的 400「only for HTML/Markdown…」时回退 `/api/v1/files/{share_id}`
- 评论：`GET /api/v1/shares/{ref}/comments`（及 `/summary`、`/changes`、`/{id}/anchor-bindings`）、`POST /comments`（`author_role: "agent"` + 必填 `state`）、`PUT /comments/{id}/status`、`DELETE /comments/{id}`
- 工具失败：`isError: true`，并原样透传 ShareOne JSON 错误体（含 `error_code` / `detail` / `retry_after`）

### 与完整 skill 的差异

| 项 | `sudoprivacy/shareone-skill` | 本服务 |
| --- | --- | --- |
| 默认 `SHAREONE_BASE_URL` | `https://shareone.app` | `https://s.shareone.vip` |
| 无状态能力面 | 发布/下载/删除/Word/评论/协作者/审核/通知拉取/账号/QR | **已全部补全（14 个 MCP 工具）** |
| 有状态本地宿主特性 | `.shareone_credentials`、`.shareone_active_task`、`.shareone_history.json`、Sudowork 代理、`scode` 常驻进程 | 刻意不引入，保持纯无状态 MCP |
| 元数据回退 | 已知前缀策略 | **auto**：page/裸 ref 先 pages，404 或 400 文案再回退 files |

## 开发

```bash
npm run typecheck
npm test
npm run build
```

测试使用 mock `fetch`，不发起真实线上调用。

## 真实 API 冒烟测试

```bash
npm run build
export SHAREONE_API_KEY=your_api_key_here
npm run test:live
```

## License

MIT
