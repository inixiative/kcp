import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OsServiceManager, OsUnitSpec } from '@inixiative/daemon';
import { installKcpDaemon, KCP_DAEMON_LABEL, uninstallKcpDaemon } from '../src/daemon';
import { makeKcpDeviceHandlers } from '../src/deviceOps';

const dirs: string[] = [];
const makeTemp = (prefix = 'kcp-daemon-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeMemoryManager = (): OsServiceManager & { loaded: Map<string, OsUnitSpec> } => {
  const loaded = new Map<string, OsUnitSpec>();
  return {
    loaded,
    isLoaded: async (label) => loaded.has(label),
    pidOf: async (label) => (loaded.has(label) ? 4321 : null),
    installUnit: async (unit) => {
      const existed = loaded.has(unit.label);
      loaded.set(unit.label, unit);
      return { changed: !existed, path: `/mock/${unit.label}` };
    },
    unloadUnit: async (label) => {
      loaded.delete(label);
    },
  };
};

const baseFrame = {
  type: 'operation.request' as const,
  requestId: crypto.randomUUID(),
  signetId: crypto.randomUUID(),
  acceptedRevision: 1,
  deviceId: crypto.randomUUID(),
};

describe('KCP daemon adoption and Signet daemon.* operations', () => {
  test('installKcpDaemon registers com.inixiative.kcp and daemon.{status,configure,update} manage it', async () => {
    const daemonHomeDir = makeTemp('daemon-home-');
    const kcpHomeDir = makeTemp('kcp-home-');
    const userHome = makeTemp('user-home-');
    const osManager = makeMemoryManager();

    const reg = await installKcpDaemon({
      home: kcpHomeDir,
      url: 'https://api.kingdom.inixiative.com',
      cwd: userHome,
      skipEnsureBun: true,
      daemonOptions: { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' },
    });
    expect(reg.enabled).toBe(true);
    expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(true);

    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: kcpHomeDir,
      cwd: userHome,
      userHome,
      daemonMode: true,
      daemonOptions: { daemonHomeDir, osManager },
      exec: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false }),
      fetch: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });

    // daemon.status reports KCP running with autoUpdate=apply
    const statusRes = await handlers['daemon.status']?.({
      ...baseFrame,
      operation: 'daemon.status',
      input: { service: 'kcp' },
    });
    expect(statusRes?.ok).toBe(true);
    if (statusRes?.ok) {
      expect(statusRes.result.services).toHaveLength(1);
      expect(statusRes.result.services[0]?.id).toBe('kcp');
      expect(statusRes.result.services[0]?.registered).toBe(true);
      expect(statusRes.result.services[0]?.autoUpdate).toBe('apply');
      expect(statusRes.result.services[0]?.runningUnits).toBe(1);
    }

    // daemon.update queues an update trigger cleanly without self-booting
    const updateRes = await handlers['daemon.update']?.({
      ...baseFrame,
      operation: 'daemon.update',
      input: { service: 'kcp' },
    });
    expect(updateRes?.ok).toBe(true);
    if (updateRes?.ok) {
      expect(updateRes.result).toEqual({ service: 'kcp', state: 'queued' });
    }

    // daemon.configure updates settings scoped to kcp
    const cfgRes = await handlers['daemon.configure']?.({
      ...baseFrame,
      operation: 'daemon.configure',
      input: { service: 'kcp', autoUpdate: 'check', enabled: false },
    });
    expect(cfgRes?.ok).toBe(true);
    if (cfgRes?.ok) {
      expect(cfgRes.result.service.autoUpdate).toBe('check');
      expect(cfgRes.result.service.enabled).toBe(false);
    }
    expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(false);

    await uninstallKcpDaemon({ daemonHomeDir, osManager });
  });

  test('device.inspect detects ~/.foundry/acp-launch.json and daemonMode requires explicit repoPath', async () => {
    const userHome = makeTemp('user-home-');
    mkdirSync(join(userHome, '.foundry'), { recursive: true });
    writeFileSync(join(userHome, '.foundry', 'acp-launch.json'), '{"port":4500}\n');

    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: makeTemp('kcp-home-'),
      cwd: userHome,
      userHome,
      daemonMode: true,
      exec: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false }),
      fetch: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });

    const inspect = await handlers['device.inspect']?.({
      ...baseFrame,
      operation: 'device.inspect',
      input: {},
    });
    expect(inspect?.ok).toBe(true);
    if (inspect?.ok) {
      expect(inspect.result.foundryConnected).toBe(true);
    }

    // In daemonMode, archive.setup and foundry.setup refuse missing repoPath instead of using $HOME.
    const archiveMissingRepo = await handlers['archive.setup']?.({
      ...baseFrame,
      operation: 'archive.setup',
      input: {
        organizationId: crypto.randomUUID(),
        projectId: crypto.randomUUID(),
      },
    });
    expect(archiveMissingRepo?.ok).toBe(false);
    if (archiveMissingRepo && !archiveMissingRepo.ok) {
      expect(archiveMissingRepo.refusal).toBe('invalid_request');
    }

    const foundryMissingRepo = await handlers['foundry.setup']?.({
      ...baseFrame,
      operation: 'foundry.setup',
      input: {
        chorusResourceId: crypto.randomUUID(),
        ownerRef: 'OrganizationUser:org',
      },
    });
    expect(foundryMissingRepo?.ok).toBe(false);
    if (foundryMissingRepo && !foundryMissingRepo.ok) {
      expect(foundryMissingRepo.refusal).toBe('invalid_request');
    }
  });
});
