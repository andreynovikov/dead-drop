# The public demo: dead-drop.space

The landing page runs at `https://dead-drop.space` and the demo at `https://demo.dead-drop.space`, on a VPS
that also serves other sites. The demo's limits are low enough that it can't serve as a real exchange.
This folder holds everything specific to it; the rest is the ordinary install from
[docs/INSTALL.md](../../docs/INSTALL.md).

```
dead-drop.space, www  ──▶ nginx ──▶ /www/dead-drop.space/deploy/demo/site   landing page + demo-key.txt
demo.dead-drop.space  ──▶ nginx ──▶ 127.0.0.1:8080 ──▶ container andreygnovikov/dead-drop
daily timer ──▶ rotate-demo-key.sh ──▶ `keys add` in the container ──▶ demo-key.txt
```

| File                                         | What it is                                                    |
| -------------------------------------------- | ------------------------------------------------------------- |
| `compose.yml`                                | The app: the published image, reading `dead-drop.yaml`        |
| `dead-drop.yaml`                             | The app's settings: the demo's limits                         |
| `site/`                                      | The landing page (static: HTML, CSS, one script)              |
| `nginx/dead-drop.space.conf`                 | nginx for the landing page (and `www`, which redirects to it) |
| `rotate-demo-key.sh`                         | Adds a new public upload key and writes it to `demo-key.txt`  |
| `systemd/dead-drop-demo-key.{service,timer}` | Run the rotation daily at 04:00 UTC                           |

The repository is checked out in `/www/dead-drop.space`, like the VPS's other sites, and nginx serves the
landing page straight from its `deploy/demo/site/` (the icon from `web/`), so `git pull` updates it. The
demo's own nginx site is the shipped `deploy/nginx/dead-drop.conf` with its name put in (step 5).

## The demo's limits

| Setting                | Demo                          | Default                 |
| ---------------------- | ----------------------------- | ----------------------- |
| Per file / per drop    | 1 MiB / 5 MiB, 10 files       | 1 GiB / 2 GiB, 50 files |
| Expiry choices         | 10 min (default), 30 min, 1 h | 1 h to 7 days           |
| Per key, 24 h / stored | 512 MiB / 256 MiB             | 5 GiB / 5 GiB           |
| Stored in total        | 256 MiB, 1000 files           | 20 GiB                  |
| Uploads per address    | 20 an hour, 2 at a time       | 200, 4                  |
| Free-space floor       | max(2 GiB, 10 %)              | max(5 GiB, 10 %)        |

1 MiB fits text files and web images, but not phone photos, video or archives. The landing page quotes
the file size and the expiry: change its text, in all five languages, along with `dead-drop.yaml`.

## The release on the landing page

Beside its title the landing page shows the latest release (such as `v1.1.0`, small and grey), linked to
the release's notes on GitHub. `npm version` writes it there in the release commit (its `version` hook,
`scripts/stamp-landing.ts`), so the page shows it once the checkout here is pulled; a prerelease leaves
it as it is. It names the latest release, not what the demo runs: the demo moves to a release when
`compose.yml`'s image tag does.

## The landing page's languages

The landing page speaks the app's five languages, picked from the browser's language list by the
app's rules (English when none matches), so a visitor reads it in the language the demo will show.
English is the text of `index.html`, which visitors without JavaScript and search engines get; the
others are in `landing.js`, keyed by the `data-t` attributes of the elements they replace. The script
runs in `<head>` and keeps the page hidden until it has replaced the text, so no English shows first.
The translations are drafts, like the app's, and use the app's words (the buttons the steps name
among them).

A change of text goes into all five languages in the same commit: `test/unit/deploy/landing.test.ts`
fails on a key some language lacks, a text left in English, or a `[[…]]` (an inline element such as
`<b>` or a link) that doesn't match the page.

## The demo upload key

Uploading needs a key, and visitors have none, so the demo has a **public key**, shown on the landing page
with a copy button. Visitors paste it into the demo once; the page remembers it.

- Every visitor shares that key, so its quotas are the demo's quotas, and the per-address limits keep one
  visitor from spending them alone.
- `rotate-demo-key.sh` adds a new key every day, valid for two days, and writes it to
  `deploy/demo/site/demo-key.txt` in the checkout (git ignores it), which the landing page reads. A key copied elsewhere stops
  working within two days, and each new key starts with a fresh daily volume. The previous key keeps
  working for a day, so visitors with it remembered aren't cut off at once, and one failed run breaks
  nothing. After that, a returning visitor sees "This upload key has expired" and copies the new one.
- Downloading needs no key, so recipients only need the drop's code.

Two alternatives were rejected. A key handed to each visitor would need a service that writes
`keys.json`, which only the CLI does, plus anti-abuse measures of its own. A key in the demo's URL would
break the rule that nothing secret travels in URLs, and the app doesn't read one.

## Deploying on the VPS (Debian 13)

The steps assume nginx serves the existing sites. The new configs claim only the three names above, so
they leave the existing sites alone.

**0. DNS.** Point `dead-drop.space`, `www.dead-drop.space` and `demo.dead-drop.space` at the VPS: `A`
records, plus `AAAA` if it has IPv6. Turn off any forwarding at the registrar. Wait until
`dig +short demo.dead-drop.space` shows the VPS's address.

**1. Docker and nginx.** Install Docker Engine with the Compose plugin from Docker's apt repository
(<https://docs.docker.com/engine/install/debian/>), then nginx and certbot:

```sh
docker compose version            # the Compose plugin must answer
sudo apt-get install -y nginx certbot git
```

**2. The code.** The script, the timer and the nginx config expect it in `/www/dead-drop.space`:

```sh
sudo git clone https://github.com/andreynovikov/dead-drop.git /www/dead-drop.space
```

**3. The app.** If port 8080 is taken on the VPS, change it in `compose.yml` and in step 5's file.

```sh
sudo docker compose -f /www/dead-drop.space/deploy/demo/compose.yml up -d
sudo docker compose -f /www/dead-drop.space/deploy/demo/compose.yml ps     # healthy within ~30 s
curl -s http://127.0.0.1:8080/healthz
```

**4. Certificates.** There are two: one for the demo, one for the landing page and `www`. nginx can't load
the sites before the certificates exist, so start with a temporary HTTP-only site (as in INSTALL.md §6.2):

```sh
sudo install -d /var/www/letsencrypt
sudo tee /etc/nginx/conf.d/acme-bootstrap.conf >/dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name dead-drop.space www.dead-drop.space demo.dead-drop.space;
    access_log off;
    location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
}
EOF
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt -d demo.dead-drop.space \
  --deploy-hook "systemctl reload nginx"
sudo certbot certonly --webroot -w /var/www/letsencrypt -d dead-drop.space -d www.dead-drop.space \
  --deploy-hook "systemctl reload nginx"
sudo rm /etc/nginx/conf.d/acme-bootstrap.conf
```

**5. The nginx sites.**

```sh
cd /www/dead-drop.space
sed 's/drop\.example\.com/demo.dead-drop.space/g' deploy/nginx/dead-drop.conf \
  | sudo tee /etc/nginx/conf.d/demo.dead-drop.space.conf >/dev/null
sudo cp deploy/demo/nginx/dead-drop.space.conf /etc/nginx/conf.d/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --dry-run
```

**6. The key rotation.** The first run publishes the first key:

```sh
sudo cp /www/dead-drop.space/deploy/demo/systemd/dead-drop-demo-key.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start dead-drop-demo-key.service
sudo systemctl enable --now dead-drop-demo-key.timer
curl -s https://dead-drop.space/demo-key.txt          # ddk_…
```

**7. Check it.** Open `https://dead-drop.space`, copy the key, open the demo, press _Generate_ and _Open
drop_, paste the key and upload a small image. Open the same code in a private window and download it.
Then try a file over 1 MB: it is refused before any upload starts. `curl -sI https://demo.dead-drop.space/`
should show HSTS and the app's CSP (INSTALL.md §7 has the full checklist).

## Running it

| Task                    | Command                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Update the landing page | `sudo git -C /www/dead-drop.space pull`                                                                                                    |
| Upgrade the app         | Change the image's version in `compose.yml`, pull, then `sudo docker compose -f /www/dead-drop.space/deploy/demo/compose.yml up -d`        |
| Change a limit          | Edit `dead-drop.yaml` (and the landing page's text), then `up -d --force-recreate` as above: a plain `up -d` sees no change                |
| Logs                    | `sudo docker compose -f /www/dead-drop.space/deploy/demo/compose.yml logs --tail 50`; the rotation's in `journalctl -u dead-drop-demo-key` |
| Keys                    | `sudo docker compose -f /www/dead-drop.space/deploy/demo/compose.yml exec dead-drop dead-drop keys list`                                   |
| Publish a new key now   | `sudo systemctl start dead-drop-demo-key`                                                                                                  |

`keys list` grows by one key a day. The CLI can't remove records, and expired keys cost nothing.

The demo needs no backups: its files live an hour at most. If the volume is lost, the server starts a new
instance and the next rotation adds a key.

**Abuse.** Uploads are anonymous and encrypted, so you can't see what the demo holds. The small size cap and
one-hour expiry make it a poor place to host anything. If a key is abused anyway, publish a new one and
revoke the old one with its files at once:

```sh
sudo systemctl start dead-drop-demo-key
sudo docker compose -f /www/dead-drop.space/deploy/demo/compose.yml exec dead-drop dead-drop keys revoke demo-YYYY-MM-DD-HHMMSS --purge
```
