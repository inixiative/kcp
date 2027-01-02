#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchActiveReleaseEntry } from '@inixiative/daemon';
import { runCli } from './cli';

// Delegate global `kcp` invocations (including Claude hooks) to the active proven daemon release.
if (process.env.KCP_DELEGATED !== '1' && !process.env.INIXIATIVE_DAEMON_RELEASE_DIR) {
  const activeEntry = fetchActiveReleaseEntry('kcp', 'dist/cli.js');
  const currentEntry = resolve(fileURLToPath(import.meta.url));
  if (activeEntry && resolve(activeEntry) !== currentEntry) {
    const res = spawnSync(process.execPath, [activeEntry, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, KCP_DELEGATED: '1' },
    });
    process.exit(res.status ?? 1);
  }
}

// RFC 9562 UUIDv7 shim so `@inixiative/signet` works natively under Node >= 20 without Bun.
const randomUUIDv7 = (): string => {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

const runtimeGlobal = globalThis as { Bun?: { randomUUIDv7?: () => string } };
if (!runtimeGlobal.Bun) {
  runtimeGlobal.Bun = { randomUUIDv7 };
} else if (!runtimeGlobal.Bun.randomUUIDv7) {
  runtimeGlobal.Bun.randomUUIDv7 = randomUUIDv7;
}

void runCli(process.argv.slice(2));
