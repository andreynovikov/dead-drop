# Dead Drop

[![CI](https://github.com/andreynovikov/dead-drop/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andreynovikov/dead-drop/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andreynovikov/dead-drop?sort=semver)](https://github.com/andreynovikov/dead-drop/releases/latest)
[![Docker Hub](https://img.shields.io/docker/v/andreygnovikov/dead-drop?sort=semver&label=docker%20hub)](https://hub.docker.com/r/andreygnovikov/dead-drop)
[![License: PolyForm Noncommercial or Internal Use](https://img.shields.io/badge/license-PolyForm%20Noncommercial%20%7C%20Internal%20Use-blue)](LICENSE.md)

Anonymous, password-protected file exchange. Files are encrypted in the browser before upload, and the server
stores only ciphertext. Upload keys issued by the operator control who can upload; anyone who knows a drop's
password can download from it.

The page speaks English, Spanish, Chinese (Simplified), Arabic (laid out right to left) and Russian. It follows
the browser's language settings; there is nothing to configure. The translations are drafts until native
speakers have reviewed them: corrections are welcome.

A drop's password, or an upload key, can also travel as a picture: a grid of large tiles that the page (or,
for a key, the CLI) draws and reads back, and that survives what messengers and phone galleries do to photos
(recompression, scaling, HEIC). Not a QR code: nothing but this page reads it. Drop pictures are square and
coloured, key pictures tall and grey.

In cover mode (`DD_COVER=on`) the domain shows a working image compressor, its requests look like one's,
every file travels as PNG images, and only those pictures lead to the drops: for an instance whose domain
or traffic may turn up in someone's logs. What it hides, and what it doesn't, is in docs/INSTALL.md §8.8.

**Website and live demo: [dead-drop.space](https://dead-drop.space)** (the demo takes text files and web
images up to 1 MB, and deletes each one after its first download, or within an hour at most).

If you'd rather not run a server, the developer of Dead Drop runs private instances for firms, each on the
firm's own domain, at [dead-drop.cloud](https://dead-drop.cloud).

The design, crypto format, API and limits are in `docs/PLAN.md`; contributor conventions in `AGENTS.md`.

## Quick start (development)

```sh
nvm use          # Node 24
npm install
npm run dev      # http://127.0.0.1:8080
npm run check    # typecheck + lint + unit/integration tests
npm run test:e2e # Playwright: desktop + mobile, Chromium/Firefox/WebKit
```

## Deploying

The server is Node 24 running its TypeScript source directly, or the same code bundled into one file. It
has no runtime npm dependencies, refuses to run on an older Node, keeps everything on the filesystem (one
data directory) and must run as a single process. Put it behind nginx (or
another TLS proxy) on the same host: browsers only allow the encryption code on HTTPS or on `127.0.0.1`.

[docs/INSTALL.md](docs/INSTALL.md) walks through each option step by step, including TLS certificates,
every setting, and troubleshooting. The summary:

### Docker (recommended)

```sh
docker compose -f deploy/docker-compose.example.yml up -d --build
docker compose -f deploy/docker-compose.example.yml exec dead-drop dead-drop keys add alice
```

Or without Compose:

```sh
docker build -t dead-drop .
docker run -d --name dead-drop --restart unless-stopped --read-only --cap-drop ALL \
  -p 127.0.0.1:8080:8080 -v dead-drop-data:/data dead-drop
docker exec dead-drop dead-drop keys add alice
```

The image runs as the unprivileged `node` user with a read-only root filesystem; all state lives in the
`/data` volume. To use a host directory instead of a named volume, make it writable by UID 1000.

### nginx

`deploy/nginx/dead-drop.conf` is a complete server block: TLS, HSTS, a 5 MB body limit (one encrypted chunk),
unbuffered streaming for the API, a second layer of rate limiting, and **no access log** (it would record
every visitor's address). Replace `drop.example.com` and the certificate paths, then `nginx -t && nginx -s reload`.

To run Dead Drop under a path of a site you already have (`https://example.com/drop/`), set
`DD_BASE_PATH=/drop` and use `deploy/nginx/dead-drop-path.http.conf` and `dead-drop-path.locations.conf`
instead ([docs/INSTALL.md §6.8](docs/INSTALL.md#68-under-a-path-of-an-existing-site)). The same build works
at any path. A domain of its own is safer: browsers separate sites by origin, not by path, so the other apps
on that site share Dead Drop's browser storage and can affect its page.

The app reads the client address from `X-Real-IP`, and only when the connection comes from a trusted proxy
(`DD_TRUSTED_PROXIES`, by default loopback and Docker's `172.16.0.0/12`). If nginx runs elsewhere, set it to
nginx's address; otherwise every visitor shares one rate limit.

### Without Docker (systemd)

Every release carries `dead-drop.mjs`: the server and the web page in one JavaScript file, run by the
system's Node 24 or later (`node dead-drop.mjs serve`), so system updates keep Node patched. Build it
yourself with `npm run build:bundle` (into `dist/`); the build is reproducible, so its SHA-256 matches the
release's. `deploy/systemd/dead-drop.service` runs it from `/opt/dead-drop` as a `dead-drop` system user,
with data in `/var/lib/dead-drop` and a hardened sandbox; settings go in `/etc/dead-drop/env`, or in a
settings file it names. See
[docs/INSTALL.md §5](docs/INSTALL.md#5-option-c-systemd-and-nodejs-no-docker).

### Settings

Everything is configured with `DD_*` environment variables, listed with their defaults in
`docs/PLAN.md` §6: size limits, quotas, expiry choices, rate limits, proof-of-work difficulty. The same
settings can live in one YAML file, grouped and commented, which `DD_CONFIG` names and a variable that is
set overrides; `deploy/dead-drop.example.yaml` lists them all
([docs/INSTALL.md §8.10](docs/INSTALL.md#810-a-settings-file)). The server refuses to start on an unknown
`DD_*` name or key (a typo would otherwise be ignored) or a contradictory value, and says why, and where.

## Operations

Examples use `dead-drop …`. With Compose that's `docker compose -f deploy/docker-compose.example.yml exec
dead-drop dead-drop …`; with systemd, the wrapper from [docs/INSTALL.md §5.5](docs/INSTALL.md#55-a-dead-drop-command-for-the-cli),
which runs the CLI as the service user with the settings in `/etc/dead-drop/env`.

### Upload keys

Nobody can upload until you add a key. Downloading needs only a drop's password.

```sh
dead-drop keys add alice                    # prints the key once: send it to Alice
dead-drop keys add "sales team" --expires 30d --live 2GiB --daily 5GiB
dead-drop keys add carol --picture > carol.png   # the key drawn as a picture (Compose: exec -T)
dead-drop keys list                         # status, expiry, quotas and usage of every key
```

The key is the only thing printed on stdout, so `KEY=$(dead-drop keys add alice)` captures it. Only its
SHA-256 is stored: a lost key can't be shown again, so revoke it and add a new one. With `--picture`, the
key's picture goes to stdout and its text to stderr; the picture is the key, so hand it over as you would
the text, uncropped.

### Revoking a key

```sh
dead-drop keys revoke alice           # no more uploads or deletes with it
dead-drop keys revoke alice --purge   # …and delete every file uploaded with it
```

The running server picks up the change within about 2 seconds, without a restart. Uploads in progress with
that key are stopped.

### Backups

Everything is in the data directory (`/data` in Docker):

- `instance.json` holds the key-derivation salt and the server's secret. **Without it, every existing drop is
  unreachable**, and the server refuses to start on data that lacks it. Back it up once; it never changes.
  Keep it private, and apart from any backup of `drops/`: it signs session tickets, and with a copy of
  `drops/` it allows guessing passwords offline.
- `keys.json` holds the upload keys (as hashes). Back it up after every `keys` change.
- `drops/` holds ciphertext that expires within days (7 at most, by default). Backing it up is optional.
- `key-usage.json` holds per-key usage counters, flushed every minute.

Files are written atomically, so copying a running server's directory is safe: a half-finished upload is
cleaned up at the next start. To restore, stop the server, put the files back and start it; it rebuilds its
index from disk.

### Upgrading

```sh
git pull
docker compose -f deploy/docker-compose.example.yml up -d --build
```

On `SIGTERM` the server stops accepting connections, gives requests in flight 8 seconds to finish, flushes
its usage counters and exits. Uploads in progress at that moment fail and have to be started again (upload
sessions live in memory). The data format is versioned (`formatVersion` in `instance.json`, `v` in each
file record); an upgrade that changes it says so.

**From 0.1.x to 1.0.0:** 1.0.0 derives a drop's keys from the password and a secret the server keeps in
`instance.json`, so files uploaded with 0.1.x can't be decrypted any more. Their drop still opens, but they
show as "(name can't be decrypted)" and don't download; they expire as usual, within `DD_MAX_TTL` (7 days by
default). A custom password that is too easy to guess no longer opens its drop either. Keys, `instance.json`
and settings carry over. One setting is new (`DD_EMPTY_OPENS_PER_HOUR`, default 300), and
`DD_MAX_DROP_BYTES`, `DD_KEY_DAILY_BYTES` and `DD_KEY_LIVE_BYTES` now need at least 8 KiB, since every file
counts for at least that.

### Logs and monitoring

The server logs JSON lines on stdout: events, byte counts and error codes, never addresses, drop IDs,
passwords, keys or file names. `DD_LOG_LEVEL` sets the level (`debug`, `info`, `warn`, `error`). Errors are
the server's own failures: `http.unhandled` names the route and the error code (`EIO`, `ENOSPC` …), and
`chunk.read_failed` a failed read of a stored file. A client that gives up mid-upload or mid-download is
logged at `debug`. Refusals by the rate limits are logged once a minute per limit, with a count
(`rate.limited`). Every other refused request is counted by error code and logged once a minute as
`request.refused` (say `KEY_EXPIRED`, `QUOTA_KEY_LIVE`); `DISK_LOW` and `QUOTA_GLOBAL` are warnings, since
they mean the server refuses all uploads until files expire or you add room. A limit named `….overflow` (say `session.overflow`) means its table of
100,000 clients was full of active ones, so new clients shared one budget: a sign of an attack from many
addresses. `proxy.no_header` and `proxy.untrusted` warn, once each, that the
trusted-proxy setting doesn't match how requests arrive (docs/INSTALL.md §6.5).
`GET /healthz` (below `DD_BASE_PATH`, if set) answers `{"ok":true,"version":"…"}`; the Docker image uses
it as its health check. In cover mode it answers only on the server itself, as `/status` does. `GET /status`, beside it, answers only on the server itself (from 127.0.0.1 or ::1,
and not through a proxy): whether the disk floor or the server's caps stop every new upload (`ok`,
`refusing`), with the free space, stored files and bytes against their limits, the uploads in progress and
the proof-of-work difficulty (docs/INSTALL.md §11).

The version `/healthz` reports is the server's own claim: an altered build can report any version. To check
that an instance serves a release's page unchanged, run `check-page.ts`, which each release carries and
Node.js 24 runs alone: `node check-page.ts https://drop.example.org/`. It fetches every file of the page as a
browser would and compares each with the release's list of SHA-256 hashes (`dead-drop-page.sha256`). A pass
shows that the page isn't altered for every client, not that it isn't altered for browsers or for you, nor
what runs on the server. Exit status 2 means no check was made, and is never a pass. Releases from before
the tool came in have no list, so their page can't be checked (docs/INSTALL.md §7.2).

To check a deployment end to end, `scripts/smoke-uploads.ts` (run from a checkout) opens a drop and
uploads into it from 20 simulated clients at once, with a key you add for the purpose, then checks that the
quotas held and deletes its files. Point it at the app itself, not at nginx: the clients are told apart by
`X-Real-IP`, which nginx replaces. Under a base path, include it in the URL (`http://127.0.0.1:8080/drop`).
In cover mode, add `--cover`: it then speaks the compressor's API and reads the settings from its page.

```sh
SMOKE_UPLOAD_KEY=ddk_… node scripts/smoke-uploads.ts http://127.0.0.1:8080 --uploads 20 --size 1MB
```

## License

Source-available, not open source: the [PolyForm Noncommercial License 1.0.0](LICENSES/PolyForm-Noncommercial-1.0.0.md)
or the [PolyForm Internal Use License 1.0.0](LICENSES/PolyForm-Internal-Use-1.0.0.md), as you choose. Companies
may run Dead Drop for their own file exchange, including with their customers and partners; nobody may sell
it or offer it to others as a commercial service. See [LICENSE.md](LICENSE.md).
