<p align="center">
  <img src="./public/inkstone-logo.svg" width="112" height="112" alt="Inkstone 项目 Logo" />
</p>

<h1 align="center">Inkstone</h1>

<p align="center">
  一套用于写作、整理、同步和备份个人知识的自托管 Markdown 笔记应用。
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./CONTRIBUTING.md">参与开发</a> ·
  <a href="./LICENSE">LGPL-3.0-only</a> ·
  <a href="https://inkstone-demo.pages.dev/">在线体验</a>
</p>

## 项目简介

Inkstone 是运行在 Cloudflare Workers 上的浏览器笔记本。笔记始终是普通 Markdown 文本；在此基础上，应用提供专注写作、实时预览、关键词与可选语义搜索、双链导航、离线编辑、多设备同步、私有 AI 接入、公开分享和异地备份。

它是一套需要自行部署的完整应用，数据库、附件和运行环境都由部署者掌控。

每个新账号都会获得两篇起始笔记：简体中文版和英文版。使用越南语创建账号时，则获得越南语版和英文版。纯前端体验版复用这些笔记内容，刷新后会恢复起始笔记。


## 主要功能

| 范围 | 已实现能力 |
| --- | --- |
| 写作 | CodeMirror 6 编辑器、可独立编辑的笔记标题、**桌面双笔记窗格**、各窗格独立的编辑/分栏/预览布局、双向滚动、大纲、**专注模式**、**打字机模式**、**自动保存**、**版本历史** |
| Markdown | GFM 表格与任务列表、脚注、Obsidian 风格注释、WikiLink、嵌入、块 ID、Callout、折叠块、标签页、**数学公式**、**Mermaid**、**PrismJS 代码高亮**、**Front Matter** |
| 整理 | 支持拖拽排序的多级文件夹、正文标签、收藏、置顶、归档、回收站、**Wiki 双链**、反向链接、块引用、笔记嵌入、关系图谱 |
| 搜索 | 基于 D1 FTS5 的全**文搜索**、中文索引、条件筛选、最近笔记、命令面板，以及由 Workers AI 提供的可选私有**语义/混合搜索** |
| **MCP** | 私有远程 MCP、带 PKCE 的 OAuth 2.1、可撤销的 `ink_...` API Key、标准 `search`/`fetch`、分段读取、版本安全写入、独立回收站权限和账号级授权管理 |
| 可靠性 | 可安装 PWA、离线启动、浏览器本地缓存、**离线写入队列与乐观并发控制**、常用操作立即本地生效并可失败回滚、过期同步保护、冲突副本、实时通知和主标签页轮询降级 |
| 分享 | 可设置访问口令和有效期的公开笔记链接 |
| 可迁移性 | JSON 与 ZIP 导出、可直接阅读的 **Markdown**、附件导出、**手动或定时 WebDAV/S3 备份** |
| 界面 | **桌面与移动布局**、**深浅主题**、强调色、简体中文、英文和越南语，以及仅站长可见的版本更新提醒 |

新建 MCP API 密钥默认只读。账号可在 MCP 设置中分别开启或关闭编辑、移入回收站、公开分享和永久删除附件。客户端仍需获得对应授权。管理公开链接需要 `notes:share`，永久删除附件需要 `attachments:delete`。要增加权限，请重新授权 OAuth 客户端或创建新的 API 密钥。MCP 请求上限为 12 MiB，单个附件上限为 8 MiB。

## 数据存放位置

| 组件 | 用途 |
| --- | --- |
| Cloudflare D1 | 账号、笔记、文件夹、标签、设置、版本、分享、关键词索引、按账号隔离的 AI 向量和后台索引队列 |
| Cloudflare R2 或 Workers KV | 通过 `FILES` 或 `FILES_KV` 绑定存放附件及上传头像的二进制 |
| Workers KV `OAUTH_KV` | OAuth 客户端注册、授权码、访问令牌、刷新令牌和授权记录；不存放笔记正文 |
| Workers AI `AI` 绑定 | 可选生成语义搜索向量；未配置时继续使用关键词搜索 |
| 浏览器 IndexedDB | 本地缓存与尚未上传的离线写入 |
| `SyncHub` Durable Object | 在线客户端之间的实时变更通知 |
| `CredentialVault` Durable Object | 隔离保存用于加密备份凭据的密钥 |
| WebDAV 或 S3 存储 | 用户自行配置的异地备份 |

## 部署教程

1. Fork Inkstone 仓库到自己的 GitHub 账号
2. 进入 [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create)
3. 选择 Continue with GitHub 并选择你的仓库
4. 使用 R2 时，构建命令填 `npm run build`，部署命令填 `npm run deploy`
   - 如果你打算用 KV 模式，把部署命令改成 `npm run deploy:kv`
5. 等部署完成后，打开生成的 Workers 域名

现有数据库会通过带版本号、可重复安全执行的迁移自动升级。自托管实例更新前仍建议保留一份最新备份；发现新的稳定版本时，只有站长会收到专门的更新提醒，不会打扰普通成员。

## 可选的 R2 正文存储

Inkstone 默认把笔记的当前正文存入 D1。要启用 R2，请在部署使用的 Wrangler 配置中增加下列绑定，并为本实例的 D1 数据库使用独立的正文桶。

```toml
[[r2_buckets]]
binding = "NOTE_BODIES"
bucket_name = "inkstone-note-bodies"
```

在现有的 `[vars]` 下添加 `NOTE_BODY_BACKEND = "r2"`。新建和编辑的正文立即写入 R2，已有正文由定时任务分批迁移。迁移期间每篇笔记按当前所在位置读取。元数据、搜索索引和版本历史保存在 D1。附件选用 R2 或 KV 均可。

备份、导出和全文搜索的回退路径可能在一次请求中读取多个 R2 对象，这些读取计入 Worker 的子请求配额。

如需切回，将 `NOTE_BODY_BACKEND` 设为 `"d1"`，迁移期间保留 R2 绑定。在 D1 执行 `SELECT COUNT(*) FROM notes WHERE content_key IS NOT NULL`，确认结果为 0 后，下次部署即可移除绑定。切换前导出一份最新备份，正文桶请设为私有。回退到旧版应用前也需先把正文迁回 D1。

本地可通过 `npm run dev:body-r2` 使用 Workerd 验证。

## 保存外链图片

在已部署的 Cloudflare Worker 上添加密钥 `EXTERNAL_IMAGE_IMPORT_ENABLED`，值填 `true`。本地 workerd 没有 Cloudflare 的出站 IP 防护，请保持该变量未设置。Worker 需要绑定 R2 或 KV 附件存储。

打开笔记，选择 **更多操作 → 将外链图片保存为附件**。每次处理最多 12 个 HTTPS 图片地址，下载成功的图片保存为私有附件，其余地址保持原样。导出为 Markdown 时，附件会包含在 ZIP 中。

## 上传到公开图床

在 Worker 现有的 `[vars]` 下设置 `IMAGE_HOST_PROVIDER`，每个部署选择一个图床。各后端的配置统一使用 `IMAGE_HOST_<PROVIDER>_*`。令牌、Client ID 和访问密钥存为 Cloudflare Worker 密钥。

| 后端 | Worker 配置 |
| --- | --- |
| `lsky` | `IMAGE_HOST_LSKY_UPLOAD_URL` 填兰空图床 Lsky Pro 2 的公开 HTTPS 接口，路径以 `/api/v1/upload` 结尾。API 令牌存入 `IMAGE_HOST_LSKY_TOKEN`。 |
| `s3` | 设置 `IMAGE_HOST_S3_ENDPOINT`、`IMAGE_HOST_S3_BUCKET`、`IMAGE_HOST_S3_REGION` 和 `IMAGE_HOST_S3_PUBLIC_BASE_URL`。凭据存入 `IMAGE_HOST_S3_ACCESS_KEY_ID` 和 `IMAGE_HOST_S3_SECRET_ACCESS_KEY`。路径风格端点使用 `IMAGE_HOST_S3_PATH_STYLE=true`。通过 `IMAGE_HOST_S3_KEY_PREFIX` 可修改默认的 `inkstone` 前缀。 |
| `github` | `IMAGE_HOST_GITHUB_REPO` 填公开仓库 `owner/repo`。把有 Contents 写权限的令牌存入 `IMAGE_HOST_GITHUB_TOKEN`。用 `IMAGE_HOST_GITHUB_BRANCH` 可覆盖仓库默认分支，用 `IMAGE_HOST_GITHUB_PATH` 可修改默认的 `inkstone` 目录。单张上限 10 MiB。 |
| `smms` | 把 SM.MS 或 S.EE 的 API 令牌存入 `IMAGE_HOST_SMMS_TOKEN`。`IMAGE_HOST_SMMS_DOMAIN` 默认是 `s.ee`，也可设为 `sm.ms` 或 `smms.app` 使用旧接口。 |
| `imgur` | 把应用的 Client ID 存入 `IMAGE_HOST_IMGUR_CLIENT_ID`，上传使用 Imgur 的匿名接口。 |
| `picgo-cloud` | 把 PicGo Cloud 账户令牌存入 `IMAGE_HOST_PICGO_CLOUD_TOKEN`。上传受该账户的套餐和配额限制。 |

S3 的上传端点接收签名请求，公开基址按对象键提供 HTTPS 访问。Cloudflare R2 的地区设为 `auto`，使用独立桶并为其配置公开自定义域名。

打开笔记的编辑模式，选择 **更多操作 → 上传公开图片**，确认可见性后选图。Inkstone 插入公开 HTTPS 链接，文件在图床侧管理。导出与备份会保留链接。普通附件选择、粘贴和拖放继续使用 R2 或 KV 私有附件。

## 导出与备份

- JSON 导出保留可重新导入的旧版结构化笔记数据。
- ZIP 导出与远程备份使用同一套可校验的 Markdown 快照，包含可读正文、归档笔记、回收站笔记、附件和完整性标记。
- 远程备份支持 WebDAV 与 S3 兼容存储，同一快照内内容相同的附件只保存一份。
- 大型备份可直接选择备份文件夹分批恢复，不必把整包一次装入内存。
- 可以配置多个目标，并选择手动执行或定时运行。
- 登录密码、活动会话、分享口令和备份服务凭据不会进入导出文件。

### 与 NodeWarden 共用定时触发器

Inkstone 使用一个 Cloudflare Cron Trigger，在每个 UTC 整点和第 15、45 分钟运行。如果两个 Worker 都部署在同一 Cloudflare 账户，可以用 NodeWarden 现有的五分钟触发器一并运行 Inkstone 的定时任务。

1. 如果 NodeWarden Wrangler 配置的 `compatibility_date` 早于 `2024-04-03`，在顶层 `compatibility_flags` 中加入 `rpc`。如果当前没有兼容性标志，使用 `compatibility_flags = ["rpc"]`。
2. 添加下方的服务绑定。把 `service` 设为实际部署的 Inkstone Worker 名称。
3. 在 NodeWarden 的环境类型中添加 `INKSTONE_MAINTENANCE: { runAt(scheduledTime: number): Promise<boolean> }`，然后在其 `scheduled` 处理函数开头调用 `ctx.waitUntil(Promise.resolve(env.INKSTONE_MAINTENANCE.runAt(controller.scheduledTime)))`。绑定在其它分钟直接返回。
4. 确认绑定能运行后，将部署所用的 Inkstone Wrangler 配置中 `[triggers]` 下的 `crons` 设为 `[]`。

```toml
[[services]]
binding = "INKSTONE_MAINTENANCE"
service = "inkstone"
entrypoint = "InkstoneMaintenance"
```

## 恢复管理员密码

如果 owner 忘记密码，请在已安装依赖的项目目录中，使用部署实例的 Wrangler 配置运行恢复命令。命令会提示输入新密码，并吊销该账号的网页会话和 MCP 凭据。在设置中修改密码也会吊销 MCP 凭据，已连接的客户端需要重新授权或换用新的 API 密钥。

```bash
npm run reset-owner-password -- OWNER_USERNAME --remote --config wrangler.toml
```

根据部署实例的 D1 绑定选择 `wrangler.toml`、`wrangler.kv.toml` 或构建生成的部署配置。操作本地开发数据库时省略 `--remote`。密码哈希保存在 D1。启用了双重验证的账号登录时还需提交验证码或恢复码。

## 开发与验证

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动本地 Worker 和前端 |
| `npm run dev:kv` | 使用 KV 附件配置启动本地环境 |
| `npm run dev:demo` | 启动刷新即重置的纯前端体验版 |
| `npm run typecheck` | 执行 TypeScript 项目检查 |
| `npm run test:unit` | 运行 Vitest 单元测试 |
| `npm run i18n:check` | 检查所有语言资源的键和占位符是否一致 |
| `npm run comments:check` | 检查源码注释规范 |
| `npm run build` | 类型检查并生成生产构建 |
| `npm run deploy:kv` | 使用 `wrangler.kv.toml` 构建并部署 |
| `npm run deploy:demo` | 构建并部署纯静态体验版 |
| `npm run test:e2e` | 对正在运行的临时本地实例执行 API 端到端测试 |

端到端脚本会在 `http://localhost:7712` 创建、修改并删除数据，只能对专门用于测试的全新本地状态运行。

## 目录结构

```text
src/
├── client/   React 界面、编辑器、预览和本地状态
├── shared/   共享类型、限制、语言资源和 Markdown 工具
└── worker/   Hono API、认证、D1 访问、同步、分享和备份
public/       静态资源
scripts/      仓库检查与端到端验证脚本
tests/        跨模块回归测试
```

## 安全与参与开发

报告安全问题前请阅读 [`SECURITY.md`](./SECURITY.md)。开发环境和贡献要求见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

## 许可证

Inkstone 使用 [GNU Lesser General Public License v3.0 only](./LICENSE)，SPDX 标识为 `LGPL-3.0-only`。
