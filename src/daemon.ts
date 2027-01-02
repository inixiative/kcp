import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createNpmReleaseSource,
  type DaemonOptions,
  daemonHome,
  effectiveServiceSettings,
  enableService,
  ensureBlessedBun,
  fetchDaemonConfig,
  isSemver,
  registerService,
  type ServiceStatus,
  TERMINAL_HOLD_EXIT_CODE,
  unregisterService,
} from '@inixiative/daemon';
import type { KcpDaemonServiceStatus } from '@inixiative/integrations/contracts';

export const KCP_DAEMON_LABEL = 'com.inixiative.kcp';
export const KCP_DAEMON_UNIT_ID = 'tunnel';
const KCP_DAEMON_ENTRY = 'dist/daemonWorker.js';
const KCP_PACKAGE_NAME = '@inixiative/kcp';

/** Finds the installed `@inixiative/kcp` package directory and semver version on disk. */
export const kcpPackageInfo = (
  baseDir = dirname(fileURLToPath(import.meta.url)),
): { version: string; dir: string } | null => {
  let cursor = resolve(baseDir);
  for (let i = 0; i < 4; i++) {
    const pkgPath = join(cursor, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (parsed.name === KCP_PACKAGE_NAME && parsed.version && isSemver(parsed.version)) {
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
  return null;
};

const isTransientPackageDir = (dir: string): boolean => {
  const normalized = resolve(dir);
  const tmp = resolve(tmpdir());
  return (
    normalized.includes('/_npx/') ||
    normalized.includes('/bunx-') ||
    normalized.startsWith(`${tmp}/`)
  );
};

const resolveInstalledFallback = (
  daemonOptions?: DaemonOptions,
): { id: string; dir: string } | undefined => {
  const pkg = kcpPackageInfo();
  if (!pkg || !existsSync(join(pkg.dir, KCP_DAEMON_ENTRY))) return undefined;
  if (!isTransientPackageDir(pkg.dir) || daemonOptions?.skipOsUnits) {
    return { id: pkg.version, dir: pkg.dir };
  }
  // Copy transient npx/bunx cache packages into a durable directory under daemonHome so the
  // launcher stays runnable after npm/bun prunes its temp cache.
  const durableDir = join(daemonHome(daemonOptions), 'installed', 'kcp', pkg.version);
  if (!existsSync(join(durableDir, KCP_DAEMON_ENTRY))) {
    mkdirSync(dirname(durableDir), { recursive: true, mode: 0o700 });
    cpSync(pkg.dir, durableDir, { recursive: true, force: true });
  }
  return { id: pkg.version, dir: durableDir };
};

export const createKcpReleaseSource = (daemonOptions?: DaemonOptions) => {
  const installedFallback = resolveInstalledFallback(daemonOptions);
  return createNpmReleaseSource({
    packageName: KCP_PACKAGE_NAME,
    versionFeed: 'config',
    ...(installedFallback ? { installedFallback } : {}),
  });
};

const inheritedExtraPathEntries = (): string[] => {
  const raw = process.env.PATH ?? '';
  const tmp = resolve(tmpdir());
  return [
    ...new Set(
      raw
        .split(':')
        .map((entry) => entry.trim())
        .filter(
          (entry) =>
            entry.length > 0 &&
            !entry.includes('/_npx/') &&
            !entry.includes('/bunx-') &&
            !entry.startsWith(`${tmp}/`) &&
            existsSync(entry),
        ),
    ),
  ];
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
  readonly daemonOptions?: DaemonOptions;
}

/**
 * Installs KCP as a persistent per-user Bun daemon via `@inixiative/daemon` with default-on
 * blessed-config auto-updates and rolling restarts. Always clears any prior stopped/terminal hold
 * and enables the service so re-running `kcp setup` brings it online.
 */
export const installKcpDaemon = async (input: InstallKcpDaemonInput) => {
  let runtimePath = input.daemonOptions?.runtimePath;
  let runtimeVersion: string | null = null;
  if (!runtimePath) {
    const bun = await ensureBlessedBun({ installIfMissing: true });
    runtimePath = bun.path;
    runtimeVersion = bun.version;
  }
  const resolvedDaemonOptions: DaemonOptions = {
    ...input.daemonOptions,
    ...(runtimePath ? { runtimePath } : {}),
  };
  const installedFallback = resolveInstalledFallback(resolvedDaemonOptions);
  const registration = await registerService(
    {
      id: 'kcp',
      workingDirectory: homedir(),
      source: { kind: 'npm', packageName: KCP_PACKAGE_NAME, versionFeed: 'config' },
      ...(installedFallback ? { installedFallback } : {}),
      env: {
        KCP_HOME: input.home,
        KINGDOM_URL: input.url,
      },
      extraPathEntries: inheritedExtraPathEntries(),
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
    resolvedDaemonOptions,
  );
  // Clear any prior stopped/terminal hold and ensure the unit is enabled and loaded.
  await enableService('kcp', resolvedDaemonOptions);
  const config = await fetchDaemonConfig(resolvedDaemonOptions);
  const settings = effectiveServiceSettings(config, 'kcp');
  return {
    ...registration,
    enabled: settings.enabled,
    autoUpdate: settings.autoUpdate,
    runtimeVersion: runtimeVersion ?? registration.manifest.runtimeVersion,
  };
};

/** Disables and removes the persistent KCP daemon unit (called on `kcp logout`). */
export const uninstallKcpDaemon = async (daemonOptions?: DaemonOptions): Promise<void> => {
  try {
    await unregisterService('kcp', daemonOptions);
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
    if (code === 'ENOENT') return;
    throw error;
  }
};
