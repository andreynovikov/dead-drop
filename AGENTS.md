# AGENTS.md — Dead Drop

Guide for AI agents and humans working in this repo. Read this first, then `docs/PLAN.md`.

## What this is

Anonymous, password-protected file exchange. The browser derives keys from the drop password and encrypts
everything (contents, names, types) before upload. The server stores only ciphertext and never sees the
password. Uploading or deleting needs an operator-issued **upload key**; downloading needs only the password.
The design, crypto format, API, storage layout and limits are specified in `docs/PLAN.md`. That
file is the source of truth: if code and plan disagree, fix one of them deliberately, never silently.

**License:** source-available, not open source: PolyForm Noncommercial 1.0.0 or PolyForm Internal Use 1.0.0,
as the user chooses (`LICENSE.md`; the texts in `LICENSES/` stay byte for byte as published, so Biome skips
them). `LICENSES/` also holds the MIT text of Tabler Icons, whose droplet-key icon is the logo. Never call the project open source. Code copied in from elsewhere needs a license that allows this:
permissive ones (MIT, BSD, ISC, Apache-2.0) are fine with their notices kept; GPL and AGPL code is not.

## How work proceeds (important)

- **One milestone per session.** At the start, read the **Progress** list in `docs/PLAN.md`. Do
  only the milestone the user names, or the first unchecked one if they say "next". Never roll into the
  following milestone uninvited.
- A milestone is done when its "Done when" / test bullets pass, `npm run check` is green, and
  `npm run test:e2e` is green where the milestone touches the UI or HTTP. Then tick its box, stage the
  changes, report what was built, and **wait for the user's explicit approval before committing**. Approval
  covers that one commit only. The milestone becomes **one commit** named `M<n>: <summary>`.
- Planning changes go into `docs/PLAN.md` (decision table, or the milestone's bullets) in the same
  commit as the code that needs them.
- **CI** (`.github/workflows/ci.yml`) runs on every push to `main` and every pull request: `npm run check`,
  and `npm run test:e2e`, `test:e2e:bundle`, `test:e2e:docker` and `test:e2e:nginx` in parallel jobs on
  ubuntu-24.04. GitHub
  sets `CI=true`, so Playwright retries a failed test once and a `test.only` fails the run. A failed e2e
  job keeps its report, traces and server logs as the artifact `e2e-<mode>` for 14 days. Job logs and
  artifacts need a signed-in GitHub account, so ask the user for the artifact.
- **Releases** are tags `v<major>.<minor>.<patch>[-<prerelease>]`. Make them with
  `npm version <patch|minor|major> -m "Release v%s"`, which bumps `package.json` and `package-lock.json`,
  commits and tags in one step, then `git push --follow-tags`. Never edit the version by hand. Its `version`
  hook (`scripts/stamp-landing.ts`) writes the release beside the title of the demo's landing page and stages
  it, so the release commit carries it too; a prerelease leaves the page alone.
  `.github/workflows/release.yml` refuses a tag that doesn't match `package.json`, runs CI, pushes the image
  (linux/amd64, linux/arm64) to Docker Hub as `andreygnovikov/dead-drop` and creates the GitHub release,
  with the single file and its SHA-256 attached (built in a job without write access). Beside them go the
  page's lists (M15: `dead-drop-page.sha256`, and `dead-drop-cover.sha256` for cover mode, which
  `build:bundle` writes) and `scripts/check-page.ts`. Before the push, the image job exports each platform's
  page (the Dockerfile's `page` stage) and checks it against the lists (`scripts/page-lists.ts --check`);
  after the push, it checks the pushed images' `/app/web/dist` the same way. A mismatch stops the run before
  the GitHub release.
  It also publishes `docs/DOCKERHUB.md` as the Docker Hub overview (not for a prerelease), so edit the
  overview there, never on Docker Hub. The release commit is a commit like any other: it needs the user's approval.
  If the release run fails before it publishes anything, fix it on `main` and move the tag onto the fix
  (`git tag -f -a v1.2.3 -m "Release v1.2.3"`; the user deletes the remote tag and pushes it again)
  rather than bumping the patch: the release notes list the commits since the previous tag.

## Runtime & toolchain

- **Node.js ≥ 24** (`.nvmrc`, `engines`). The server runs **TypeScript directly** via Node's built-in type
  stripping, with no build step. For installs without Docker, `npm run build:bundle` bundles the same code
  and the built page into one file, `dist/dead-drop.mjs` (M10); development, tests and the image never use
  it. The server refuses to run on an older Node (`server/require-node.ts`, imported first by `cli.ts`),
  and `.npmrc` sets `engine-strict`, so `npm ci` refuses one too.
- **Zero runtime npm dependencies.** `dependencies` in `package.json` must stay empty. Use `node:*`
  built-ins (`http`, `crypto`, `fs`, `node:test`) and WebCrypto in the browser.
- **The web build takes no settings from tsconfig files:** `scripts/build-web.ts` gives esbuild the ones
  that change its output (`tsconfigRaw`: `strict`, which starts each classic script with "use strict"), so
  the page is the same bytes from a checkout, the image (whose build context has no tsconfig) and the single
  file, and each release's lists hold for all three (M15). Change them there and in `tsconfig.base.json`
  together.
- Dev-only tools (pinned exact versions): `typescript` (7.x, type checking only), `esbuild` (browser bundle),
  `@biomejs/biome` (lint + format), `@playwright/test`, `@types/node`.
- Playwright's version is pinned exactly, and each version needs its own browser builds in
  `~/.cache/ms-playwright` (listed in `node_modules/playwright-core/browsers.json`). After a bump, whether by
  hand or from Dependabot, run `npx playwright install` once. CI installs the browsers on every run.
- **Dependabot** (`.github/dependabot.yml`) proposes updates every Monday: npm (minor and patch grouped, a
  week's cooldown, `@types/node` held at 24.x), the workflows' actions (pinned by commit SHA, with the
  version in a comment), and the Dockerfile's base image, which both stages pin by digest. The nginx image
  of `test:e2e:nginx` is pinned in `e2e/server.ts`, where Dependabot doesn't look: update it by hand.

## Scripts

| Command                           | What it does                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run dev`                     | esbuild watch → `web/dist` + server with `--watch` on http://127.0.0.1:8080                        |
| `npm run build`                   | Production bundles into `web/dist`: `app.js`, `pow-worker.js`, `sw.js`, and `cover/` (M13)         |
| `npm run build:bundle`            | The single file `dist/dead-drop.mjs`, its `.sha256`, and the page's lists (M15)                    |
| `npm start`                       | `node server/cli.ts serve` (needs `npm run build` first for the UI)                                |
| `npm run typecheck`               | `tsc` over 4 configs: base (server, core, tests), web (DOM), worker (WebWorker), e2e               |
| `npm run lint` / `npm run format` | Biome check / Biome check with fixes                                                               |
| `npm test`                        | Unit + integration tests: `node --test "test/**/*.test.ts"`                                        |
| `npm run test:e2e`                | Builds, then runs Playwright on 4 projects (starts its own servers on 4310–4312)                   |
| `npm run test:e2e:docker`         | Builds `web/dist` and the image `dead-drop:e2e`, then runs the same suite against containers of it |
| `npm run test:e2e:bundle`         | Builds the single file, smoke-runs it, then the Playwright suite against it                        |
| `npm run test:e2e:nginx`          | The same, with each container behind nginx (the shipped configs, HTTPS), plus nginx.spec           |
| `npm run check`                   | typecheck + lint + test. **Must be green before every commit**                                     |
| `npm run -s keys -- <args>`       | Upload-key CLI (`add`, `list`, `revoke`, `help`); `-s` keeps npm's banner off stdout               |

## Folder structure

```
shared/            Contract shared by server and browser: types, both route tables (normal and cover, M14),
                   error codes, format constants, the chunk layout and the PoW bit count. Platform-neutral:
                   no node:* imports, no DOM.
                   picture.ts draws and reads the pictures that carry a code or a key (M12), with png.ts
                   (the PNG writer) and reed-solomon.ts; the page and the CLI both use them.
                   png-chunk.ts writes and reads a chunk as a PNG (cover mode, M14), with checksums.ts
                   operator.ts checks the operator's details (M17): the server at startup, the page
                   again before it draws them
server/
  cli.ts           Entry point: `serve`, `keys …`. Its first import is require-node.ts (the Node check)
  keys-cli.ts      The `keys` commands: the only writer of keys.json (under keys.json.lock)
  config.ts        DD_* env and settings-file parsing and validation (fail fast); FILE_KEYS pairs each
                   variable with its key in the file (M18)
  domain/          Business logic (storage, index, quotas, keys, PoW, tickets, uploads, sweeper). No HTTP types.
  http/            Router, handlers, middleware (security headers, static files, rate limits, errors).
                   base-path.ts places a request relative to DD_BASE_PATH before anything routes it;
                   cover.ts serves the cover's page; png-chunks.ts wraps and unwraps chunks as PNGs (M14)
  lib/             Small infrastructure helpers (logger, atomic fs, lock file, clock, units, ip, version).
                   runtime.ts says where the server runs from (the project, or the single file's folder);
                   embedded-web.ts is the page built into the single file (null here; the build fills it);
                   yaml.ts reads the settings file's subset of YAML (M18)
web/
  index.html, styles.css, favicon.svg   Copied as-is into web/dist, with the tab's icons (M19):
                   favicon-open.svg (a drop open) and favicon-transfer.svg (files moving)
  cover/           The cover page's static files (M13): index.html, compress.css, icon.svg, copied into
                   web/dist/cover, which cover mode serves at the root
  src/core/        Browser business logic (crypto, password, PoW, API client, upload/download, the
                   language pick in locale.ts, number/size/duration formatting in format.ts, what a
                   picture holds and a new one's name in picture.ts). No DOM.
  src/ui/          DOM rendering and event wiring only. i18n/ holds every user-visible string, one module
                   per language (see Languages), errors.ts maps error codes to them, components.ts has the
                   shared widgets.
                   stream-download.ts is the page side of the download worker; saver.ts picks stream or Blob.
                   picture-input.ts reads a chosen or dropped picture (createImageBitmap, then a canvas)
                   base.ts gives the app's root URL (DD_BASE_PATH aware) and `appUrl()`, and `COVERED`:
                   whether the app was loaded under its cover name (M14).
                   Cover mode (M13): sender-view.ts (what a key picture opens), new-picture.ts,
                   idle.ts (the idle lock's clock), worker-solver.ts (a PoW solver for any worker URL);
                   main.ts exports `startCovered`, which the cover page calls
                   operator.ts draws the footer with the operator's details (M17)
                   favicon.ts shows the drop's state on the tab's icon (M19); cover mode never calls it
  src/cover/       The cover page (M13, built to cover/compress.js): an image compressor that reads each
                   picture first. Its own requests (open.ts), lookup derivation (lookup.ts), words in the
                   five languages (strings.ts), and the two format names it needs, encoded (hidden.ts).
                   handoff.ts holds what it hands the app; open.ts has no DOM, so Node tests drive it.
                   settings.ts reads the config the page carries in a <meta> (M14)
  src/workers/     Web workers: pow.ts (built to pow-worker.js, and to cover/worker.js for the cover);
                   pow-protocol.ts holds its message types
  src/sw.ts        Service worker (built to sw.js, scope <root>/_download/; in cover mode served as save.js,
                   scope save/): turns a stream from the page into a browser download. It never sees keys.
                   sw-protocol.ts holds its message types
  dist/            Build output (git-ignored)
test/
  unit/            node:test unit tests, mirroring source folders
  integration/     Real server on an ephemeral port + temp data dir; from M4 driven by web/src/core in Node
  helpers/         Test utilities (test server, raw HTTP, drop/upload driver, instrumented fetch, boundaries,
                   the stylesheets' check for right to left, pictures.ts for the picture tests, cover.ts
                   for cover mode's page, files and raw requests)
  fixtures/pictures/  Golden pictures that pin the picture format (never regenerated; see its README)
e2e/               Playwright specs, plus server.ts (starts a test server), env.ts (ports, key and log paths),
                   fixtures.ts (the `test` with `pageWatch`), helpers.ts (open a drop, enter the key, …),
                   global-setup.ts (with Docker, waits for the host's network to settle) and
                   nginx-config.ts (the configs for test:e2e:nginx, made from deploy/nginx/)
scripts/           build-web.ts, cover-check.ts (the cover's files name nothing: run after every build),
                   dev.ts, smoke-uploads.ts (20 parallel uploads against any server; --cover in cover mode),
                   e2e-nginx.ts (makes the test certificate, then runs Playwright for test:e2e:nginx),
                   build-bundle.ts and smoke-bundle.ts (the single file, and a run of it outside the checkout),
                   stamp-landing.ts (npm version's hook: the release onto the demo's landing page),
                   check-page.ts (M15: checks an instance's page against a release's list; one file, node:
                   built-ins only, attached to each release), page-lists.ts (the lists, from web/dist)
dist/              The single file, its checksum, and the page's lists (git-ignored)
docs/              PLAN.md (the design, decisions and milestones), INSTALL.md (the operator guide),
                   DOCKERHUB.md (the Docker Hub overview, published by release.yml), prompt.txt (the
                   brief the project was built from)
deploy/            nginx/dead-drop.conf (a site of its own), nginx/dead-drop-path.{http,locations}.conf
                   (under a path of an existing site), systemd/dead-drop.service, docker-compose.example.yml,
                   dead-drop.example.yaml (every setting in the settings file, commented out, M18)
  demo/            The public demo at dead-drop.space (its README.md): Compose file with low limits, the
                   landing page (site/), its nginx config, and the daily rotation of the public upload key
Dockerfile         Multi-stage: esbuild in the build stage; `page` holds only the built page, for the release's
                   check (M15); the runtime image has no node_modules.
.dockerignore      An allowlist, so data/, .env and test output never enter the build context
.gitattributes     LF in every checkout: the page's static files are copied byte for byte (M15)
.github/           workflows/ci.yml (check + the 4 e2e modes, on main and pull requests), workflows/release.yml
                   (on a v* tag: CI, the image to Docker Hub, a GitHub release with the single file and the
                   page's lists), dependabot.yml
```

## Layering rules (enforced by `test/unit/boundaries.test.ts`)

- `web/src/core` must not touch the DOM, import from `ui/`, `node:*` or `server/`. It must also type-check
  under `tsconfig.json`, which has **no DOM lib**, so DOM usage fails `npm run typecheck`.
- `server/domain` must not import `node:http(s)` or `http/`, or use request/response types. Handlers in
  `http/` translate HTTP ↔ domain calls.
- `shared/` imports nothing platform-specific. The server never imports `web/`; the UI never imports `server/`.
- UI code calls into core; core reports progress through callbacks or events and never renders.

## TypeScript conventions

- Relative imports **always include the `.ts` extension** (`import { x } from './x.ts'`).
- **Erasable syntax only** (`erasableSyntaxOnly`): no `enum`, `namespace` or constructor parameter
  properties. Use `as const` objects or string unions instead of enums.
- `verbatimModuleSyntax`: type-only imports use `import type` / inline `type`.
- Strict mode plus `noUncheckedIndexedAccess`. Avoid `any`; parse untrusted JSON as `unknown` and narrow it.
- Named exports only (configs excepted). Formatting is Biome's: 2 spaces, single quotes, semicolons,
  trailing commas, width 100.
- Inject time (`now()`), randomness and filesystem stats where behaviour depends on them, so tests stay
  deterministic.

## Languages

- The page speaks English, Spanish, Chinese (Simplified), Arabic (right to left) and Russian, picked in the
  page from `navigator.languages` by `pickLocale()` (`web/src/core/locale.ts`), English when none matches.
  The server never learns the language. The server's messages, the CLI and the docs stay English.
- The demo's landing page (`deploy/demo/site/`) speaks the same five, picked by the same rules: English in
  `index.html`, the others in `landing.js`, checked by `test/unit/deploy/landing.test.ts`.
- The cover page's words (M13) live in `web/src/cover/strings.ts`, all five languages in one module,
  since `web/src/ui/i18n/` names the project; `test/unit/web/cover.test.ts` checks them.
- Every UI string lives in `web/src/ui/i18n/`: `en.ts` defines `Messages`, and `es.ts`, `zh-Hans.ts`,
  `ar.ts` and `ru.ts` each `satisfies` it. **A new string goes into all five languages in the same
  commit.** `test/unit/web/i18n.test.ts` fails on a text left in English, a string function without
  samples, an argument the text doesn't show, or a missing plural form. Translations ship as drafts until a
  native speaker has reviewed them, and the fixes come in patch releases (the plan's M11 records which
  are reviewed).
- Counts pick their words with `plural()` and a `PluralForms` table under `plurals` (Arabic has six forms,
  Russian four), never `n === 1 ? … : …`. Numbers, sizes and durations go through `web/src/core/format.ts`,
  whose functions take the locale and never fall back to the runtime's (in Node, the machine's language).
- A file name, or any text from the user, inside a sentence the page draws goes through `isolate()` (FSI …
  PDI), so its direction can't reorder the words around it. `aria-label`s take names as they are: they're
  never drawn. A Latin-only field (an upload key) is `dir="ltr"`; the password field is `dir="auto"`; a file
  name takes `nameDirection()`.
- `web/styles.css` uses logical properties only (`margin-inline-start`, `inset-inline-end`,
  `text-align: start`), so the Arabic page mirrors by itself; `test/unit/web/styles.test.ts` refuses `left`
  and `right` outside a short allowlist.
- The e2e suite pins `locale: 'en-US'` in `playwright.config.ts`, since Playwright otherwise takes the
  machine's locale and the specs match English text. `e2e/i18n.spec.ts` opens contexts in the others.

## Writing for readers

The page's words (`web/src/ui/i18n/`), the demo's landing page (`deploy/demo/site/`), `README.md`,
`docs/INSTALL.md` and `docs/DOCKERHUB.md` are read by people outside the project. Their English should sound
as if a careful person wrote it for that reader. These rules do an editor's job: apply them to every draft,
and when handing a rewrite over, say what changed and why. They come from Wikipedia's
[Signs of AI writing](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing), a list of the habits
that make generated English read as unnatural. Fix the habit itself; swapping a flagged word leaves an empty
sentence empty. `docs/PLAN.md`, code comments and commit messages are working notes for developers: keep
them exact and short, in their own style.

- Say the specific thing: the file, the number, the step, what the reader does next. Cut sentences about
  importance or "what matters", and praise the reader can't check.
- Prefer plain verbs such as "is", "has" and "uses". "Serves as", "features", "offers" and "boasts" read as
  advertising. Leave out the words the guide finds overused, unless one is meant literally: crucial, pivotal,
  key (as an adjective), robust, seamless, enhance, ensure, foster, highlight, showcase, underscore,
  leverage, landscape, valuable, vibrant.
- Write paragraphs, and keep lists for steps and for things a reader compares. Don't open a list item or a
  paragraph with a bold phrase ("**Honest limits.** Like every web app…"). Bold marks words the reader must
  find on the screen, such as **Open drop**.
- Describe things by what they are. "Not X but Y", "X, not Y" and "no X, no Y, just Z" belong only where
  the reader really expects X, as with "source-available, not open source".
- Count before listing. Three items only where there are three; a slogan in three fragments ("Drop files.
  Share a code. Leave no trace.") reads as a template, and a phrase that recurs in every text turns into a
  tic.
- Start with the first real point. No opening that announces the text ("Here is why…, what… and how…"), no
  summary at the end, no question as an opener or a heading ("Rather not run a server?").
- Keep colons for lists and examples, and vary the length of sentences. Use dashes sparingly in English; in
  Russian they're ordinary punctuation.
- Replies in issues and pull requests open and close the way a person writes them, without "Thank you for
  your question", "I'd be happy to" or "Feel free to". Thank someone once, plainly.
- Translations follow the same rules in their own language, with the form of address and the word for a
  drop that each file's header names. In Russian that also means no «является», «играет ключевую роль» or
  «не просто…, а…».
- The rules are about natural English, not about hiding that an AI helped: this file and `docs/prompt.txt`
  say openly how the project is built.

## Security & privacy conventions (non-negotiable)

- **Never log or persist** IP addresses, lookup IDs, drop keys, drop secrets, session tickets, upload keys,
  passwords or file names. Log events, byte counts and error codes (see `server/lib/logger.ts`). An error the
  process dies of goes through `fatalText()`, which cuts every path under `drops/` (its folders are drop
  keys).
- Secrets travel in **headers or bodies, never in URLs** (URLs end up in nginx logs and browser history).
- **No root-absolute URLs in `web/`:** the app may be served under `DD_BASE_PATH` (`/tools/drop/`).
  `index.html` uses relative URLs; code builds every URL with `appUrl('x')` or `APP_ROOT` from
  `web/src/ui/base.ts` (the API client gets `APP_ROOT` as its `baseUrl`). Paths in `shared/contract.ts` are
  relative to the base path; `server/http/app.ts` strips it before routing, and answers nothing outside it.
- Strict CSP (`server/http/headers.ts`): no inline scripts or styles, no third-party origins. Build DOM with
  `h()` in `web/src/ui/dom.ts`. **Never use `innerHTML`** with dynamic content (decrypted names are untrusted).
- API errors use the envelope `{ error: { code, message } }` with codes from `shared/contract.ts`. The UI maps
  codes to text in `web/src/ui/i18n/`; it never shows raw server messages for known codes.
- The server is the only writer of data files, except `keys.json`, which only the CLI writes. Writes are
  atomic: temp file, fsync, rename.
- **Crypto format v1 is frozen.** Constants in the "Crypto format v1" block of `shared/contract.ts`, the
  layout in `shared/layout.ts` and the derivations in `web/src/core/crypto.ts` are pinned by golden vectors
  computed independently with node:crypto (`test/unit/web/crypto.test.ts`). The drop secret the server sends
  with each session (`dropSecretFor` in `server/domain/secrets.ts`) is part of the format too, pinned by
  `test/integration/session.test.ts`. Changing any of them strands every existing drop. That would need a new
  `FORMAT_VERSION` and a migration plan.
- **The picture format is frozen too** (M12): the layouts, kinds, Reed–Solomon parameters, mask, bit and tile
  order in `shared/picture.ts` and `shared/reed-solomon.ts`, and the level order. A picture in someone's hands
  must keep reading. `test/fixtures/pictures/` pins it (Node reads the PNGs in
  `test/unit/shared/picture.test.ts`; every browser reads all of them in `e2e/picture.spec.ts`). A new
  picture format needs a new kind; the palettes aren't part of it (the reader goes by lightness order).
- A picture is decoded only in the browser of whoever chose it; the server never receives one. Keep it so.
- Decode base64url **only** with `base64urlDecode` from `shared/encoding.ts`, which is strict. Never use
  `Buffer.from(x, 'base64url')`: it silently skips invalid characters, so different strings can map to the
  same bytes.
- Passwords reach key derivation only as `CanonicalPassword` (from `checkPassword`). The type is branded,
  so a raw string doesn't compile.
- Domain code reports client-facing failures by throwing `ApiError(code, message)` (`server/domain/errors.ts`).
  Handlers read bodies only through `readJsonBody` (JSON content type, size cap) and check fields with
  `server/http/validate.ts`. Rate limits run before the body is read, but after the header checks a
  cross-site page can't pass (`requireJsonType`, the ticket, the key header); `app.ts` refuses cross-site
  API requests (`isCrossSite`) before any handler.
- Signed tokens (`signToken`/`openToken` in `server/domain/secrets.ts`) carry a purpose prefix (`p1` PoW,
  `t1` ticket, `c1` cover pass), and each purpose has its own HMAC subkey. Give a new token type a new prefix and a new subkey label.
- **Cover mode (M13, `DD_COVER=on`):** nothing a visitor without the cover cookie can load may name the
  project. The cover's files (`web/cover/`, `web/src/cover/`) carry none of `Dead Drop`, `dead-drop`,
  `dd1`, `ddk_` or the logo's path: `scripts/cover-check.ts` fails the build on one, and
  `test/unit/web/cover.test.ts` checks a bundle made in memory. So `web/src/cover` imports nothing of the
  app's UI but `ui/dom.ts` and `ui/worker-solver.ts` (the boundary test), not `core/api.ts` or
  `core/crypto.ts` (whose constants name the format), and keeps the format names it needs encoded
  (`hidden.ts`). A new endpoint or page must stay as quiet: no version, no name. The app's files answer
  only to the cookie (`no-store`), which a session sets only for a drop with an unclaimed file and a key
  check only for a valid key.
- **Cover traffic (M14):** the API speaks two dialects (`PLAIN_API`, `COVER_API` in `shared/contract.ts`):
  routes, key header (`X-Api-Key` in cover mode), and chunks raw or as PNGs. A new route goes into both
  tables (`ApiRoutes` insists), under a cover name that names nothing; if it moves chunks, into nginx's chunk
  location too (`test/unit/deploy/nginx.test.ts` checks both tables). In cover mode the normal names are
  404s, and so is a route that needs a ticket or a key asked without that header, or asked cross-site
  (`UnknownPath`): a logged URL replayed must find nothing. The config travels in the cover page's
  settings `<meta>`, never from a route. The PNG reader accepts only the exact PNG its writer makes; keep
  it byte-strict.
- **The page check (M15):** each release lists every file a browser loads of the page, by its SHA-256, and
  `scripts/check-page.ts` compares an instance with that list. So the page's files stay the same bytes on
  every instance and for every request: nothing per instance or per request in them (the cover page's
  settings `<meta>` is the one exception, and the check empties exactly it), no nonce in the CSP. A change
  that makes the browser load another file (a chunk, a font, a second worker) changes, in the same commit,
  the tool's file sets (`PAGE_FILES`, `COVER_FILES` in `scripts/check-page.ts`), from which the lists, the
  smoke test and the e2e specs take theirs; `scripts/page-lists.ts` fails on a built file no list names,
  and `e2e/page-check.spec.ts` on a file an exchange loads that the page list leaves out. `check-page.ts`
  stays one file that imports only `node:` built-ins (a unit test checks), short enough to read before
  running it.
- **The operator's details (M17, `DD_OPERATOR_*`)** are the operator's own text and links, shown in the
  page's footer. The page draws the name only as text (`h()`, isolated in its sentence), and a link only
  if `shared/operator.ts` passes it as the server sent it: `https:`, and for the contact also `mailto:`.
  The server runs the same checks at startup. Cover mode refuses them, and `publicConfig` leaves them out
  in cover mode regardless: the cover names nobody.
- **The settings file (M18, `DD_CONFIG`):** a new setting gets its key in `FILE_KEYS` (the type requires
  one) and a commented-out line in `deploy/dead-drop.example.yaml` (a test checks that it holds every key
  and loads to the defaults). `server/lib/yaml.ts` reads a subset of YAML on purpose: no anchors or aliases,
  so a small file can't grow in memory, and no tags, so every value is text for its setting's own parser to
  judge. Widen it only with a test for each new form. A variable that is set wins over the file; the
  startup log (`config.loaded`) names the file and the overriding variables, never a value. A file that
  can't be read stops startup: never fall back to the defaults.
- **`/healthz` at the root (M18):** under a base path the server answers it there too, to the machine
  itself only (`isLocalRequest`), because the image's health check asks there; everything else stays below
  the base path.

## Testing conventions

- Unit and integration tests use **`node:test` + `node:assert/strict`**, in files named `*.test.ts` under
  `test/`. No test frameworks.
- Integration tests start a real server with `startTestServer()` (`test/helpers/server.ts`): port 0, temp
  data dir, captured logs. Pass `clock: new TestClock()` (`test/helpers/clock.ts`) to test expiry, and seed
  data on disk in `setup` so it goes through the index rebuild. Use `rawRequest()` when the exact path bytes
  matter (`fetch` normalises `..`).
- `startTestServer()` reports plenty of free disk unless you pass a `statDisk` stub (`diskRecheckBytes`
  shortens the mid-upload re-check). `stop()` keeps the data dir; start again with `dataDir` to test a restart.
  `stop(graceMs)` shuts down as SIGTERM does; to know a request's handler is running, wait for
  `once(server.server, 'request')`.
  The sweeper's timer is set to an hour, so tests call `services.sweeper.run()` (pass `sweepIntervalMs` to
  test the timer itself).
- To test under a base path, pass `env: { DD_BASE_PATH: '/x' }`. `server.url` stays the bare origin
  (for `rawRequest()`); `server.appUrl` is the origin plus the base path and a slash.
- `test/helpers/drops.ts` drives the server as the browser does. `openDrop()` derives keys and opens a session
  through `web/src/core` (at `server.appUrl`), in the server's dialect: `clientFor(server)` gives an API
  client that speaks it, and `configOf(server)` the config from the route or the cover's page.
  `begin`/`sendChunks`/`complete`/`publish` upload random bytes of the right length
  (fast, and the server can't tell). `rejectsWith(call, code)` checks the code and its contract status, and
  `assertLogsFree()` is the standard logs check.
- `test/helpers/wire.ts` is an instrumented `fetch` for web/src/core: it records requests and can `hold` one
  until a `gate()` opens, drop it, lose its reply or fake an error. Use it to put a transfer in a known state.
  Its `Call.path` assumes the API at the root.
- The plaintext canary (`test/integration/canary.test.ts`) scans the data dir and logs for marker names and
  contents, the password and every derived key. Anything new the server stores or logs is covered by it; keep
  it green rather than adding exceptions. `e2e/canary.spec.ts` repeats it through the real UI; both use the
  encodings in `test/helpers/canary.ts`.
- `test/helpers/fixtures.ts` holds `sampleRecord()`, `writeDropFile()` (published files on disk, including
  corrupt variants), `writeInstanceFile()` (seeding drops/ without it trips the orphan protection) and
  `captureLogger()`. `test/helpers/cli.ts` runs `keys` commands in-process (`runKeys`, `addKeyWithCli`;
  `stdoutBytes` holds a key picture, and `terminal: true` makes stdout a terminal).
- `test/helpers/pictures.ts` has a PNG reader on Node's zlib (independent of `shared/png.ts`),
  `renderPicture()`, `atReadSize()`, `randomSecret()` and the damage a picture meets, simulated on pixel
  arrays: `resize`, `addNoise`, `quantise`, `toGrey` (with `GREY_FORMULAS`), `crop`. Node has no JPEG or WebP
  decoder, so real codecs are tested in e2e. The picture unit tests are split into three files
  (`picture`, `picture-damage`, `picture-misreads`) so `npm test` runs them side by side; keep each under a
  few seconds.
- The test server polls keys.json every 50 ms. Pass `keysPollMs: 2000` only to test the production timing.
- Every test that touches IDs, tickets or IPs ends with a "logs never contain …" check over everything it sent.
- Every security-relevant rule gets a negative test (traversal, tampering, replay, quota boundaries, etc.).
- E2E runs on 4 Playwright projects: `desktop-chromium` (1366×768), `desktop-firefox`, `mobile-chromium`
  (Pixel 7), `mobile-webkit` (iPhone 14). Four servers start via `e2e/server.ts`, each with a fresh data dir
  (`test-results/e2e-data-<name>`) and its output in `test-results/e2e-<name>.log`: `main` on 4310 with one
  upload key (read it with `uploadKey()` from `e2e/env.ts`), `closed` on 4311 with none and with the
  operator's details (`--operator`, `OPERATOR` in `e2e/env.ts`; `e2e/operator.spec.ts`), and `sub` on 4312
  under the base path `/tools/dead-drop` with its own key (`uploadKey('sub')`; a spec switches to it with
  `test.use({ baseURL: SUB_URL })`), and `cover` on 4315 in cover mode (`--cover`, `DD_COVER=on`) with a key
  (`COVER_URL`, `e2e/cover.spec.ts`; Playwright waits for its root, since its `/healthz` answers only the
  machine itself). That spec sorts each path the browser asks for with `coverName()` (a route of the cover
  table, a page file, a download, or nothing), and scans replies for markers through `readable()`, which
  masks what is random by nature (ETags, tokens, the settings' encoding): `dd1` turns up in hex by chance.
  Each server with a key also has a second one, made with
  `keys add --picture`: `uploadKeyPicture()` gives its PNG's path and its key. All use a low PoW difficulty and generous per-IP limits, because every
  test shares 127.0.0.1, and a free-space floor of only 1 GiB, so a nearly full disk doesn't refuse uploads.
- Specs import `test`/`expect` from `e2e/fixtures.ts`. Its auto fixture `pageWatch` fails the test on any
  console error or page error. A test that expects an HTTP error declares it with `pageWatch.allowStatus()`,
  and a browser's own message for a failure the test causes with `pageWatch.allowConsole(/pattern/)`.
  Pages from extra contexts join with `pageWatch.watch()`. Take screenshots for visual review with
  `pageWatch.screenshot(page, name)` and close extra contexts with `pageWatch.closeContext()` (see Gotchas).
- Hold a request with `page.route(pattern, () => undefined)` (or keep the `Route` and release it later) to
  catch the UI mid-upload or mid-open, and use `page.clock` to test timers such as the 20 s list refresh.
- `e2e/helpers.ts` drives transfers: `uploaderWith()` opens a new drop in its own context and uploads files
  there; `upload()` sends a batch from the current page; `download()` clicks a row's button and returns the
  saved name and bytes; compare them with `sha256()`. Firefox and Chromium stream downloads through the
  worker, and WebKit uses a Blob (`#app[data-download]` shows which). `test.use({ serviceWorkers: 'block' })`
  forces the Blob path. The e2e servers warn about Blob downloads above 4 MiB
  (`DD_BLOB_FALLBACK_WARN_BYTES`), so a 5 MiB file shows the warning. `chooseFiles()` targets the drop
  zone's input, since the key field has a picture input of its own. `openPictureDrop()` makes a drop with
  the Picture button and returns its code and the saved picture; `choosePicture()` clicks a "Use a picture"
  button and picks a file in the chooser it opens.
- CSP violations surface as console errors in all four browsers (`e2e/smoke.spec.ts` proves it), so
  `pageWatch` fails any spec that causes one.
- Text with a file name in a sentence carries bidi isolates: match it with `isolated(name)` from
  `e2e/helpers.ts` (`` `Deleted “${isolated('a.txt')}”` ``). `e2e/i18n.spec.ts` covers the languages: the
  pick from the browser, an Arabic drop end to end compared box by box with the English page, a code typed
  on each language's keyboard, nothing wider than a phone, and screenshots of each language in light and
  dark for review.
- `npm run test:e2e:bundle` runs the whole suite against the single file: `e2e/server.ts` then starts each
  server and the CLI with `node dist/dead-drop.mjs` (`E2E_BUNDLE=1`), which serves its built-in page.
  First, `scripts/smoke-bundle.ts` runs a copy of the file in a temporary folder: `help`, `keys`, `serve`,
  the data folder beside the file, `DD_WEB_DIR` refused, an older Node refused.
- `npm run test:e2e:docker` runs the whole suite against the Docker image: `e2e/server.ts` then starts each
  server with `docker run` (read-only, no capabilities, the data dir bind-mounted as the current user).
- `npm run test:e2e:nginx` puts an nginx container (`E2E_NGINX=1`) in front of each of those, sharing its
  network namespace, so nginx reaches the app on 127.0.0.1:8080 as in `deploy/`. The configs come from
  `deploy/nginx/` (`e2e/nginx-config.ts`): the site config for `main`, `closed` and `cover`, the path configs for
  `sub`, with rate limits loosened (every test shares one address). A fourth server, `edge` (`EDGE_URL`,
  port 80 on `EDGE_HTTP_PORT`), runs the site config unchanged, with a key of its own (`uploadKey('edge')`),
  for `e2e/nginx.spec.ts`. That spec runs in one project and in order, since its tests share nginx's zones:
  a test that empties one either waits for it to refill or runs after those that need it full. URLs are HTTPS then (`MAIN_URL`, `SUB_ORIGIN`… in `e2e/env.ts`; never write
  `http://127.0.0.1` in a spec), with a self-signed certificate that Node trusts via `NODE_EXTRA_CA_CERTS`.
  nginx's output goes to `test-results/e2e-<name>-nginx.log` (`nginxLogPath()`).
  `E2E_MEASURE=1 npx playwright test e2e/measure.spec.ts --workers=1` times PBKDF2 and the PoW worker in each
  browser (see M8 in the plan).

## Gotchas

- **Playwright screenshots under our CSP:** a screenshot injects `<style>` elements, which the CSP blocks
  and WebKit logs as console errors. `caret: 'initial'` stops one of them, but WebKit always gets
  `<style>body {}</style>` (Playwright's animation sync). Closing a context also triggers it, because
  Playwright screenshots the pages first. So use `pageWatch.screenshot()` and `pageWatch.closeContext()`,
  which ignore that one message while they run.
- **No `<select>` in the UI:** Linux WebKit (the `mobile-webkit` project) reports any `<select>` as a
  `style-src-attr` CSP violation. Use radio buttons (the `.segmented` control), which suit few choices anyway.
  Its radios are transparent and lie over their labels, so tests call `.check()` on the radio.
- **Invisible characters in tests:** Biome's fixer rewrites `\u202E`-style escapes in strings into the literal
  characters. Build such strings with `String.fromCodePoint()` so they stay readable.
- `emulateMedia({ colorScheme })` starts the 0.15 s colour transitions; wait them out before a screenshot.
- WebCrypto exists only in secure contexts. Dev and tests use `http://127.0.0.1`, which counts as secure;
  any other plain-HTTP host won't work.
- Node type stripping doesn't run on files inside `node_modules`, and it requires erasable syntax (see above).
- `fetch()` normalises `/../` in URLs before sending, so use `rawRequest()` to test traversal.
- Biome also formats Markdown, including realigning table columns. Run `npm run format` after editing docs.
- Under `@types/node` without the DOM lib, `CryptoKey` and `SubtleCrypto` are values, not types. In core, use
  the `WebCryptoKey` alias from `web/src/core/crypto.ts`, which resolves under both libs.
- WebCrypto `BufferSource` parameters need `Uint8Array<ArrayBuffer>`, which is the `Bytes` type in
  `shared/encoding.ts`. Wrap Node `Buffer`s with `new Uint8Array(buf)` before passing them in.
- Before trusting a new security test, mutate the code it guards (flip a flag, drop an AAD field) and check
  that the test fails. Run the mutated test under `timeout`, and restore the file in a `trap`.
- The store drops a file from its index before unlinking it, so after a delete or sweep, wait on the disk,
  not on the counters, before asserting that files are gone.
- **Failed streamed downloads in Firefox under Playwright:** Firefox logs "A ServiceWorker intercepted the
  request and encountered an unexpected error" (allow it with `pageWatch.allowConsole()`). That page then
  stops receiving Playwright's mouse input (the keyboard still works), and `download.failure()` never
  settles. Run each failing attempt in a page of its own, and race `failure()` against a short timeout.
- **WebKit replaces spaces with underscores** in the names of Blob downloads. Compare names accordingly.
- **Playwright toggles file-chooser interception without waiting:** each `waitForEvent('filechooser')`
  subscribes and unsubscribes, and a click that overtakes the switch-on opens a chooser nobody sees (about
  1 click in 40 in Firefox). `choosePicture()` keeps one listener for the page's life; do the same in any
  new helper that opens choosers repeatedly.
- **WebKit's canvas can't encode WebP:** `toBlob(…, 'image/webp')` gives a PNG. `e2e/picture.spec.ts`
  checks the Blob's type, and WebKit reads WebP through the golden fixtures instead.
- **The download worker must know an id before its URL is requested:** a fetch can overtake the
  `postMessage` that announced it. So the page creates the iframe only after the worker replies `ready`.
- **Playwright resolves `page.goto('/')` against the origin**, dropping the path of a `baseURL`. Navigate with
  `page.goto('./')` (as `e2e/helpers.ts` does), and give a `baseURL` with a path its trailing slash.
- **Chromium's "automatic downloads" limiter refuses nothing under Playwright**, even with the setting at Block
  in the profile, so no spec can make it refuse a download. A refused streamed download reaches the page as a
  cancel of the worker's stream, the same as `download.cancel()`, which is what specs use.
- **A service worker's scope must lie under its script's folder** (we send no `Service-Worker-Allowed`), so
  `sw.js` and `_download/` both resolve against the app's root. A root-absolute scope under a base path is
  refused, and downloads quietly fall back to Blobs.
- **`DD_` is the server's prefix:** it refuses to start on an unknown `DD_*` variable, and the e2e servers
  inherit the environment. Name test switches otherwise (`E2E_*`).
- **Node keeps serving kept-alive connections after `server.close()`**, and `close()` waits for them. The
  shutdown in `server/http/server.ts` sends `Connection: close`, sweeps idle sockets and cuts the rest after
  the grace period; keep that in mind before touching it.
- **Chromium's CPU throttling (CDP) slows neither workers nor WebCrypto**, and the mobile projects emulate a
  screen, not a CPU. Scale desktop timings by single-core benchmark ratios to estimate phones.
- **Chromium fails requests in flight with `ERR_NETWORK_CHANGED` when the host's addresses change**: a new
  Docker network does it, and so does each new container, whose veth gets an IPv6 address about 1.6 s after
  it starts. So the nginx e2e mode creates no networks, and with Docker `e2e/global-setup.ts` (which runs
  after the servers start, before any browser) waits until no host address is tentative.
- **Playwright's browsers keep no page in the back/forward cache:** Chromium gets
  `--disable-back-forward-cache` and its headless shell has no such cache, and Firefox and WebKit reload on
  Back. `e2e/drop-view.spec.ts` launches a full Chromium (`channel: 'chromium'`) without that switch, and goes
  Back with `waitUntil: 'commit'`, because a page restored from the cache fires no `load` event.
- **Chromium registers no service worker from an origin whose certificate it only ignores**
  (`ignoreHTTPSErrors`), so the Chromium projects get the test certificate's key in
  `--ignore-certificate-errors-spki-list`. Firefox registers it anyway.
- **Node checks `requestTimeout` and `headersTimeout` only every `connectionsCheckingInterval` (30 s)**, and
  swaps the two when `requestTimeout` is the smaller. To test a total-time limit, pass `checkIntervalMs` to
  `startTestServer()` and keep `requestTimeout` above `headersTimeout`.
- `FileHandle.write()` may write fewer bytes than asked, and says so only in `bytesWritten`. Write file
  contents with `writeFully()` or `writeFileAtomic()` (`server/lib/atomic-fs.ts`).
- `assert.deepEqual` on large arrays that differ spends minutes building its diff, which looks like a
  hang. Compare megabytes with `Buffer#equals` (or hashes) instead.
- Never assert inside an `after` hook ahead of `server.close()`. If the assertion fails, the server stays up and
  `node --test` hangs instead of failing. Close in `after`, and put log checks in a final `test()` of the suite.
- **WebKit refuses a `Secure` cookie from `http://127.0.0.1`**, which Chromium and Firefox accept. So the
  cover cookie (`server/http/cover.ts`) is `__Host-sid` with `Secure` unless the request's `Origin` is
  `http:` (only a loopback page can be), and then plain `sid`; the server accepts both.
- **Cover mode's `/healthz` answers only the machine itself**, as `/status` does: a request through a
  container's published port comes from the bridge's address, so test from inside the container, or ask
  for `/` (the cover) to see that the server is up.
- **Linux WebKit formats numbers with the system's ICU**, where Chromium, Firefox and Node bring their own.
  On Ubuntu 24.04 (the CI runner) Arabic gets Arabic-Indic digits (`٣`, `٦٫٢`), and Debian 13 gives Latin ones,
  as Node does. So a spec that matches Arabic text holding a number goes through `expectReading()` in
  `e2e/i18n.spec.ts`, which compares it in Latin digits.
- **The single file has no source tree beside it.** Code that reads a file of the checkout at runtime
  (`new URL('../x', import.meta.url)`, a path from `import.meta.dirname`) works from source and breaks in
  `dist/dead-drop.mjs`, where every module shares the file's own `import.meta`. Import what the server needs
  (as `server/lib/version.ts` imports `package.json`), resolve folders against `RUNTIME.home`
  (`server/lib/runtime.ts`), and run `npm run test:e2e:bundle` after such a change.
