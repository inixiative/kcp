#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { runCli } from './cli';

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
