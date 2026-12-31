# Figma Console MCP

The most comprehensive MCP server for Figma — design tokens, components, variables, and programmatic design creation.

## Build & Test

```bash
npm run build          # Compiles local + cloudflare + apps
npm run build:local    # Local mode only (use if Cloudflare types fail)
npm test               # Jest test suite
npx tsc --noEmit       # Type-check (should be clean)
```

## Release Process

Before any release, read `.notes/RELEASING.md` and follow all five phases. Run `scripts/release.sh` for automated version/count updates before manual content edits.

## Known Issues

- ~~**Cloudflare build type error**~~: fixed — the three `this.env as Env` casts in `src/index.ts` are now `as unknown as Env`, so `npm run build:cloudflare` exits 0 and the full `npm run build` chain (which `prepublishOnly` runs) succeeds.
- ~~**npm publish `--ignore-scripts`**~~: no longer needed now that the build passes. Publishing runs in CI via `.github/workflows/publish.yml` (Trusted Publishing / OIDC) on `v*` tag pushes — no token, no 2FA prompt. Renaming that workflow file breaks publishing until the npm Trusted Publisher config is updated to match.
- ~~**Pre-existing tsc errors**~~: the `src/apps/*/ui/mcp-app.ts` errors were real bugs (the whole host context was passed to the SDK's theme/style/font helpers) and are fixed; `npx tsc --noEmit` is clean.

## Architecture

- Entry points: `src/local.ts` (local/NPX mode), `src/index.ts` (Cloudflare Workers)
- Tool registration: `registerXxxTools(server, getFigmaAPI, ...)` pattern in `src/core/*-tools.ts`
- Desktop Bridge: WebSocket (`src/core/websocket-server.ts`)
- Schema compatibility: No `z.any()` — Gemini requires strictly typed Zod schemas
