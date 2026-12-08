/**
 * Runs once every e2e server answers, before any browser starts. A container's veth gets an IPv6
 * link-local address on the host a second or so after the container starts (once duplicate address
 * detection is done), and Chromium fails the requests in flight when the host's addresses change
 * (ERR_NETWORK_CHANGED). So with Docker (test:e2e:docker, test:e2e:nginx), this waits until no
 * address on the host is tentative (where `ip` exists: Linux).
 */
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export default async function globalSetup(): Promise<void> {
  if (!process.env.E2E_DOCKER_IMAGE) return;
  for (let tries = 0; tries < 100; tries++) {
    const tentative = spawnSync('ip', ['-6', '-o', 'addr', 'show', 'tentative'], {
      encoding: 'utf8',
    });
    if (tentative.status !== 0 || tentative.stdout.trim() === '') return;
    await sleep(100);
  }
}
