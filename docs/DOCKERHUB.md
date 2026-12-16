# Dead Drop

Anonymous, password-protected file exchange. Files are encrypted in the browser before upload, and the
server stores only ciphertext. Upload keys issued by the operator control who can upload; anyone who knows
a drop's password can download.

**Website and live demo:** https://dead-drop.space · **Source:** https://github.com/andreynovikov/dead-drop

If you'd rather not run a server, the developer of Dead Drop runs private instances for firms, each on the
firm's own domain, at https://dead-drop.cloud

## Run it

```sh
docker run -d --name dead-drop --restart unless-stopped \
  --read-only --cap-drop ALL -p 127.0.0.1:8080:8080 \
  -v dead-drop-data:/data andreygnovikov/dead-drop
docker exec dead-drop dead-drop keys add alice   # prints an upload key, once
```

Put it behind HTTPS: browsers allow the encryption code only on HTTPS pages (or on 127.0.0.1). The
repository has an nginx config, a Compose file and the full guide:
[docs/INSTALL.md](https://github.com/andreynovikov/dead-drop/blob/main/docs/INSTALL.md).

- Runs as the unprivileged `node` user on a read-only root filesystem; all state lives in `/data`.
- Configured with `DD_*` environment variables (size limits, quotas, expiry, rate limits), or a YAML
  settings file mounted read-only and named by `DD_CONFIG`, which the variables override:
  [docs/INSTALL.md §8.10](https://github.com/andreynovikov/dead-drop/blob/main/docs/INSTALL.md#810-a-settings-file).
- A drop's password or an upload key can travel as a picture that survives messengers' recompression
  (`keys add alice --picture > alice.png` draws a key's; use `docker exec` without `-t`).
- The page speaks English, Spanish, Chinese (Simplified), Arabic and Russian, following each visitor's
  browser settings (the translations are drafts, awaiting review by native speakers).
- Cover mode (`DD_COVER=on`, on a domain of its own): the site shows a working image compressor, its
  requests look like one's, files travel as PNG images, and only those pictures lead to the drops. What it
  hides, and what it doesn't:
  [docs/INSTALL.md §8.8](https://github.com/andreynovikov/dead-drop/blob/main/docs/INSTALL.md#88-cover-mode).
- Tags: each release's version (such as `1.0.0`), its `major.minor` (`1.0`) and `major` (`1`), and
  `latest`. Images for linux/amd64 and linux/arm64.
- Without Docker: each GitHub release also carries `dead-drop.mjs`, the server and the page in one file
  that the host's Node.js 24 or later runs.
- Each release lists its page's hashes (`dead-drop-page.sha256`), the same in both images and the single
  file, and carries `check-page.ts`, which checks the page an instance serves against them:
  [docs/INSTALL.md §7.2](https://github.com/andreynovikov/dead-drop/blob/main/docs/INSTALL.md#72-the-page-against-its-release).

## License

Source-available, not open source: PolyForm Noncommercial 1.0.0 or PolyForm Internal Use 1.0.0, as you
choose. See [LICENSE.md](https://github.com/andreynovikov/dead-drop/blob/main/LICENSE.md).
