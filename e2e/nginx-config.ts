/**
 * The nginx configs for `npm run test:e2e:nginx`, made from the shipped files in deploy/nginx/
 * with as few changes as running them in a test needs: the certificate's path and, unless
 * `shipped`, rate limits loose enough for a whole suite from one address. nginx shares the app
 * container's network, so the upstream 127.0.0.1:8080 stays. Each change must find its target, so
 * a reworded config fails here rather than going untested.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const deploy = resolve(import.meta.dirname, '..', 'deploy', 'nginx');

export interface NginxSite {
  /**
   * The port the path variant's site listens on: the one the test reaches, so that nginx's own
   * redirects (/drop to /drop/) keep it. The site config listens on 443, as shipped.
   */
  readonly port: number;
  /** Use the path configs (dead-drop-path.*.conf) for this base path; the site config if absent. */
  readonly basePath?: string | undefined;
  /** Keep the shipped rate limits (the edge server's), instead of loosening them. */
  readonly shipped?: boolean;
}

/** Writes the contents of /etc/nginx/conf.d for `site` into `dir`, emptying it first. */
export function writeNginxConfig(dir: string, site: NginxSite): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'snippets'), { recursive: true });
  const rates = (text: string) => (site.shipped ? text : loosenRates(text));
  const conns = (text: string) => (site.shipped ? text : loosenConns(text));

  if (site.basePath === undefined) {
    let conf = read('dead-drop.conf');
    conf = replace(conf, '/etc/letsencrypt/live/drop.example.com/', '/certs/', 2);
    writeFileSync(join(dir, 'dead-drop.conf'), conns(rates(conf)));
    return;
  }
  // The path configs serve /drop/; their header says to replace every "/drop/" for another path.
  const path = (text: string) => text.replaceAll('/drop/', `${site.basePath}/`);
  const http = read('dead-drop-path.http.conf');
  writeFileSync(join(dir, 'dead-drop-path.http.conf'), rates(path(http)));
  const locations = read('dead-drop-path.locations.conf');
  writeFileSync(join(dir, 'snippets', 'dead-drop-path.locations.conf'), conns(path(locations)));
  // The existing site the app shares: a plain HTTPS server, as the path configs expect.
  writeFileSync(
    join(dir, 'site.conf'),
    [
      'server {',
      `    listen ${site.port} ssl;`,
      '    http2 on;',
      '    server_name example.com;',
      '    ssl_certificate     /certs/fullchain.pem;',
      '    ssl_certificate_key /certs/privkey.pem;',
      '    include /etc/nginx/conf.d/snippets/dead-drop-path.locations.conf;',
      '}',
      '',
    ].join('\n'),
  );
}

/** Rates far above what the suite's parallel tests need. */
function loosenRates(conf: string): string {
  const chunks = replace(conf, 'rate=100r/s', 'rate=2000r/s');
  return replace(replace(chunks, 'rate=20r/s', 'rate=1000r/s'), 'rate=30r/m', 'rate=1000r/s');
}

/** A connection cap far above what the suite's parallel tests need. */
function loosenConns(conf: string): string {
  return replace(conf, 'limit_conn dead_drop_conn 32;', 'limit_conn dead_drop_conn 4096;');
}

function read(name: string): string {
  return readFileSync(join(deploy, name), 'utf8');
}

function replace(text: string, from: string, to: string, count = 1): string {
  const found = text.split(from).length - 1;
  if (found !== count) {
    throw new Error(`deploy/nginx: expected ${count} × "${from}", found ${found}`);
  }
  return text.replaceAll(from, to);
}
