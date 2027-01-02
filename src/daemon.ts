import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DaemonOptions,
  ensureBlessedBun,
  isSemver,
  registerService,
  type ServiceStatus,
  TERMINAL_HOLD_EXIT_CODE,
  unregisterService,
} from '@inixiative/daemon';
import type { KcpDaemonServiceStatus } from '@inixiative/integrations/contracts';

export const KCP_DAEMON_LABEL = 'com.inixiative.kcp';
export const KCP_DAEMON_UNIT_ID = 'tunnel';
export const KCP_DAEMON_ENTRY = 'dist/daemonWorker.js';

/** Finds the installed `@inixiative/kcp` package directory and semver version on disk. */
export const kcpPackageInfo = (
  baseDir = dirname(fileURLToPath(import.meta.url)),
): { version: string; dir: string } => {
  let cursor = resolve(baseDir);
  for (let i = 0; i < 4; i++) {
    const pkgPath = join(cursor, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (parsed.name === '@inixiative/kcp' && parsed.version && isSemver(parsed.version)) {
          return { version: parsed.version, dir: cursor };
        }
      } catch {
        // Keep walking up.
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { version: '0.0.0', dir: resolve(baseDir, '..') };
};

export const toKcpDaemonServiceStatus = (status: ServiceStatus): KcpDaemonServiceStatus => ({
  id: status.id,
  registered: status.registered,
  enabled: status.enabled,
  autoUpdate: status.autoUpdate,
  updateCheckSeconds: status.updateCheckSeconds,
  runtime: status.runtime,
  runtimeVersion: status.runtimeVersion,
  stable: status.stable,
  previous: status.previous,
  candidate: status.candidate,
  holdReason: status.hold?.reason ?? null,
  runningUnits: status.units.filter((unit) => unit.loaded).length,
  totalUnits: status.units.length,
});

export interface InstallKcpDaemonInput {
  readonly home: string;
  readonly url: string;
  readonly cwd: string;
  readonly daemonOptions?: DaemonOptions;
  /** Skip checking/installing Bun (for isolated unit tests). */
  readonly skipEnsureBun?: boolean;
}

/**
 * Installs KCP as a persistent per-user Bun daemon via `@inixiative/daemon` with default-on
 * blessed-config auto-updates and rolling restarts.
 */
export const installKcpDaemon = async (input: InstallKcpDaemonInput) => {
  let runtimePath = input.daemonOptions?.runtimePath;
  if (!runtimePath && !input.skipEnsureBun) {
    const bun = await ensureBlessedBun({ installIfMissing: true });
    runtimePath = bun.path;
  }
  const pkg = kcpPackageInfo();
  const hasBuiltWorker = existsSync(join(pkg.dir, KCP_DAEMON_ENTRY));
  const registration = await registerService(
    {
      id: 'kcp',
      workingDirectory: input.cwd,
      source: { kind: 'npm', packageName: '@inixiative/kcp', versionFeed: 'config' },
      ...(hasBuiltWorker && pkg.version !== '0.0.0'
        ? { installedFallback: { id: pkg.version, dir: pkg.dir } }
        : {}),
      env: {
        KCP_HOME: input.home,
        KINGDOM_URL: input.url,
        KCP_DAEMON: '1',
      },
      stopOnExitCodes: [TERMINAL_HOLD_EXIT_CODE],
      drainTimeoutMs: 5 * 60_000,
      units: [
        {
          id: KCP_DAEMON_UNIT_ID,
          label: KCP_DAEMON_LABEL,
          entry: KCP_DAEMON_ENTRY,
          args: [],
          priority: 'background',
          throttleSeconds: 10,
          env: {},
        },
      ],
    },
    {
      ...input.daemonOptions,
      ...(runtimePath ? { runtimePath } : {}),
    },
  );
  return registration;
};

/** Disables and removes the persistent KCP daemon unit (called on `kcp logout`). */
export const uninstallKcpDaemon = async (daemonOptions?: DaemonOptions): Promise<void> => {
  await unregisterService('kcp', daemonOptions).catch(() => {});
};
