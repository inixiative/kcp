import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  disableService,
  fetchHold,
  managedAppServiceIds,
  type OsServiceManager,
  type OsUnitSpec,
  registerService,
  writeHold,
} from '@inixiative/daemon';
import { main } from '../src/cli';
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
  test('installKcpDaemon registers com.inixiative.kcp, clears prior holds/disabled state, and daemon.* manage services safely', async () => {
    const daemonHomeDir = makeTemp('daemon-home-');
    const kcpHomeDir = makeTemp('kcp-home-');
    const userHome = makeTemp('user-home-');
    const osManager = makeMemoryManager();
    const daemonOptions = { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' };

    const reg = await installKcpDaemon({
      home: kcpHomeDir,
      url: 'https://api.kingdom.inixiative.com',
      daemonOptions,
    });
    expect(reg.enabled).toBe(true);
    expect(reg.autoUpdate).toBe('apply');
    expect(reg.manifest.staging).toBe('coordinator');
    expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(true);

    // Register a sibling service (foundry) to test remote enable/disable.
    await registerService(
      {
        id: 'foundry',
        workingDirectory: userHome,
        source: { kind: 'npm', packageName: '@inixiative/foundry-acp', versionFeed: 'config' },
        units: [
          {
            id: 'main',
            label: 'com.inixiative.foundry',
            entry: 'dist/cli.js',
            args: [],
            priority: 'interactive',
            throttleSeconds: 10,
            env: {},
          },
        ],
      },
      daemonOptions,
    );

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

    // Unfiltered daemon.status returns ONLY the 3 managed app services (never the coordinator 'daemon')
    const allStatusRes = await handlers['daemon.status']?.({
      ...baseFrame,
      operation: 'daemon.status',
      input: {},
    });
    expect(allStatusRes?.ok).toBe(true);
    if (allStatusRes?.ok) {
      expect(allStatusRes.result.services.map((s) => s.id)).toEqual([...managedAppServiceIds]);
    }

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

    // In daemonMode, disabling kcp over its own tunnel is refused with invalid_request
    const selfDisable = await handlers['daemon.configure']?.({
      ...baseFrame,
      operation: 'daemon.configure',
      input: { service: 'kcp', enabled: false },
    });
    expect(selfDisable?.ok).toBe(false);
    if (selfDisable && !selfDisable.ok) {
      expect(selfDisable.refusal).toBe('invalid_request');
    }
    expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(true);

    // Configuring another service (foundry) works cleanly
    const foundryCfg = await handlers['daemon.configure']?.({
      ...baseFrame,
      operation: 'daemon.configure',
      input: { service: 'foundry', autoUpdate: 'check', enabled: false },
    });
    expect(foundryCfg?.ok).toBe(true);
    if (foundryCfg?.ok) {
      expect(foundryCfg.result.service.autoUpdate).toBe('check');
      expect(foundryCfg.result.service.enabled).toBe(false);
    }
    expect(osManager.loaded.has('com.inixiative.foundry')).toBe(false);

    // Re-running installKcpDaemon clears both a disabled state and a terminal hold
    await disableService('kcp', daemonOptions);
    await writeHold(
      'kcp',
      { reason: 'terminal', since: Date.now(), detail: 'revoked' },
      daemonOptions,
    );
    expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(false);

    const reinstalled = await installKcpDaemon({
      home: kcpHomeDir,
      url: 'https://api.kingdom.inixiative.com',
      daemonOptions,
    });
    expect(reinstalled.enabled).toBe(true);
    expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(true);
    expect(await fetchHold('kcp', daemonOptions)).toBeNull();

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

  test('kcp daemon subcommand delegates to runServiceDaemonCli and kcp status includes daemon summary', async () => {
    const daemonHomeDir = makeTemp('daemon-cli-home-');
    const kcpHomeDir = makeTemp('kcp-cli-home-');
    const osManager = makeMemoryManager();
    const daemonOptions = { daemonHomeDir, osManager, runtimePath: '/usr/local/bin/bun' };

    await installKcpDaemon({
      home: kcpHomeDir,
      url: 'https://api.kingdom.inixiative.com',
      daemonOptions,
    });

    const stdout: string[] = [];
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    const logSpy = spyOn(console, 'log').mockImplementation((line) => {
      stdout.push(`${String(line)}\n`);
    });
    try {
      expect(
        await main(
          ['daemon', 'auto-update', 'off'],
          { KCP_HOME: kcpHomeDir },
          undefined,
          daemonOptions,
        ),
      ).toBe(0);
      stdout.length = 0;

      expect(
        await main(
          ['daemon', 'status', '--json'],
          { KCP_HOME: kcpHomeDir },
          undefined,
          daemonOptions,
        ),
      ).toBe(0);
      const parsedDaemon = JSON.parse(stdout.join('')) as Array<{ id: string; autoUpdate: string }>;
      expect(parsedDaemon).toHaveLength(1);
      expect(parsedDaemon[0]?.id).toBe('kcp');
      expect(parsedDaemon[0]?.autoUpdate).toBe('off');
      stdout.length = 0;

      expect(
        await main(['daemon', 'pause'], { KCP_HOME: kcpHomeDir }, undefined, daemonOptions),
      ).toBe(0);
      expect(osManager.loaded.has(KCP_DAEMON_LABEL)).toBe(false);
      stdout.length = 0;

      expect(
        await main(
          ['status', '--url', 'https://api.kingdom.inixiative.com'],
          { KCP_HOME: kcpHomeDir },
          undefined,
          daemonOptions,
        ),
      ).toBe(1);
      const parsedStatus = JSON.parse(stdout.join('')) as {
        loggedIn: boolean;
        daemon: { id: string; enabled: boolean; holdReason: string | null } | null;
      };
      expect(parsedStatus.loggedIn).toBe(false);
      expect(parsedStatus.daemon?.id).toBe('kcp');
      expect(parsedStatus.daemon?.enabled).toBe(false);
      expect(parsedStatus.daemon?.holdReason).toBe('stopped');
    } finally {
      writeSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
