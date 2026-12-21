# Personal fork

This fork integrates selected upstream pull requests with minimal application changes and a repeatable local verification command. Publish updates only to [fuzzbuster/inkstone](https://github.com/fuzzbuster/inkstone).

## Integration scope

The starting point is upstream commit `f59087f66e8c524c465eb7a7ec9ab7883057af02`. All merge orders produce the same file tree. The selected order validates the small fixes before the larger feature.

| Order | Upstream pull request | Included change |
| --- | --- | --- |
| 1 | [41](https://github.com/shuaiplus/inkstone/pull/41) | Isolate Mermaid measurements from reduced-motion transitions |
| 2 | [71](https://github.com/shuaiplus/inkstone/pull/71) | Count tag associations before looking up notes, with unchanged filtering |
| 3 | [69](https://github.com/shuaiplus/inkstone/pull/69) | Embedded drawings, dedicated drawing notes, Vietnamese localization, and local drawing assets |

The original five commits retain their authors and source commit references. This fork also points repository links and update checks to its own repository.

Two pre-existing end-to-end test assumptions were corrected. The FTS test waits for background indexing before asserting FTS ranking. The streamed upload fixture exceeds the current 25 MiB attachment limit. Both retain their original result and error-code assertions. API regression checks cover active, archived, deleted, empty, and account-isolated tag counts.

Settings pages subscribe to completed locale changes so that visible options and previously visited panels update after a newly selected language finishes loading. The regression test preserves drafts and cached panels without remounting them.

## Local verification

Use Node `^24.15.0`. The tested version is pinned in `.nvmrc`. With mise, run these commands.

```sh
mise exec node@24 -- npm ci
mise exec node@24 -- npm run test:local
mise exec node@24 -- npm run dev
```

With nvm, run `nvm install`, `nvm use`, `npm ci`, and `npm run test:local`.

`test:local` runs i18n checks, comment checks, the complete unit suite, and production builds for the demo, KV, and R2 configurations. It then runs the complete API end-to-end suite on fresh ephemeral Workers with R2 attachments, KV attachments, and optional R2 note bodies. It does not use the normal local database or deploy to Cloudflare.

The interactive development server opens at `http://localhost:7712`. Use `npm run dev:kv` for KV attachments, `npm run dev:body-r2` for R2 note bodies, or `npm run dev:demo` for the browser-only demo.

Remote Workers AI, external backup services, and production Cloudflare deployment require their own credentials and acceptance tests. Local verification covers the application's fallback behavior when the optional AI binding is absent.

## Upstream tracking

Keep `origin` pointed at `https://github.com/fuzzbuster/inkstone.git`. Use `upstream` only to fetch `https://github.com/shuaiplus/inkstone.git`. Never push to upstream. The upstream license and third-party notices remain in the repository.
