# Installing and configuring Dead Drop

This guide takes you from an empty Linux server to a working Dead Drop at `https://drop.example.com`, then
covers every setting. It can also run under a path of a site you already have, such as
`https://example.com/drop/` ([§6.8](#68-under-a-path-of-an-existing-site)). Day-to-day operations (keys, backups, upgrades) are summarised in the README; the
design and its reasoning are in `docs/PLAN.md`.

## Contents

1. [How it fits together](#1-how-it-fits-together)
2. [Before you start](#2-before-you-start)
3. [Option A: Docker Compose (recommended)](#3-option-a-docker-compose-recommended)
4. [Option B: plain `docker run`](#4-option-b-plain-docker-run)
5. [Option C: systemd and Node.js, no Docker](#5-option-c-systemd-and-nodejs-no-docker)
6. [nginx and TLS](#6-nginx-and-tls)
7. [First run: check it works](#7-first-run-check-it-works)
8. [Configuration reference](#8-configuration-reference)
9. [Upload keys](#9-upload-keys)
10. [Data, backups and upgrades](#10-data-backups-and-upgrades)
11. [Troubleshooting](#11-troubleshooting)

## 1. How it fits together

```
browser ──HTTPS──▶ nginx (TLS, HSTS, rate limits) ──HTTP, 127.0.0.1:8080──▶ dead-drop (Node 24) ──▶ data directory
```

- **dead-drop** is a single Node.js process. It serves the web page and the API, and keeps all state in one
  data directory: ciphertext, file records, upload keys (as hashes) and the instance secret. There is no
  database. Run exactly one process per data directory.
- **The browser does all the encryption.** It needs the Web Crypto API and service workers, which browsers
  only offer on HTTPS pages (or on `http://127.0.0.1` for local testing). A TLS-terminating proxy in front
  is therefore required, not optional.
- **nginx** (or another proxy) terminates TLS, adds HSTS, passes the client's address in `X-Real-IP`, and
  adds a second layer of rate limiting. The app itself listens only on loopback.

## 2. Before you start

You need:

- A Linux server (x86-64 or arm64) you can `sudo` on, with ports 80 and 443 reachable from the internet.
- A domain name whose DNS `A`/`AAAA` record points at the server. This guide uses `drop.example.com`.
- Disk space for what you allow users to store: by default up to **20 GiB** of files (`DD_MAX_TOTAL_BYTES`),
  and the server refuses uploads once free space drops below **max(5 GiB, 10 %)** of the disk
  (`DD_MIN_FREE_BYTES`, `DD_MIN_FREE_PERCENT`). Plan for roughly the stored total plus that floor.
- Memory: the server streams every chunk, so it needs little (a few hundred MB is plenty). CPU use is light.
- For options A and B: Docker Engine with the Compose plugin (`docker compose version` should work).
- For option C: Node.js **24** or later (and `git` and npm only to build its single file yourself).
- nginx **1.25.1 or later** for the shipped config as is (older versions need a one-line change, see
  [§6.4](#64-older-nginx-versions)), and certbot or another way to get a TLS certificate.

Keep the data directory on a **local filesystem**. The server relies on atomic renames within it, and on
file-change notifications (with a 2-second polling fallback) to notice upload-key changes.

Pick one of the three install options, then continue with [§6](#6-nginx-and-tls).

## 3. Option A: Docker Compose (recommended)

### 3.1 Get the code

```sh
sudo mkdir -p /opt && cd /opt
sudo git clone <repository URL> dead-drop
cd /opt/dead-drop
```

### 3.2 Review the Compose file

`deploy/docker-compose.example.yml` is ready to use. It:

- builds the image from the repository (`build: ..`) and tags it `dead-drop:latest`;
- publishes the app on **`127.0.0.1:8080` only**, so it is reachable from nginx on the same host but not
  from the internet (Docker's published ports bypass host firewalls such as ufw, so binding to loopback
  matters);
- keeps all data in the named volume `dead-drop_dead-drop-data`;
- runs with a read-only root filesystem, no Linux capabilities and `no-new-privileges`;
- gives the server 20 seconds to stop (it needs at most about 10);
- caps Docker's log files at 3 × 10 MB.

To change settings, edit the `environment:` section (see [§8](#8-configuration-reference)), or keep them in
a settings file ([§8.10](#810-a-settings-file)) and uncomment its mount and `DD_CONFIG`. If you'd rather
keep your edits out of the repository, copy the file next to it (for example `deploy/docker-compose.yml`)
and use that name in the commands below.

### 3.3 Build and start

```sh
cd /opt/dead-drop
sudo docker compose -f deploy/docker-compose.example.yml up -d --build
sudo docker compose -f deploy/docker-compose.example.yml ps
```

Within about 30 seconds the status should read `healthy` (the image checks `GET /healthz` from inside the
container, which the app answers at its root to the machine itself, whatever its base path).

```sh
curl -s http://127.0.0.1:8080/healthz    # {"ok":true,"version":"1.0.0"}
sudo docker compose -f deploy/docker-compose.example.yml logs --tail 20
```

The log is JSON lines. A good start looks like `instance.created` (first start only), `store.rebuilt`,
`keys.loaded` and `server.started`.

### 3.4 A shortcut for the commands

The commands get long; an alias helps:

```sh
alias dd-compose='sudo docker compose -f /opt/dead-drop/deploy/docker-compose.example.yml'
dd-compose exec dead-drop dead-drop keys list
```

Continue with [§6 nginx and TLS](#6-nginx-and-tls).

## 4. Option B: plain `docker run`

```sh
cd /opt/dead-drop          # a clone of the repository
sudo docker build -t dead-drop:latest .
sudo docker volume create dead-drop-data
sudo docker run -d --name dead-drop --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --stop-timeout 20 \
  --log-opt max-size=10m --log-opt max-file=3 \
  -p 127.0.0.1:8080:8080 \
  -v dead-drop-data:/data \
  -e DD_LOG_LEVEL=info \
  dead-drop:latest
```

Add one `-e NAME=value` per setting you change, or mount a settings file ([§8.10](#810-a-settings-file)):
`-v /etc/dead-drop/config.yaml:/etc/dead-drop/config.yaml:ro -e DD_CONFIG=/etc/dead-drop/config.yaml`.
Settings are read at startup, so to change one, remove the container (`sudo docker rm -f dead-drop`) and
run it again with the new values; the data stays in the volume.

Run CLI commands inside the running container:

```sh
sudo docker exec dead-drop dead-drop keys list
```

**Using a host directory instead of a volume.** The container runs as UID 1000 (`node`), so the directory
must be writable by that UID and should be private:

```sh
sudo install -d -m 700 -o 1000 -g 1000 /srv/dead-drop
# then: -v /srv/dead-drop:/data
```

Continue with [§6 nginx and TLS](#6-nginx-and-tls).

## 5. Option C: systemd and Node.js, no Docker

This option runs the single file `dead-drop.mjs`: the server and the web page in one JavaScript file of
about 260 KB, which Node.js runs. Node isn't inside it, so your system's updates keep Node patched, and the
same file runs on x86-64 and arm64.

### 5.1 Install Node.js 24

Distribution packages are often older than 24. NodeSource's packages install `/usr/bin/node`, which is
what the unit file expects, and keep it updated with the rest of the system:

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource_setup.sh   # Debian/Ubuntu
sudo bash nodesource_setup.sh
sudo apt-get install -y nodejs
node --version            # v24.x or later
```

Any other way to get Node 24 works too; if `node` isn't at `/usr/bin/node`, change `ExecStart=` in the unit.
On an older Node the server refuses to start, and says which version it needs.

### 5.2 Create the service user and install the file

Every release on the repository's Releases page carries `dead-drop.mjs` and its checksum. Download both,
check the file, and take the unit file and the nginx configs (§5.4, §6) from the same release's source:

```sh
VERSION=v0.2.0      # the release you install
sudo useradd --system --home-dir /var/lib/dead-drop --shell /usr/sbin/nologin dead-drop
sudo install -d -m 755 /opt/dead-drop && cd /opt/dead-drop
sudo curl -fLO <repository URL>/releases/download/$VERSION/dead-drop.mjs
sudo curl -fLO <repository URL>/releases/download/$VERSION/dead-drop.mjs.sha256
sha256sum --check dead-drop.mjs.sha256      # dead-drop.mjs: OK
curl -fL <repository URL>/archive/refs/tags/$VERSION.tar.gz |
  sudo tar -xz --strip-components=1 --wildcards '*/deploy'
```

The checksum catches a damaged download. It comes from the same place as the file, so to rule out a
tampered release, build the file yourself from the release's tag: the build is reproducible, so it must
come out with the same checksum.

```sh
git clone <repository URL> dead-drop-src && cd dead-drop-src
git checkout $VERSION
npm ci --ignore-scripts --no-audit --no-fund   # build tools only (esbuild)
npm run build:bundle                           # dist/dead-drop.mjs and its checksum
cat dist/dead-drop.mjs.sha256
```

The file stays owned by root and read-only to the service; only the data directory is writable.

To run from a checkout instead, do `npm ci` and `npm run build` in `/opt/dead-drop`, and use
`/opt/dead-drop/server/cli.ts` in place of `/opt/dead-drop/dead-drop.mjs` in the unit's `ExecStart=` and
in the wrapper of §5.5.

### 5.3 Settings

Create `/etc/dead-drop/env` with the settings you want to change (one `NAME=value` per line, **no quotes**;
see [§8](#8-configuration-reference)):

```sh
sudo install -d -m 755 /etc/dead-drop
sudo install -m 640 -g dead-drop /dev/null /etc/dead-drop/env
sudoedit /etc/dead-drop/env
```

For example:

```
DD_MAX_TOTAL_BYTES=50GiB
DD_LOG_LEVEL=info
```

The unit already sets `DD_HOST=127.0.0.1`, `DD_PORT=8080` and `DD_DATA_DIR=/var/lib/dead-drop`; values in
the file override them.

To keep the settings grouped and commented in one file instead ([§8.10](#810-a-settings-file)), install it
and name it in `/etc/dead-drop/env` with `DD_CONFIG=/etc/dead-drop/config.yaml`. The unit's three variables
override the file's `host`, `port` and `data_dir`, so change those in `/etc/dead-drop/env`.

### 5.4 Install and start the unit

```sh
sudo cp /opt/dead-drop/deploy/systemd/dead-drop.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dead-drop
systemctl status dead-drop
journalctl -u dead-drop -n 20
curl -s http://127.0.0.1:8080/healthz
```

systemd creates `/var/lib/dead-drop` (mode 0700, owned by `dead-drop`). The unit is sandboxed: the service
can write only there, has no capabilities and can open only IP and Unix sockets.

### 5.5 A `dead-drop` command for the CLI

The CLI must run **as the `dead-drop` user** (files it writes must stay readable by the server) and **with
the same settings** as the server (it validates them and uses the quota defaults). A small wrapper does
both:

```sh
sudo tee /usr/local/bin/dead-drop >/dev/null <<'EOF'
#!/bin/sh
# Runs a Dead Drop CLI command as the service user, with the service's settings.
set -eu
cd /
export DD_DATA_DIR=/var/lib/dead-drop
if [ -f /etc/dead-drop/env ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%"${line##*[![:space:]]}"}    # drop trailing spaces, as systemd does
    case $line in
      DD_[A-Z]*=*) export "$line" ;;
    esac
  done </etc/dead-drop/env
fi
exec runuser -u dead-drop -- /usr/bin/node /opt/dead-drop/dead-drop.mjs "$@"
EOF
sudo chmod 755 /usr/local/bin/dead-drop
sudo dead-drop keys list
```

Run the CLI as the user that owns the data directory (the wrapper does). `keys.json` is mode 0600, so the
server reads it only if that user owns it. The CLI therefore refuses to run `add` or `revoke` as anyone
else; run as root (`sudo node …`, `docker exec -u 0`), it writes the file and hands it to the directory's
owner. If `keys.json` still ends up unreadable (a restore with the wrong owner, say), the server accepts
no key until it can read it again, so a revoke never silently fails, and logs `keys.unreadable` once. To
repair, `sudo chown dead-drop: /var/lib/dead-drop/keys.json`.

Continue with [§6 nginx and TLS](#6-nginx-and-tls).

## 6. nginx and TLS

`deploy/nginx/dead-drop.conf` is a complete configuration for a site of its own (to add Dead Drop to a site
you already run, under a path, see [§6.8](#68-under-a-path-of-an-existing-site)). It:

- redirects HTTP to HTTPS, except Let's Encrypt's checks, and serves HTTP/2 with TLS 1.2/1.3;
- adds HSTS (two years). The app sets its own CSP and other security headers;
- **turns access logging off** and keeps the error log at `crit`, because an access log would record every
  visitor's IP address and what they fetched;
- allows request bodies up to 5 MB (an upload is sent as encrypted chunks of 4 MiB + 16 bytes);
- streams API requests and responses without buffering, with 300-second timeouts (a 4 MiB chunk on a slow
  mobile link can take minutes);
- passes the client address in `X-Real-IP`;
- reuses its connections to the app, but closes idle ones after 4 seconds, before the app does (after 5);
- rate-limits the API (20 requests/s per address, bursts of 60), chunk transfers on their own (100/s,
  bursts of 200: each carries up to 4 MiB) and, more strictly, opening drops (30 per minute per address,
  bursts of 10). Requests over the limit get the app's own JSON error. When opening a drop, it asks to try
  again in a minute, and the page shows its usual "too many attempts" message. Anywhere else, it asks for a
  second, and the page waits that out and sends the request again.

### 6.1 Install nginx and certbot

```sh
sudo apt-get install -y nginx certbot     # Debian/Ubuntu
nginx -v                                  # 1.25.1 or later, or see §6.4
```

### 6.2 Get a certificate

The shipped config expects the certificate in `/etc/letsencrypt/live/drop.example.com/`. nginx can't load
the config before the certificate exists, so issue the first certificate through a temporary HTTP-only site:

```sh
sudo install -d /var/www/letsencrypt
sudo tee /etc/nginx/conf.d/acme-bootstrap.conf >/dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name drop.example.com;
    access_log off;
    location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
}
EOF
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt -d drop.example.com \
  --deploy-hook "systemctl reload nginx"
sudo rm /etc/nginx/conf.d/acme-bootstrap.conf
```

Any other certificate source works: point `ssl_certificate` and `ssl_certificate_key` at your files.

### 6.3 Install the site

```sh
sudo cp /opt/dead-drop/deploy/nginx/dead-drop.conf /etc/nginx/conf.d/dead-drop.conf
sudo sed -i 's/drop\.example\.com/YOUR.DOMAIN/g' /etc/nginx/conf.d/dead-drop.conf
```

Its port-80 block answers Let's Encrypt's renewal checks from `/var/www/letsencrypt`, the webroot used
above, and redirects everything else to HTTPS. If your certificates come from elsewhere, that location does
no harm (it answers 404). Check and load the site, and test a renewal:

```sh
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --dry-run
```

If the server has a default site (`/etc/nginx/sites-enabled/default` on Debian/Ubuntu), remove it unless
you need it: `sudo rm /etc/nginx/sites-enabled/default && sudo systemctl reload nginx`.

The file goes in `conf.d/` because its first lines (`map`, `limit_req_zone`, `upstream`) must sit in
nginx's `http` block, which includes `conf.d/*.conf`. If you put it elsewhere, make sure it's included
there, not inside a `server` block.

### 6.4 Older nginx versions

nginx before 1.25.1 doesn't know `http2 on;`. Replace

```nginx
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
```

with

```nginx
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
```

### 6.5 The client address

The app takes the client's address from `X-Real-IP` only when the connection comes from a trusted proxy
(`DD_TRUSTED_PROXIES`). The default trusts loopback and `172.16.0.0/12`, which covers nginx on the same
host in all three options: directly with systemd, and through Docker's bridge gateway with Docker (Docker
networks use `172.17.0.0/16` to `172.31.0.0/16` unless you changed Docker's address pools; on a host
with many Docker networks, newer ones get `192.168.x.x` ranges, which aren't trusted by default).

The Compose file (option A) narrows this: it gives the app a network with a fixed subnet,
`172.30.99.0/24`, and trusts only its gateway, `172.30.99.1`, where nginx's connections arrive. If that
subnet overlaps one of yours, `docker compose up` says so; change the subnet, the gateway and
`DD_TRUSTED_PROXIES` together.

If the proxy runs on another machine, or Docker uses other address ranges, set `DD_TRUSTED_PROXIES` to the
proxy's address. If you get this wrong in the safe direction (not trusted), every visitor shares the
proxy's address and therefore one set of rate limits. If you trust too much, anyone who can reach the app
directly could pick their own address and dodge the limits. The app's port must stay unreachable from
outside. The app warns once in its log about either mistake: `proxy.no_header` when a trusted peer sends
no `X-Real-IP`, and `proxy.untrusted` when an untrusted one does.

### 6.6 Other proxies

Any TLS proxy works if it:

- sets `X-Real-IP` to the client's address, **replacing** any value the client sent;
- accepts request bodies of at least 5 MB;
- doesn't limit a request's total time (slow links need it), and tolerates at least 2 minutes without data
  in either direction;
- ideally streams request bodies instead of buffering them, and caps requests in progress per client
  address (the shipped nginx configs allow 32; a page runs up to 8 transfers at once);
- closes idle connections to the app within 5 seconds, or doesn't reuse them: the app closes an idle
  connection after 5 seconds, and a request the proxy sends on it just then fails (nginx answers 502, and
  can't retry an upload);
- doesn't log client addresses, if you care about your users' anonymity.

### 6.7 Firewall

Only ports 80 and 443 need to be open. With the configurations above, port 8080 listens on loopback only.

### 6.8 Under a path of an existing site

Dead Drop can share a site with other apps, for example at `https://example.com/drop/`. Set
`DD_BASE_PATH=/drop`, and the app serves everything below that path and nothing outside it: the page, the
API and the health check (`/drop/healthz`). The same build works at any path, because the page loads its
files and calls the API relative to where it was loaded from.

**Prefer a (sub)domain of its own, such as `drop.example.com`, when you can.** Browsers keep sites apart
by origin (scheme, host and port), not by path. Every app on `https://example.com` can read what Dead Drop
keeps in the browser (a remembered upload key). A service worker that another app registers for the whole
site also handles Dead Drop's page: it may cache it, and if that app is compromised, it can change the code
that encrypts. A flaw in any app on the origin (cross-site scripting, a bad dependency, user uploads served
as HTML or JavaScript) can therefore reach the page where passwords are typed and files decrypted. Use a
path only next to apps you trust as much as Dead Drop.

The setup has two nginx files, both written for the path `/drop/`:

- `deploy/nginx/dead-drop-path.http.conf` defines the rate-limit zones and the upstream (the `http`
  context);
- `deploy/nginx/dead-drop-path.locations.conf` holds the locations, to include in the site's existing
  `server { listen 443 ssl; … }` block. They do what the full-site config does for the app's paths: no
  access log and an error log at `crit`, 5 MB bodies, streaming, 300 s timeouts between reads and writes,
  `X-Real-IP`, rate limits, a cap of 32 API requests in progress per address, and the JSON 429 reply.

```sh
sudo cp /opt/dead-drop/deploy/nginx/dead-drop-path.http.conf /etc/nginx/conf.d/
sudo install -d /etc/nginx/snippets
sudo cp /opt/dead-drop/deploy/nginx/dead-drop-path.locations.conf /etc/nginx/snippets/
# For another path than /drop/, replace it in both files, e.g. for /tools/drop/:
#   sudo sed -i 's#/drop/#/tools/drop/#g' /etc/nginx/conf.d/dead-drop-path.http.conf \
#     /etc/nginx/snippets/dead-drop-path.locations.conf
```

Add this line inside the site's HTTPS `server` block:

```nginx
include snippets/dead-drop-path.locations.conf;
```

Set `DD_BASE_PATH=/drop` like any other setting: `DD_BASE_PATH: /drop` under `environment:` in the
Compose file, `-e DD_BASE_PATH=/drop` with `docker run`, or a line in `/etc/dead-drop/env`. Restart the app,
then `sudo nginx -t && sudo systemctl reload nginx`. Check it with
`curl -s http://127.0.0.1:8080/drop/healthz` on the server, then follow [§7](#7-first-run-check-it-works)
with the path in every URL.

Things to know:

- **The path in nginx and `DD_BASE_PATH` must match**, and nginx must pass it on unchanged: keep
  `proxy_pass http://dead_drop;` without a trailing slash or other URI part, which would strip the path
  (the app then answers 404 to everything). `/drop` without the slash is redirected to `/drop/`.
- The locations use `^~`, so the site's regex locations (such as `location ~* \.(js|css)$` for its own
  static files) don't take Dead Drop's files.
- Headers that the site's `server` block sets with `add_header` (HSTS, say) are added to Dead Drop's
  responses too. That's fine, except for a site-wide `Content-Security-Policy`: browsers enforce it together
  with the app's own, so one stricter than the app's breaks the page.
- The site's own access and error logs stay as they are. For Dead Drop's paths only, the snippet turns the
  access log off and sends errors at `crit` to `/var/log/nginx/dead-drop.error.log`: nginx logs its own
  refusals (rate limits, oversized bodies) at `error`, with the visitor's address.

## 7. First run: check it works

### 7.1 The first run

Under a path ([§6.8](#68-under-a-path-of-an-existing-site)), add it to every URL below:
`https://YOUR.DOMAIN/drop/healthz`, `https://YOUR.DOMAIN/drop/`, and `http://127.0.0.1:8080/drop` for the
smoke test.

1. **Health**: `curl -s https://YOUR.DOMAIN/healthz` → `{"ok":true,…}`. In cover mode
   ([§8.8](#88-cover-mode)) only the server itself gets an answer: see there.
2. **Headers**: `curl -sI https://YOUR.DOMAIN/ | grep -iE 'strict-transport|content-security'` shows
   both an HSTS header and the app's CSP.
3. **Create an upload key** (see [§9](#9-upload-keys)), for example `dead-drop keys add me`.
4. **Upload**: open `https://YOUR.DOMAIN/`, press _Generate_, then _Open drop_. Paste the upload key into
   the upload area and upload a small file.
5. **Download**: in a private window (or another browser), open the site, type the same code and
   download the file.
6. **Logs**: you should see `session.opened`, `upload.started` and `upload.completed`, and nothing at level
   `error`.

For a heavier test from the server itself, run the smoke test against the app directly (not through
nginx, which replaces the per-client addresses the test uses). It needs the repository's source on the
machine where you run it (a checkout, such as `dead-drop-src` in §5.2; `dead-drop.mjs` doesn't include it)
and Node 24:

```sh
KEY=$(dead-drop keys add smoke --live 10MB)      # the CLI as in §9 (Compose: exec -T)
SMOKE_UPLOAD_KEY=$KEY node dead-drop-src/scripts/smoke-uploads.ts http://127.0.0.1:8080 \
  --uploads 20 --size 1MB --expect-published 10
dead-drop keys revoke smoke
```

It opens one drop from 20 simulated clients, races 20 uploads against the key's 10 MB quota, checks that
exactly 10 were stored, and deletes them. Exit code 0 means it passed. In cover mode
([§8.8](#88-cover-mode)) add `--cover`: the test then speaks the compressor's API and takes the settings from
its page, as the page does. Without it, a covered instance's "404" for the config says so. The report names
the API it tested (`"mode":"cover"`).

### 7.2 The page against its release

The page does the encryption, so a server that serves altered JavaScript gets the passwords and the files.
The version `/healthz` reports doesn't rule that out: it's the server's own claim. Each release lists the
SHA-256 of every file of its page in `dead-drop-page.sha256`, and of the cover's ([§8.8](#88-cover-mode)) in
`dead-drop-cover.sha256`: the same files in both images and the single file. `check-page.ts`, attached to
the release, compares what an instance serves with the list. It's one file that Node.js 24 or later runs
with nothing installed, and short enough to read before you run it. Anyone who uses the instance can run
it, from the network its visitors use:

```sh
curl -fLO https://github.com/andreynovikov/dead-drop/releases/latest/download/check-page.ts
node check-page.ts https://YOUR.DOMAIN/          # under a path: https://YOUR.DOMAIN/drop/
```

It takes the release from the version `/healthz` reports, fetches that release's list from GitHub, and
fetches the page as a browser does: the page itself, each file it loads, and `index.html`, with a current
Chrome's headers, over HTTP/2 where the server offers it, first as a new visitor, then as a returning one.
Each file must match the list. It also fails a file with a `Content-Type` the app doesn't send, without
`X-Content-Type-Options: nosniff`, with a `Refresh` or `Link` header, or (the page and its workers) whose
`Content-Security-Policy` is looser than the app's. Under a path, the path without its slash must redirect to
the app; on the standard port, plain HTTP, if it answers, must redirect to HTTPS. Caching that would let a
browser keep a file without asking again gets a warning. It ends with one sentence, such as "The page at
https://YOUR.DOMAIN/ is release v1.3.0's.", and its exit status:

- **0**: everything passed.
- **1**: something didn't, or the instance claims a release that doesn't exist. An unreleased commit, a dev
  build or a folder of your own in `DD_WEB_DIR` fails too: a failure says the page isn't the release's, not
  who changed it.
- **2**: no check was made (the instance or GitHub out of reach, no version shown, a release from before
  the lists). **Never a pass.**

`--release v1.3.0` names the release instead of taking the instance's word for it, and `--list FILE` uses a
list you have, such as one rebuilt from the release's tag; then nothing but the instance is contacted. A proxy
that intercepts TLS needs its CA in `NODE_EXTRA_CA_CERTS`. An instance that serves an older release's page,
and says so, passes; the report says when a newer release exists.

**In cover mode** `/healthz` shows no version from outside, so give `--release`. The app's own files answer
only to the cover cookie: open the site with a picture of yours, copy the cookie `__Host-sid` from the
browser's developer tools (Application or Storage, then Cookies), and put it in the environment, never on the
command line:

```sh
read -rs CHECK_PAGE_COOKIE && export CHECK_PAGE_COOKIE   # paste __Host-sid=…, then Enter
node check-page.ts https://YOUR.DOMAIN/ --release v1.3.0
```

Without it, the cover's own files are checked and the app's reported as not checked. The tool never prints
the cookie. A public list also means anyone can recognise a cover instance, and its release, with one request.

**What a pass shows, and what it doesn't.** It catches a page altered whoever asks: a replaced file, a
tampered image or build, a careless edit, a proxy that rewrites every response. It doesn't catch a server
that tells browsers from tools, or one visitor from another (by address, cookie, time, or whether the browser
has been there before): a pass shows the page isn't altered for every client, not that it isn't altered for
browsers, or for you. It covers the path the check took (its DNS answer, CDN edge and proxies), so run it
from the network your visitors use. It doesn't show what runs on the server, nor that the data the server
hands the page is honest. It doesn't show what browsers kept from an earlier compromise (below). Under a
path, the other apps on the same origin are outside it. And the list comes from the same place as the
release: whoever could change one could change the other. Rebuilding the list from the tag rules that out:

```sh
git clone --depth 1 --branch v1.3.0 https://github.com/andreynovikov/dead-drop.git dead-drop-src
cd dead-drop-src && npm ci --ignore-scripts && npm run build:bundle
node scripts/check-page.ts https://YOUR.DOMAIN/ --list dist/dead-drop-page.sha256
```

**Without Node**, `curl` and `sha256sum` compare the bodies (no headers, no redirects, and the requests don't
look like a browser's). In an empty folder:

```sh
curl -fLO https://github.com/andreynovikov/dead-drop/releases/download/v1.3.0/dead-drop-page.sha256
R=https://YOUR.DOMAIN/                           # with its trailing slash
curl -f --compressed -o index.html "$R"
for f in styles.css app.js favicon.svg sw.js pow-worker.js favicon-open.svg favicon-transfer.svg; do
  curl -f --compressed -o "$f" "$R$f"
done
sha256sum --check --strict dead-drop-page.sha256
```

No `-L`: the app's files are served without a redirect, and following one would check another server.
Releases up to v1.3.2 have no `favicon-open.svg` or `favicon-transfer.svg`: for those, the two `curl`s
fail and the list doesn't name the files.

**After an incident**, a pass shows what the server sends now, not what the browsers that opened the page
during the incident still run. The download worker is registered on every page load, so clear the site's data
(cache, storage and service workers) in every browser that opened the page then. Treat as known the passwords
typed then, and every upload key used then or remembered in a browser that opened the page then (the page
remembers the key by default): revoke those keys ([§9](#9-upload-keys)), and treat those drops' files as
read. On your own server, also check:

- the single file against its release's SHA-256 (`sha256sum --check dead-drop.mjs.sha256`, §5.2);
- a pulled image's digest (`docker image inspect --format '{{index .RepoDigests 0}}' IMAGE`) against the
  release notes' `andreygnovikov/dead-drop@sha256:…`; for an image built from a checkout (options A and B),
  that the checkout is the release's tag with no local changes (`git status`, `git describe --tags`), then
  rebuild it;
- the nginx site: no `sub_filter`, `map`, extra `location` or `root` that touches the app;
- the container's settings: no `DD_WEB_DIR`, nothing mounted over `/app`, a read-only root filesystem (or an
  empty `docker diff`).

That covers the server only as far as the host itself can be trusted.

## 8. Configuration reference

All settings are environment variables starting with `DD_`, and can live in a settings file too
([§8.10](#810-a-settings-file)), where a variable that is set overrides them. They're read once at
startup: restart (or recreate the container) after changing them. Upload keys are the exception: they're
managed with the CLI and the running server picks up changes within about 2 seconds.

The server **refuses to start** if a `DD_*` variable or a key in the file is unknown (usually a typo), a
value can't be parsed or is out of range, or values contradict each other. It prints
`Configuration error: …` naming the setting, and for one from the file, the file and the line.

### 8.1 Value formats

- **Sizes**: a number with an optional unit. `KB`, `MB`, `GB`, `TB` are decimal (1 MB = 1,000,000
  bytes); `KiB`, `MiB`, `GiB`, `TiB` are binary (1 MiB = 1,048,576 bytes). A bare number means bytes.
  Units are case-insensitive. Decimals work if the result is a whole number of bytes (`1.5GiB`).
- **Durations**: a number with a unit, which is required: `ms`, `s`, `m`, `h` or `d` (for example
  `90s`, `5m`, `1d`). A bare `7` is refused, so it can't be misread.
- **Expiry values** (`DD_TTL_CHOICES`, `DD_DEFAULT_TTL`, `DD_MAX_TTL`): durations of whole seconds, at
  least `1m`.
- **Address lists** (`DD_TRUSTED_PROXIES`): comma-separated IPv4 or IPv6 addresses or CIDR ranges. An
  empty value trusts nothing.

### 8.2 Network, paths and logging

| Setting              | Default                                | Meaning                                                                                                                                                                                               |
| -------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_HOST`            | `127.0.0.1` (Docker image: `0.0.0.0`)  | Address to listen on. In Docker, `0.0.0.0` is inside the container; publish the port on the host's loopback only.                                                                                     |
| `DD_PORT`            | `8080`                                 | Port to listen on (0–65535).                                                                                                                                                                          |
| `DD_DATA_DIR`        | `data` (Docker image: `/data`)         | Data directory. A relative path is taken from the app's directory (where `package.json` is, or where `dead-drop.mjs` is), not from the current directory.                                             |
| `DD_WEB_DIR`         | `web/dist`                             | The built web page, also relative to the app's directory. Rarely changed. `dead-drop.mjs` serves the page built into it and refuses this setting.                                                     |
| `DD_BASE_PATH`       | `/`                                    | The URL path the app is served under, e.g. `/drop` ([§6.8](#68-under-a-path-of-an-existing-site)). Segments may hold letters, digits, `-`, `_`, `~` and `.` (not first); a trailing slash is ignored. |
| `DD_LOG_LEVEL`       | `info`                                 | `debug`, `info`, `warn` or `error`. Logs never contain addresses, drop IDs, passwords, keys or file names at any level.                                                                               |
| `DD_TRUSTED_PROXIES` | `127.0.0.1/32, ::1/128, 172.16.0.0/12` | Proxies whose `X-Real-IP` header is believed ([§6.5](#65-the-client-address)).                                                                                                                        |

### 8.3 Storage limits

| Setting               | Default  | Meaning                                                                                                                                                                                                                      |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_MAX_FILE_BYTES`   | `1GiB`   | Largest file, measured before encryption.                                                                                                                                                                                    |
| `DD_MAX_DROP_BYTES`   | `2GiB`   | Most bytes one drop (one password) can hold.                                                                                                                                                                                 |
| `DD_MAX_DROP_FILES`   | `50`     | Most files one drop can hold (1–10,000).                                                                                                                                                                                     |
| `DD_MAX_TOTAL_BYTES`  | `20GiB`  | Most bytes stored on the server in total, including uploads in progress.                                                                                                                                                     |
| `DD_MAX_TOTAL_FILES`  | `100000` | Most files stored on the server in total, including uploads in progress. Small files cost the byte quotas little (8 KiB each at least), so this is what limits them. Each file takes about 300 bytes of the server's memory. |
| `DD_MIN_FREE_BYTES`   | `5GiB`   | Refuse new uploads when free disk space would drop below the larger of this and…                                                                                                                                             |
| `DD_MIN_FREE_PERCENT` | `10`     | …this percentage of the disk (0–99). Checked when an upload starts and again every 64 MiB written; an upload that crosses the floor is stopped. New uploads also need this percentage of the filesystem's inodes free.       |
| `DD_KEY_DAILY_BYTES`  | `5GiB`   | Default per-key volume in any rolling 24 hours (uploads in progress count; cancelled ones don't). Overridable per key with `keys add --daily`.                                                                               |
| `DD_KEY_LIVE_BYTES`   | `5GiB`   | Default per-key amount stored at once. Overridable per key with `keys add --live`.                                                                                                                                           |
| `DD_KEY_LIVE_FILES`   | `10000`  | Default per-key number of files stored at once, including uploads in progress. Overridable per key with `keys add --files`. It limits a key's share of small files, which cost the byte quotas little.                       |     |

These must be consistent, or the server won't start: `DD_MAX_FILE_BYTES` ≤ `DD_MAX_DROP_BYTES` ≤
`DD_MAX_TOTAL_BYTES`, `DD_MAX_DROP_FILES` ≤ `DD_MAX_TOTAL_FILES`, and `DD_MAX_FILE_BYTES` must not exceed
either per-key default; `DD_MAX_DROP_BYTES` and the per-key defaults must be at least 8 KiB. All byte quotas
count file sizes before encryption, but each file as at least 8 KiB (about what a small file takes on disk),
so empty files aren't free; `keys list` counts the same way. Encryption adds 16 bytes per 4 MiB, which only
the free-space floor accounts for.

### 8.4 Expiry and deletion

| Setting           | Default       | Meaning                                                                                                                                                                                                       |
| ----------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_TTL_CHOICES`  | `1h,1d,3d,7d` | The expiry choices offered in the upload area. No duplicates; none above `DD_MAX_TTL`.                                                                                                                        |
| `DD_DEFAULT_TTL`  | `1d`          | The preselected choice; must be one of `DD_TTL_CHOICES`.                                                                                                                                                      |
| `DD_MAX_TTL`      | `7d`          | Longest expiry the server accepts from any client.                                                                                                                                                            |
| `DD_BURN_GRACE`   | `5m`          | After a "delete after the first download" file is downloaded, how long it stays fetchable for downloads already in progress (new downloads are refused at once; `0s` allowed).                                |
| `DD_PARTIAL_IDLE` | `10m`         | An upload with no activity for this long is cancelled and its space released (at least `1m`). A page that lost the network pauses its upload and resumes it within this time; later, it starts the file over. |

"Delete after the first download" relies on the downloader's page: it tells the server once it has
decrypted the whole file, and only then is the file deleted. A modified client can download without
telling, and the file then stays until it expires. Expiry is the limit you can count on; burn only
shortens how long a file stays available.

### 8.5 Abuse protection

| Setting                    | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_SESSIONS_PER_IP_HOUR`  | `30`    | Drops one address may open per hour (1–1,000,000): the password-guessing surface. Proof-of-work challenges and upload-key checks get 4× this. IPv6 addresses are grouped by /64, and each /56 and /48 also has a budget of its own, 4× and 16× as large (every rate limit works this way).                                                                                            |
| `DD_EMPTY_OPENS_PER_HOUR`  | `300`   | Drops opened empty per hour, from all addresses together: a password guessed wrong opens one, and so does a new drop. Past it, measured over the last 10 minutes, the proof-of-work gets harder for everyone, twice the work per doubling of the rate, at most 16 times (+4 bits). The log shows each change as a `pow.surge` warning. Opening a drop that holds files doesn't count. |
| `DD_UPLOADS_PER_IP_HOUR`   | `200`   | Files one address may start uploading per hour (1–1,000,000).                                                                                                                                                                                                                                                                                                                         |
| `DD_ACTIVE_UPLOADS_PER_IP` | `4`     | Uploads one address may have in progress at once (1–1,000; the page uploads one file at a time).                                                                                                                                                                                                                                                                                      |
| `DD_POW_DIFFICULTY`        | `19`    | Proof-of-work for opening a drop, in bits (0–40). Each step up doubles the work: 19 takes about 0.3 s in Chrome on a desktop and about 1 s in Firefox on a mid-range phone.                                                                                                                                                                                                           |
| `DD_TICKET_TTL`            | `6h`    | How long an opened drop stays open before the page quietly reopens it (at least `1m`).                                                                                                                                                                                                                                                                                                |

### 8.6 Encryption and the page

| Setting                       | Default  | Meaning                                                                                                                                                                          |
| ----------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_KDF_ITERATIONS`           | `600000` | PBKDF2 iterations for deriving keys from a password (100,000–10,000,000). **Used only when the data directory is first created**; later changes are ignored with a warning.      |
| `DD_BLOB_FALLBACK_WARN_BYTES` | `256MiB` | Browsers that can't stream downloads (Safari, every iOS browser, Firefox on Android) hold the whole file in memory; above this size the page asks first.                         |
| `DD_COVER`                    | `off`    | `on` shows an image compressor at the site's root, and the app only to a picture of a drop or a key ([§8.8](#88-cover-mode)). Needs its own domain: refused with `DD_BASE_PATH`. |

`DD_KDF_ITERATIONS` is fixed per installation because changing it would change every drop's keys and make
existing drops unreachable. The value in use is stored in `instance.json`.

### 8.7 Example profiles

A small private server (a few people, modest disk):

```
DD_MAX_FILE_BYTES=500MiB
DD_MAX_DROP_BYTES=1GiB
DD_MAX_TOTAL_BYTES=10GiB
DD_KEY_DAILY_BYTES=2GiB
DD_KEY_LIVE_BYTES=2GiB
DD_MIN_FREE_BYTES=2GiB
```

A larger server with long-lived drops:

```
DD_MAX_FILE_BYTES=4GiB
DD_MAX_DROP_BYTES=8GiB
DD_MAX_TOTAL_BYTES=500GiB
DD_KEY_DAILY_BYTES=50GiB
DD_KEY_LIVE_BYTES=50GiB
DD_TTL_CHOICES=1h,1d,7d,30d
DD_DEFAULT_TTL=1d
DD_MAX_TTL=30d
DD_BLOB_FALLBACK_WARN_BYTES=512MiB
```

Large files on iPhones and iPads go through memory (see `DD_BLOB_FALLBACK_WARN_BYTES`), so very large
limits mainly help desktop users.

### 8.8 Cover mode

Cover mode is for keeping your files, and the fact that you exchange them, out of logs read by people who
have no business reading them: a proxy's, a DNS resolver's, a browser's history. Whether to use it on a
given network is each user's own decision and responsibility: a network's rules may forbid disguised tools,
and this is one.

With `DD_COVER=on`, the domain shows an image compressor, which works: anyone can compress a photo with it,
in their browser, and nothing about that photo is sent. The way in is a picture: a key picture
(`keys add … --picture`, [§9](#9-upload-keys)) or a drop picture made on the page. Chosen on the
compressor, a key picture opens a page for sending (_New drop picture_ makes a drop picture, saves it and
opens its drop, with the key in the upload area), and a drop picture of a drop that has files opens that
drop. Any other picture, and a picture of an empty or expired drop or of a revoked key, is compressed like
any photo. A drop is empty once its last file has expired or been deleted, which for a file marked _Delete
after the first download_ happens soon after that download. Its picture then no longer opens it from the
compressor. To open it again, to send more to it say, choose a key picture first, then _Use a drop picture_
on the page for sending. Lock, or 15 minutes without use, returns to the compressor. In this mode the page
remembers nothing in the browser (not even the upload key), and there is no way in by typing a code.

What it hides, and from whom:

- **Someone who finds the domain in a log** and opens it to see what it is finds an image compressor.
  Nothing else answers without a picture: the page, its scripts and its download worker are served only to
  a browser that a picture let in (a cookie, for 6 hours), there is no version and no settings to fetch,
  and `/healthz` answers only the machine itself (the image's health check still works).
- **A proxy that decrypts TLS and logs each request's URL, type and size**, as company proxies often do,
  sees a compressor's traffic: `POST /queue` and `POST /jobs`, images sent to `/images/…` and results
  fetched from `/results/….png`. Every chunk of a file travels as a PNG image both ways: a valid one, which
  shows noise. A URL from such a log, asked again without the session or the cookie, finds the compressor
  or "Not found".

What it doesn't hide:

- A proxy that keeps whole requests and replies: their bodies hold the API's field names (`lookupId`,
  `dropSecret`), its error codes and the page's script, which some proxies also send to a sandbox. A log
  that keeps headers holds the cookie and the session's ticket, good for 6 hours.
- Anyone watching the browser's network panel while a picture of ours is read sees a compressor that solves
  a proof of work and opens a session, then uploads "images" it never compressed.
- Anyone who knows this project: its source is public, so its paths and its page recognise a covered
  instance. Being found using a disguised tool may look worse than using an open one.
- The device: its history, the files it downloaded, and the cookie while it lasts; on a managed computer,
  the software that watches its screen.
- The neighbours: give the domain an address of its own, since reverse-IP lookups list every name on an
  address. URL filters often block new or uncategorised domains, so a domain with some age and a category
  fares better.

Before you turn it on:

- **No public upload key.** A key anyone can get, as on a public demo, lets anyone past the compressor.
- **Its own domain**, at the root: cover mode refuses `DD_BASE_PATH`.
- **No operator's details:** cover mode refuses `DD_OPERATOR_*` ([§8.9](#89-who-runs-it)), since the
  compressor names nobody. Tell your users who runs it where you hand them their pictures.
- **The current site config** ([§6.3](#63-install-the-site)), which serves cover mode unchanged and limits
  the compressor's requests as it does the normal ones. A copy installed before cover mode existed doesn't
  know the compressor's paths and passes them on without limits: install it again.
- **Tell your users** that a picture which only gets compressed means its drop is empty, expired or gone,
  or that the picture was cropped or edited; the page itself says nothing more, by design.

To check it: `/healthz` answers only where `/status` does ([§11](#11-troubleshooting)), so with Docker run
it inside the container (`… exec dead-drop wget -qO- http://127.0.0.1:8080/healthz`), and with systemd
`curl -s http://127.0.0.1:8080/healthz`. `https://YOUR.DOMAIN/healthz` and
`https://YOUR.DOMAIN/api/v1/config` are 404s, and `https://YOUR.DOMAIN/` is the compressor. The smoke test
([§7.1](#71-the-first-run)) with `--cover` checks that a drop opens and takes files, straight at the app as
there. Then, by hand, choose a key picture on the page, make a drop picture, upload a file, and open the picture in another browser. To check
the page against its release, give the page check the release and the cookie
([§7.2](#72-the-page-against-its-release)).

### 8.9 Who runs it

If you run Dead Drop for other people, such as a firm for its clients or an IT department for colleagues,
the page can say who runs it and link to your privacy notice, your imprint and a way to reach you. They
appear in a footer under the page, in the visitor's language. With none of them set, there is no footer.

| Setting                   | Default | Meaning                                                                                                                                             |
| ------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_OPERATOR_NAME`        | (none)  | Who runs this instance, shown as "Run by …". One line of text, at most 100 characters, shown exactly as written: never as HTML, and not translated. |
| `DD_OPERATOR_PRIVACY_URL` | (none)  | Your privacy notice: an `https://` address.                                                                                                         |
| `DD_OPERATOR_IMPRINT_URL` | (none)  | Your imprint (legal notice, Impressum): an `https://` address.                                                                                      |
| `DD_OPERATOR_CONTACT_URL` | (none)  | How to reach you: an `https://` page, or a `mailto:` address.                                                                                       |

Any of them may be set without the others, and an empty value counts as unset. The server refuses to start
on a link with another scheme (`http://` too), a relative one, one that holds a user name or password, or
one longer than 2,048 characters. A web page opens in a new tab, so a visitor who follows a link keeps an
open drop, and no link sends the page's address along. For example, in the Compose file's `environment:`:

```yaml
DD_OPERATOR_NAME: "Example Consulting Ltd"
DD_OPERATOR_PRIVACY_URL: "https://example.com/privacy"
DD_OPERATOR_IMPRINT_URL: "https://example.com/imprint"
DD_OPERATOR_CONTACT_URL: "mailto:office@example.com"
```

What you must publish, and where, depends on where you and your visitors are. In the EU a site that
handles visitors' data is generally expected to link a privacy notice, and in Germany and Austria a
business's site needs an imprint. This project gives no legal advice on it. For your notice: the app
stores what [§10.1](#101-whats-in-the-data-directory) lists, its logs hold no addresses
([§8.2](#82-network-paths-and-logging)), and it keeps visitors' addresses in memory only, for its rate
limits. What your proxy logs is yours to check ([§6](#6-nginx-and-tls)).

Cover mode ([§8.8](#88-cover-mode)) refuses these settings: the compressor names nobody, and anyone can
read the settings its page carries.

### 8.10 A settings file

Instead of variables, or beside them, the settings can live in one YAML file, grouped as this section
groups them, with a comment beside any value. The file can be reviewed and kept in version control, and
the same file serves Docker and systemd.

| Setting     | Default | Meaning                                                                                                                               |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_CONFIG` | (none)  | Path of the settings file. A relative path is taken from the app's directory, as `DD_DATA_DIR`'s is. Unset or empty, no file is read. |

[`deploy/dead-drop.example.yaml`](../deploy/dead-drop.example.yaml) holds every setting at its default,
commented out, with a line on each. Copy it, and uncomment what you change:

```yaml
server:
  base_path: /drop
  trusted_proxies: [172.30.99.1/32]
limits:
  max_total_bytes: 50GiB
expiry:
  choices: [1h, 1d, 7d]
operator:
  name: Example Consulting Ltd
  privacy_url: https://example.com/privacy
```

- **Keys.** The groups are `server` ([§8.2](#82-network-paths-and-logging)), `limits`
  ([§8.3](#83-storage-limits)), `expiry` ([§8.4](#84-expiry-and-deletion)), `abuse`
  ([§8.5](#85-abuse-protection)), `page` ([§8.6](#86-encryption-and-the-page)) and `operator`
  ([§8.9](#89-who-runs-it)). A key is its variable's name in lower case without `DD_`:
  `DD_MAX_TOTAL_BYTES` is `limits.max_total_bytes`, `DD_POW_DIFFICULTY` is `abuse.pow_difficulty`. Where the
  group already says it, the key is shorter: `expiry.choices`, `expiry.default` and `expiry.max` are
  `DD_TTL_CHOICES`, `DD_DEFAULT_TTL` and `DD_MAX_TTL`, and `operator.name`, `operator.privacy_url`,
  `operator.imprint_url` and `operator.contact_url` are the four `DD_OPERATOR_*` settings.
- **Values** are read as the variables' are ([§8.1](#81-value-formats)): `1GiB`, `7d`, `on`. Quotes are
  optional, and YAML's own types don't apply: `cover: off` is off, and `cover: true` is refused, as
  `DD_COVER=true` is. The two lists, `server.trusted_proxies` and `expiry.choices`, may be written in
  brackets, one `- item` per line, or as the variable's comma-separated text. A key with no value, or
  `[]`, counts as an empty variable. A relative `data_dir` or `web_dir` is taken from the app's directory,
  not the file's.
- **Which wins.** For each setting, a variable that is set wins, even when it is empty; then the file;
  then the default. The Docker image sets `DD_HOST`, `DD_PORT` and `DD_DATA_DIR`, and so does the systemd
  unit ([§5.3](#53-settings)), so there the file's `host`, `port` and `data_dir` don't apply: change those as
  variables. At startup the server logs `config.loaded` with the file's path and the variables that
  overrode a setting in it: their names, never their values.
- **The YAML it reads** is the part a settings file needs: comments, settings indented with spaces, values
  on one line (quoted if need be, double quotes with JSON's escapes such as `\"` and `\u00e9`), and the
  lists above. Anchors and aliases, tags, block values (`|`, `>`), a value over several lines, a key given
  twice and a tab in the indentation stop the server, which names the file, the line and the column.
- **The file** may hold at most 64 KiB of UTF-8 text. The server and every CLI command read it at
  startup; if it is missing or can't be read, the server refuses to start rather than run on its
  defaults. It holds no secrets, but whoever can change it decides which proxies are trusted and what the
  page says, so let the service read it and only root write it:

```sh
sudo install -d -m 755 /etc/dead-drop
sudo install -m 644 deploy/dead-drop.example.yaml /etc/dead-drop/config.yaml
sudoedit /etc/dead-drop/config.yaml
```

Then name it: with Docker Compose, uncomment the file's mount and `DD_CONFIG` in the Compose file
([§3.2](#32-review-the-compose-file)); with `docker run`, add
`-v /etc/dead-drop/config.yaml:/etc/dead-drop/config.yaml:ro -e DD_CONFIG=/etc/dead-drop/config.yaml`
([§4](#4-option-b-plain-docker-run)); with systemd, add `DD_CONFIG=/etc/dead-drop/config.yaml` to
`/etc/dead-drop/env` ([§5.3](#53-settings)), which the CLI wrapper ([§5.5](#55-a-dead-drop-command-for-the-cli))
reads too. Restart the server after changing the file.

## 9. Upload keys

Nobody can upload until you add a key; downloading needs only a drop's password. Run the CLI the way your
install option provides:

| Option        | Command prefix                                                                      |
| ------------- | ----------------------------------------------------------------------------------- |
| A: Compose    | `sudo docker compose -f deploy/docker-compose.example.yml exec dead-drop dead-drop` |
| B: docker run | `sudo docker exec dead-drop dead-drop`                                              |
| C: systemd    | `sudo dead-drop` (the wrapper from [§5.5](#55-a-dead-drop-command-for-the-cli))     |

```sh
dead-drop keys add alice                                 # prints the key once
dead-drop keys add "partner team" --expires 2026-12-31 --live 2GiB --daily 5GiB --files 500
dead-drop keys add bob --picture > bob.png               # the key drawn as a picture
dead-drop keys list                                      # status, expiry, quotas, usage
dead-drop keys revoke alice                              # stop accepting it
dead-drop keys revoke alice --purge                      # …and delete everything uploaded with it
dead-drop keys help
```

- The key (`ddk_…`) is printed once on stdout and everything else on stderr, so
  `KEY=$(dead-drop keys add alice)` captures just the key. With Compose, use `exec -T` when capturing
  output, so no terminal merges the two streams. Only its SHA-256 hash is stored; a lost key
  can't be recovered, so revoke it and add a new one.
- `--picture` writes the key drawn as a picture (a 1024 × 1280 PNG) to stdout, and its text to stderr
  with the rest. It refuses to write to a terminal, so redirect it to a file; with Compose that means
  `exec -T` (`… exec -T dead-drop dead-drop keys add bob --picture > bob.png`). On the page, the upload
  area's key field takes the picture ("Use a picture", or drop it on the field) as it takes typed text,
  and so does the one the delete dialogs show when that field is empty.
  Key pictures are tall and grey; the pictures the page makes for drops are square and coloured.
- A key picture is the key: anyone who has it can upload until the key is revoked or expires, so hand it
  over as you would the text. It may travel as a photo or as a file (messengers' recompression, scaling and
  HEIC conversion are fine), but uncropped: a cropped copy or a screenshot of it doesn't read. The picture
  is written in the browser or the CLI; the server never receives one.
- `--expires` takes `YYYY-MM-DD` (valid through that day, UTC), an ISO timestamp with a time zone, or a
  duration such as `30d`.
- `--daily` and `--live` take sizes (`500MiB`, `2GB`); `--files` takes a count. Each overrides the
  server's default (`DD_KEY_DAILY_BYTES`, `DD_KEY_LIVE_BYTES`, `DD_KEY_LIVE_FILES`) for that key.
- Changes reach the running server within about 2 seconds. A revoked key stops uploads in progress.
- Labels are unique among active keys (ignoring case); `revoke` accepts a label or the key's ID from
  `keys list`.
- `keys list` usage figures can lag the server by up to a minute.

## 10. Data, backups and upgrades

### 10.1 What's in the data directory

| Path             | Written by | Content                                                                                          |
| ---------------- | ---------- | ------------------------------------------------------------------------------------------------ |
| `instance.json`  | server     | Key-derivation salt and iterations, and the server secret. Created on first start.               |
| `keys.json`      | CLI        | Upload keys (hashes), labels, expiry, quotas, revocations.                                       |
| `key-usage.json` | server     | Per-key usage counters, written every minute and at shutdown.                                    |
| `drops/<id>/`    | server     | One folder per drop: a `.json` record and a `.bin` ciphertext per file; `.part` while uploading. |

Everything is created with owner-only permissions. Nothing in it is plaintext, but none of it is harmless
either. Every drop's keys depend on the password and on a secret the server derives from `instance.json`, so a
copy of `drops/` alone gives nothing to test a password against. Together with `instance.json`, though, the
file records (and the public key-derivation salt) let anyone who copies them try passwords offline, at the
speed of their hardware rather than the server's rate limits. Generated codes withstand that; custom passwords
may not, even past the page's strength floor (12 characters, no repeats, sequences or common passwords). Treat
the data directory and every backup or snapshot of it as secret, and keep backups of `instance.json` apart
from any of `drops/`.

### 10.2 Backups

`instance.json` is the one file you can't lose: without it every existing drop becomes unreachable, and the
server refuses to start on a data directory that has drops but no `instance.json`. It never changes, so one
copy taken after the first start is enough. Back up `keys.json` after you change keys. Drops expire within
days, so backing them up is optional; if you do, keep those backups apart from `instance.json`'s, as described
above.

```sh
# Option A
dd-compose cp dead-drop:/data/instance.json ./instance.json.backup
dd-compose cp dead-drop:/data/keys.json ./keys.json.backup
# Option B
sudo docker cp dead-drop:/data/instance.json ./instance.json.backup
# Option C
sudo cp -p /var/lib/dead-drop/instance.json /var/lib/dead-drop/keys.json /root/backup/
```

Copying the directory of a running server is safe: files are replaced atomically, and anything half
finished is cleaned up at the next start. To restore, stop the server, put the files back (owned by the
service user, mode 600) and start it; it rebuilds its index from the files.

### 10.3 Upgrading

```sh
# Option A
cd /opt/dead-drop && sudo git pull
dd-compose up -d --build
# Option B: git pull and rebuild as above, then remove and re-run the container as in §4
# Option C: download and check the new dead-drop.mjs as in §5.2, then
sudo systemctl restart dead-drop
```

With option C, Node's own fixes come with your system's updates (NodeSource's packages through `apt`);
restart the service after Node is upgraded.

**From 0.1.x to 1.0.0:** 1.0.0 derives a drop's keys from the password and a secret the server keeps in
`instance.json`, so files uploaded with 0.1.x can't be decrypted any more. Their drop still opens, but they
show as "(name can't be decrypted)" and don't download; they expire as usual, within `DD_MAX_TTL` (7 days by
default). A custom password that is too easy to guess no longer opens its drop either. Keys, `instance.json`
and settings carry over. One setting is new (`DD_EMPTY_OPENS_PER_HOUR`, default 300), and
`DD_MAX_DROP_BYTES`, `DD_KEY_DAILY_BYTES` and `DD_KEY_LIVE_BYTES` now need at least 8 KiB, since every file
counts for at least that.

The image's base, `node:24-alpine`, is pinned by digest in the Dockerfile (`NODE_IMAGE`), so a rebuild
changes only what `git pull` brought. To take Node's and Alpine's security fixes before a release moves the
pin, build on today's tag: `dd-compose build --build-arg NODE_IMAGE=node:24-alpine` (Option B: the same
argument to `docker build`).

After an upgrade, check the page against the new release ([§7.2](#72-the-page-against-its-release)).

On restart the server stops accepting connections, gives requests in flight up to 8 seconds, saves its
counters and exits. Uploads and downloads in progress at that moment usually fail and have to be started
again (the page retries each request for only a few seconds). Opened drops stay open: the new process
accepts their sessions.

### 10.4 Uninstalling

Stop and remove the service (`dd-compose down`, `docker rm -f dead-drop`, or
`systemctl disable --now dead-drop`), remove the nginx site and reload nginx. The data stays until you
delete the volume (`docker volume rm dead-drop_dead-drop-data` or `dead-drop-data`) or
`/var/lib/dead-drop`.

## 11. Troubleshooting

**`Configuration error: unknown setting(s): DD_…`.** A `DD_*` variable the server doesn't know, usually a
typo. Every `DD_*` name in the environment is checked, including ones meant for something else.

**`Configuration error: DD_…: …` or `… exceeds …`.** A value that can't be parsed or contradicts another;
the message names it. See [§8](#8-configuration-reference).

**`Refusing to start: …/instance.json is missing but …/drops holds data`.** The instance file was lost or
the data directory was copied without it. Restore `instance.json` from a backup. Creating a new one would
make every existing drop unreachable, which is why the server stops instead.

**The page says it needs HTTPS.** You opened it over plain HTTP (for example `http://server:8080`).
Browsers only allow its encryption code on HTTPS pages (and on `http://127.0.0.1`). Use the nginx site.

**Everyone gets "Too many attempts" quickly.** The app sees every visitor at the proxy's address: check
`DD_TRUSTED_PROXIES` against where the proxy connects from ([§6.5](#65-the-client-address)). For Docker,
find the network's gateway with
`sudo docker network inspect dead-drop_default --format '{{(index .IPAM.Config 0).Gateway}}'`.

**Everything under the path answers 404, or the page shows "Not found".** The app and nginx disagree
about the path: `DD_BASE_PATH` must be the path in the nginx locations, and `proxy_pass` must have no URI
part ([§6.8](#68-under-a-path-of-an-existing-site)). The log line `server.started` shows the URL the app
serves.

**Uploads fail with "413" or stop at the first chunk.** The proxy's body limit is below 5 MB
(`client_max_body_size`).

**Now and then a request fails with "502", and the app logs nothing about it.** The proxy reuses idle connections to
the app longer than the app keeps them (5 s). In nginx, set `keepalive_timeout 4s;` in the `upstream`
block, as the shipped configs do.

**Large uploads or downloads fail after a minute on slow connections.** The proxy's timeouts are too short,
or it limits a request's total time. nginx's `proxy_read_timeout` and `proxy_send_timeout` apply between two
reads or writes; the shipped configs allow 300 s. The app itself cuts a request only after 2 minutes in which
no data moved.

**The page says "This upload key isn’t valid" (or "Uploads are closed on this server") for a new key.** The
CLI and the server are looking at different data directories, or the server can't read `keys.json` (restored
or copied in as another user). Run the CLI as shown in
[§9](#9-upload-keys), then check the log for `keys.loaded` (or `keys.unreadable` / `keys.invalid`).

**`Permission denied` on `/data` (Docker with a host directory).** The directory must be writable by UID
1000; see [§4](#4-option-b-plain-docker-run).

**The container is `unhealthy`.** Look at `docker compose logs` (or `docker logs dead-drop`): usually a
configuration error at startup, which the container then repeats on every restart.

**"The server is running out of space" / "The server is full right now".** Free disk space fell below
the floor (`DD_MIN_FREE_BYTES` / `DD_MIN_FREE_PERCENT`, of bytes or of inodes: `df -i` shows those), or the
stored total reached `DD_MAX_TOTAL_BYTES` or `DD_MAX_TOTAL_FILES`. The log shows a `request.refused`
warning with `DISK_LOW` or `QUOTA_GLOBAL` once a minute while it lasts. Files expire on their own; you can
also raise the limits or add disk. To see where things stand, ask the app's status page. It answers only on
the server itself and not through nginx (from anywhere else the path doesn't exist), and with Docker only
from inside the container:

```sh
# A: Compose
sudo docker compose -f deploy/docker-compose.example.yml exec dead-drop wget -qO- http://127.0.0.1:8080/status
# B: docker run
sudo docker exec dead-drop wget -qO- http://127.0.0.1:8080/status
# C: systemd
curl -s http://127.0.0.1:8080/status
```

With `DD_BASE_PATH=/drop`, the path is `/drop/status`.

`"ok": false` means every new upload is refused now; `refusing` says why (`DISK_LOW`, `QUOTA_GLOBAL`).
`disk` gives the free space (less what uploads in progress have yet to write) and the floor, in bytes and
in inodes; `stored` the files and bytes held (uploads in progress included, each file counted as at least
8 KiB) against `DD_MAX_TOTAL_FILES` and `DD_MAX_TOTAL_BYTES`; `uploads` whether any key is active and how
many uploads are in progress; `pow` the proof-of-work difficulty asked now and its floor. If the status
doesn't answer at all, the disk is likely stuck: it asks the filesystem each time.

**Opening a drop takes longer than usual.** Many drops were opened empty within the last 10 minutes, more
than `DD_EMPTY_OPENS_PER_HOUR` allows: perhaps someone guessing passwords, perhaps just a busy hour. The
proof-of-work then gets harder for everyone (`pow.surge` warnings in the log, with `bits` and the rate) and
eases once the rate falls. If your users create many drops, raise the setting.

**Where are the access logs?** There are none, on purpose: neither the app nor the shipped nginx config
records visitors' addresses. The app logs events and error codes only.
