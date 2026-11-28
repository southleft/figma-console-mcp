# Code Connect test fixtures

Small repositories used by `tests/codeconnect/*`. Tests never run against these
folders directly: `copyFixture()` in `tests/codeconnect/helpers.ts` copies one
into a temp folder first, so nothing a test does can touch the checkout.

The repo's `.gitignore` ignores `.env`, `node_modules/` and `dist`, so fixture
files that need those names are stored under placeholder names and renamed on
copy:

| Stored as           | Copied as      |
|---------------------|----------------|
| `__dotenv__`        | `.env`         |
| `__node_modules__`  | `node_modules` |
| `__dist__`          | `dist`         |
| `__git__`           | `.git`         |

Hostile fixtures (`repo-custom-parser`, `repo-compose-autodetect`,
`repo-gradle-path`) contain canary scripts that would write a `PWNED_MARKER`
file if anything ever executed them. Tests assert the marker never appears.
All tokens in these files are fake.

## Generated and vendored fixtures

| Folder | What it holds | How to regenerate |
|---|---|---|
| `figma-contexts/` | CONTEXT_SCRIPT output over the synthetic "Acme UI" document in `tests/codeconnect/figma-doc.ts` (Button, Card, Input, ButtonGroup, Acme Button, Badge) | `npx tsx scripts/codeconnect/dump-figma-contexts.ts` |
| `golden/` | Emitter goldens: React templates, a web-components template, a skeleton and a legacy `.figma.tsx` | `UPDATE_GOLDEN=1 npx jest tests/codeconnect/emit-template.test.ts tests/codeconnect/emit-react-parser.test.ts` |
| `code/` | Component sources used by tests that don't belong to a fixture repo | hand-written |
| `types/` | `figma-types-no-require.d.ts` vendored from `@figma/code-connect@2.1.1` (MIT, notice kept) for the compiler-API type-check of goldens | copy from the package |
| `fake-cli/` | A FAKE `@figma/code-connect` (`__node_modules__/@figma/code-connect`, `dist/` stored as `__dist__`). It records each run (argv, cwd, whether a token was set, selected env values and every env key, the `--config` contents) to `records.jsonl` next to its `package.json`, and reads its scenario from `fake-scenario.json` there: the server passes only allowlisted env vars, so neither can come through the env. It reproduces the real CLI's hazards (loads `<cwd>/.env`, runs `gradlew` when no parser is set, runs `parserCommand` and `gradleWrapperPath`, prompts on stdin for legacy configs, deletes on `unpublish --node --dry-run`) so a sanitizing mistake fires a canary. Scenarios: `ok`, `echo-token`, `hang`, `exit0-empty`, `stdin-prompt`, `preview-slow`, `publish-ui-conflict`, `publish-unreported`, `publish-partial-failure`, `publish-pro-active-selection`. `help/2.1.1/*.txt` is the real 2.1.1 `--help` output; `help/1.5.3`, `1.5.0` and `1.4.4` are synthetic (2.1.1's text with the preview options those versions lack removed). | `installFakeCli()` in `tests/codeconnect/cli-helpers.ts` copies it into a temp repo; never run it in place |
| `cli-logs/2.1.1/` | Real output of `@figma/code-connect` 2.1.1 (stdout, stderr, exit code, parse out file) against a scripted local mock of the Figma API, with the temp project path shown as `<repo>` and the mock port as `<port>`; no token appears | `CC_CLI_PATH=<installed package> node scripts/codeconnect/capture-cli-fixtures.mjs` |
| `repo-nested-cli/` | `repo/` is the repository; tests install the fake CLI in its parent to prove the CLI is never looked for above repoRoot | hand-written |

Logs from a 1.x CLI (`cli-logs/1.5.x`) aren't captured yet: no 1.x CLI was available, and the capture script never downloads one. The publish parser uses the same patterns for 1.x until such logs show a difference.

REST responses aren't stored as files: `tests/codeconnect/fake-rest.ts` builds them from the same synthetic document, so the REST and bridge providers are compared on identical data. Nothing here talks to Figma.
