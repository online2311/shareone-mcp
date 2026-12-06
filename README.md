# shareone-mcp

面向「数据提交」的无状态 [Model Context Protocol](https://modelcontextprotocol.io) 服务：把 ShareOne 的文本页 / 二进制 / 远程源 / 元数据更新封装成 4 个 MCP 工具。

基于 TypeScript + `@modelcontextprotocol/sdk` + Zod + Express，Node.js 20+，使用原生 `fetch` / `Buffer`，内存优先，不引入 Sudowork 代理、交互式绑定、二维码或评论监听。

## 工具

| 工具 | 作用 |
| --- | --- |
| `shareone_submit_data` | 文本/页面通道 `POST/PUT /api/v1/pages`（`format`: html / markdown / text / json） |
| `shareone_submit_binary` | 二进制三段式上传（credential → 直传 → confirm），必要时 multipart 回退 |
| `shareone_submit_remote_source` | `remote_url` 创建/更新，或 `refresh_only` 刷新已绑定分享 |
| `shareone_update_metadata` | 更新密码 / 水印 / slug / 开关；`auto` 路由可回退到 files |

## 环境变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `SHAREONE_API_KEY` | ShareOne API Key（请求头 `X-API-Key`） | 必填 |
| `SHAREONE_BASE_URL` | API 根地址 | `https://s.shareone.vip` |
| `MCP_TRANSPORT` | `http` 或 `stdio` | `http` |
| `MCP_BIND_HOST` | HTTP 绑定地址 | `127.0.0.1` |
| `MCP_PORT` | HTTP 端口 | `3100` |
| `MCP_AUTH_TOKEN` | 可选；设置后 `/mcp` 需要 `Authorization: Bearer <token>` | 空 |

stdio 传输的读缓冲默认提高到 **24 MiB**（SDK 默认 10 MiB），以便略超 16 MiB 的页面提交能返回 `PAYLOAD_TOO_LARGE`，而不是直接断开连接。

## 快速开始

```bash
cp .env.example .env
# 编辑 .env，填入 SHAREONE_API_KEY

npm install
npm run build
npm test

# HTTP（默认）
MCP_TRANSPORT=http SHAREONE_API_KEY=... npm start

# stdio（供本地 MCP 客户端拉起）
MCP_TRANSPORT=stdio SHAREONE_API_KEY=... npm run start:stdio
```

### Cursor / MCP 客户端配置示例（stdio）

```json
{
  "mcpServers": {
    "shareone": {
      "command": "node",
      "args": ["/absolute/path/to/shareone-mcp/dist/index.js"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "SHAREONE_API_KEY": "your_api_key_here",
        "SHAREONE_BASE_URL": "https://s.shareone.vip"
      }
    }
  }
}
```

### HTTP 模式

- 监听：`POST http://127.0.0.1:3100/mcp`
- `express.json` limit：`25mb`
- 无状态：每个请求新建 `McpServer` + `StreamableHTTPServerTransport`（`sessionIdGenerator: undefined`）

```bash
curl -sS http://127.0.0.1:3100/healthz
```

## 协议要点（已对照 `sudoprivacy/shareone-skill`）

- 鉴权头：`X-API-Key`
- 页面正文字段名：**`html_content`**（不是 `content` / `html`）
- 自定义短链字段：`custom_slug`
- 文本页扩展：`.html` / `.md` / `.txt`，UTF-8 最大 **16 MiB**
- 新建页默认 `allow_comments: false`（与 skill 脚本一致）
- 二进制：`POST /api/v1/files/credential` → azure `PUT`（`x-ms-blob-type: BlockBlob`）或 s3 multipart POST → `POST /api/v1/files/confirm`
- 有 `Idempotency-Key`，或直传返回 400 且包含 `Direct upload is only supported...` 时，回退 `POST /api/v1/files` multipart
- 远程刷新：`POST /api/v1/pages/{share_id}/refresh`
- 元数据：先 pages；**404** 或 skill 中的 400「only for HTML/Markdown…」时回退 `/api/v1/files/{share_id}`
- 工具失败：`isError: true`，并原样透传 ShareOne JSON 错误体（含 `error_code` / `detail`）

### 与 skill 默认值的差异

| 项 | skill 源码 | 本服务 |
| --- | --- | --- |
| 默认 `SHAREONE_BASE_URL` | `https://shareone.app` | `https://s.shareone.vip`（任务指定；二者均在信任 origin 列表） |
| 元数据回退条件 | 已知 `/s` `/md` 前缀时不回退；裸 ref 时按 400 文案回退 | **auto**：page 类/裸 ref 先 pages，**404 或 400 文案**再回退 files；`/pdf` 等直接 files |

## 开发

```bash
npm run typecheck
npm test
npm run build
```

测试使用 mock `fetch`，不发起真实线上调用。

## 真实 API 冒烟测试

`scripts/live-test.mjs` 通过 MCP Client 在 **stdio** 与 **HTTP（127.0.0.1）** 两种传输下，对四个工具做端到端调用（创建/更新/幂等/远程刷新/元数据/错误路径），并用 HTTP GET / `public-fetch` 校验分享可读性。脚本只从环境变量读取密钥，**不会**把 Key 写进文件或日志。

```bash
npm run build
export SHAREONE_API_KEY=your_api_key_here
# 可选：SHAREONE_BASE_URL=https://s.shareone.vip
# 可选：LIVE_TRANSPORTS=stdio,http   MCP_PORT=3210
npm run test:live
```

默认探测 `https://s.shareone.vip`；若该地址对该 Key 鉴权失败，脚本会回退到 `https://shareone.app`。结束后尽量 `DELETE /api/v1/pages/{share_id}` 清理页面分享（文件分享当前无公开 DELETE，会在输出中列出）。

## License

MIT
