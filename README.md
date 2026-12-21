<p align="center">
  <img src="./public/inkstone-logo.svg" width="112" height="112" alt="Inkstone project logo" />
</p>

<h1 align="center">Inkstone</h1>

<p align="center">
  A self-hosted Markdown notebook for writing, organizing, syncing, and backing up personal knowledge.
</p>

<p align="center">
  <a href="./README_ZH.md">中文</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./LICENSE">LGPL-3.0-only</a> ·
  <a href="https://inkstone-demo.pages.dev/">Demo</a>
</p>

## About

This [personal fork](https://github.com/fuzzbuster/inkstone) includes selected upstream fixes and drawing support. See [FORK.md](./FORK.md) for the integration scope and local verification instructions. The original project is [shuaiplus/inkstone](https://github.com/shuaiplus/inkstone).

Inkstone is a browser-based notebook that runs on Cloudflare Workers. Notes always remain plain Markdown text; on top of that foundation, the application provides focused writing, live preview, lexical and optional semantic search, bidirectional links, offline editing, multi-device synchronization, private AI access, public sharing, and off-site backups.

It is a complete self-hosted application. The deployer retains control of the database, attachments, and runtime environment.

Every new account receives two starter notes: English and Simplified Chinese, or English and Vietnamese when the account is created in Vietnamese. The browser-only demo reuses the same note content; refreshing the page restores these two starter notes instead of loading a separate set of demo data.

## Features

| Area | Included |
| --- | --- |
| Writing | CodeMirror 6 editor, independently editable note titles, **two-note editor groups**, per-group editor/split/preview layouts, synchronized scrolling, outline, **focus mode**, **typewriter mode**, **autosave**, and **version history** |
| Markdown | GFM tables and task lists, footnotes, Obsidian-style comments, WikiLinks, embeds, block IDs, callouts, details blocks, tabs, **math**, **Mermaid diagrams**, **Excalidraw drawings**, **PrismJS syntax highlighting**, and **Front Matter** |
| Organization | Nested folders with drag-and-drop ordering, inline tags, favorites, pinning, archive, trash, **wiki links**, backlinks, block references, note embeds, and a relationship graph |
| Search | D1 FTS5 **full-text search** with Chinese indexing, filters, recent notes, command-palette navigation, and optional private **semantic/hybrid search** powered by Workers AI |
| **MCP** | Private remote MCP, OAuth 2.1 with PKCE, revocable `ink_...` API keys, standard `search`/`fetch`, bounded reads, revision-safe writes, separate trash permission, and per-account grant management |
| Reliability | Installable PWA, offline app launch, browser-side cache, **offline write queue and optimistic concurrency control**, immediate local mutations with rollback, stale-sync protection, conflict copies, realtime notifications, and elected-tab polling fallback |
| Sharing | Public note links with optional access passwords and expiration dates |
| Portability | JSON and ZIP exports, directly readable **Markdown**, attachment export, and **manual or scheduled WebDAV/S3 backups** |
| Interface | **Desktop and mobile layouts**, **dark/light themes**, accent colors, Simplified Chinese, English, Vietnamese, and owner-only update notifications |

New MCP API keys default to read access. Grant `notes:share` to manage public links and `attachments:delete` to permanently remove attachments. Reconnect OAuth clients or issue new API keys with these permissions when needed. MCP accepts requests up to 12 MiB and attachments up to 8 MiB.

## Drawings in notes

Choose **New drawing** beside **New note** or in the command palette to create a drawing-only note that opens directly on the canvas. Save keeps the canvas open; close it to return to the read-only preview, where normal note actions such as sharing and version history are available.

Choose **Insert drawing** from the command palette or the editor's **Code and diagrams** menu to embed a drawing in a Markdown note. Save to store the drawing as an `excalidraw` Markdown fence. Select **Edit drawing** in the preview to reopen it. Public links display a read-only drawing.

Images stay inside the drawing, so Markdown exports and backups are self-contained. Encoded images are limited to 1 MB per drawing, and the full note is limited to 1.9 MB. The drawing editor is available offline after the app finishes preparing its offline cache; browsing the online Excalidraw library still requires a connection.

## Data storage

| Component | Purpose |
| --- | --- |
| Cloudflare D1 | Accounts, notes, folders, tags, settings, versions, shares, lexical indexes, per-account AI embeddings, and background indexing queues |
| Cloudflare R2 or Workers KV | Attachment and uploaded-avatar binaries through the `FILES` or `FILES_KV` binding |
| Workers KV `OAUTH_KV` | OAuth client registrations, authorization codes, access and refresh tokens, and grants; note bodies are not stored here |
| Workers AI `AI` binding | Optional embedding generation for semantic search; unavailable deployments continue to use lexical search |
| Browser IndexedDB | Local cache and pending offline writes |
| `SyncHub` Durable Object | Realtime change notifications between active clients |
| `CredentialVault` Durable Object | Isolated storage for the key used to encrypt backup credentials |
| WebDAV or S3 storage | User-configured off-site backups |

## Deployment

1. Fork the Inkstone repository to your GitHub account.
2. Open [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create).
3. Select **Continue with GitHub**, then choose your forked repository.
4. For R2 mode, set the build command to `npm run build` and the deploy command to `npm run deploy`.
   - To use KV mode, change the deploy command to `npm run deploy:kv`.
5. After deployment completes, open the generated Workers URL.

Existing databases are upgraded automatically through versioned, idempotent migrations. Keep a current backup before updating any self-hosted deployment. When a newer stable Inkstone release is available, the owner receives a focused reminder without interrupting regular members.

## Optional R2 note bodies

Inkstone defaults to storing current Markdown bodies in D1. To store them in R2, add the following binding to the Wrangler configuration you deploy. Use a bucket dedicated to note bodies and to this D1 database.

```toml
[[r2_buckets]]
binding = "NOTE_BODIES"
bucket_name = "inkstone-note-bodies"
```

Add `NOTE_BODY_BACKEND = "r2"` under the existing `[vars]` section. New and edited bodies use the bucket immediately. The scheduled maintenance task migrates existing bodies in batches. During the migration, the application reads each row from its current location. D1 still holds metadata, search indexes, and version history. Either attachment configuration works with this option.

Backups, exports, and fallback full-body search may read many R2 objects in one request. These reads count toward the Worker's subrequest budget.

To move back, set `NOTE_BODY_BACKEND = "d1"` and keep the R2 binding during migration. Check `SELECT COUNT(*) FROM notes WHERE content_key IS NOT NULL` in D1. Once the result is zero, the next deployment can omit the binding. Take a current Inkstone export before switching and keep the bucket private. Older application builds need the bodies back in D1 before they can read them.

Use `npm run dev:body-r2` to try this configuration with local Workerd storage.

## Save external images

Add the secret `EXTERNAL_IMAGE_IMPORT_ENABLED` with the value `true` to the deployed Cloudflare Worker. Keep it unset in local workerd, where Cloudflare's outbound IP protections are unavailable. The Worker needs an R2 or KV attachment binding.

Open a note and choose **More actions → Save external images locally**. Inkstone imports up to 12 HTTPS image addresses per action. It stores successful downloads as private attachments and leaves other addresses intact. Export the note as Markdown to download a ZIP with its attachments.

## Use a self-hosted image host

1. Enable the API in a Lsky Pro 2 installation and create an API token for the account that will own uploaded images.
2. Set the Worker secret `LSKY_PRO_UPLOAD_URL` to the public HTTPS upload endpoint, such as `https://images.example.com/api/v1/upload`.
3. Store the API token as a Worker secret named `LSKY_PRO_TOKEN`. In the Cloudflare dashboard, choose the secret type. With Wrangler, run `npx wrangler secret put LSKY_PRO_TOKEN` using your deployment's configuration.
4. Open a note in editing mode and select **More actions → Upload a public image**. Confirm the visibility and choose an image.

The upload stores the image in Lsky Pro and adds its public HTTPS link to the note. Anyone with the image link can open it. Manage these files in Lsky Pro. Inkstone exports and backups retain their URLs. The regular attachment picker, paste, and drag and drop continue to use private R2 or KV attachments.

## Exports and backups

- JSON export preserves legacy structured notebook data for re-import.
- ZIP export and remote backups use the same verified Markdown snapshot format, including readable notes, archived and trashed notes, attachments, and a completion marker.
- Remote backup targets support WebDAV and S3-compatible storage, with duplicate attachment content stored only once inside each snapshot.
- Large backups can be restored by selecting the backup folder, without loading one complete archive into memory.
- Multiple targets can be configured and run manually or on a schedule.
- Login passwords, active sessions, share passwords, and backup-service credentials are not included in exports.

### Share a cron trigger with NodeWarden

Inkstone uses one Cloudflare Cron Trigger at minutes 0, 15, and 45 of each UTC hour. If you deploy both apps in the same Cloudflare account, NodeWarden's existing five-minute trigger can also run Inkstone's scheduled work.

1. In NodeWarden's Wrangler configuration, add `rpc` to the top-level `compatibility_flags` if `compatibility_date` is earlier than `2024-04-03`. For a configuration with no flags, use `compatibility_flags = ["rpc"]`.
2. Add the service binding below. Set `service` to the deployed Inkstone Worker's name.
3. Add `INKSTONE_MAINTENANCE: { runAt(scheduledTime: number): Promise<boolean> }` to NodeWarden's environment type. At the start of its `scheduled` handler, call `ctx.waitUntil(Promise.resolve(env.INKSTONE_MAINTENANCE.runAt(controller.scheduledTime)))`. The binding ignores other minutes.
4. After the binding works, set `crons = []` under `[triggers]` in the Inkstone Wrangler configuration you deploy.

```toml
[[services]]
binding = "INKSTONE_MAINTENANCE"
service = "inkstone"
entrypoint = "InkstoneMaintenance"
```

## Owner password recovery

If the owner forgets their password, run the recovery command from a checkout with the instance's Wrangler configuration and installed dependencies. The command prompts for the replacement password and revokes the account's web sessions and MCP credentials. Changing the password in settings also revokes MCP credentials, so connected clients must authorize again or use a new API key.

```bash
npm run reset-owner-password -- OWNER_USERNAME --remote --config wrangler.toml
```

Use `wrangler.kv.toml` or the generated deployment configuration if it points to your database. Omit `--remote` for the local development database. Inkstone stores password hashes in D1. For an account using two-factor authentication, sign in with the replacement password and an authenticator code or recovery code.

## Development and verification

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the local Worker and client |
| `npm run dev:kv` | Start locally with the KV attachment configuration |
| `npm run dev:demo` | Start the reset-on-refresh browser-only demo |
| `npm run typecheck` | Run TypeScript project checks |
| `npm run test:unit` | Run the Vitest unit test suite |
| `npm run test:local` | Run repository checks, all build modes, and API tests against disposable R2 and KV instances |
| `npm run i18n:check` | Verify message and placeholder parity across all locale resources |
| `npm run comments:check` | Enforce the source-comment policy |
| `npm run build` | Type-check and create a production build |
| `npm run deploy:kv` | Build and deploy with `wrangler.kv.toml` |
| `npm run deploy:demo` | Build and deploy the static browser-only demo |
| `npm run test:e2e` | Exercise the API against a running disposable local instance |

The end-to-end script creates, changes, and deletes data at `http://localhost:7712`. Run it only against a fresh local state dedicated to testing.

## Repository layout

```text
src/
├── client/   React interface, editor, preview, and local state
├── shared/   Shared types, limits, locale resources, and Markdown utilities
└── worker/   Hono API, authentication, D1 access, sync, sharing, and backups
public/       Static assets
scripts/      Repository checks and end-to-end verification scripts
tests/        Cross-module regression tests
```

## Security and contributions

Read [`SECURITY.md`](./SECURITY.md) before reporting a vulnerability. Development setup and contribution requirements are documented in [`CONTRIBUTING.md`](./CONTRIBUTING.md).

## License

Inkstone is distributed under the [GNU Lesser General Public License v3.0 only](./LICENSE), using the SPDX identifier `LGPL-3.0-only`.

The drawing editor uses [Excalidraw](https://github.com/excalidraw/excalidraw). See the [Excalidraw and font notices](./public/excalidraw-notices.txt) for their separate licenses.
