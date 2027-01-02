import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  applyServiceSettings,
  type DaemonOptions,
  fetchDaemonStatus,
  type ManagedAppServiceId,
  managedAppServiceIds,
  type ServiceStatus,
  triggerServiceUpdate,
} from '@inixiative/daemon';
import {
  kcpCommandTimeoutLimitMs,
  kcpOutputLimit,
  type kcpRelayedOperations,
} from '@inixiative/integrations/contracts';
import {
  type RelayedOperationHandlers,
  relayedOperationRefusal,
  relayedOperationResult,
} from '@inixiative/signet';
import { mergeClaudeCodeHooks } from './claudeHook';
import { toKcpDaemonServiceStatus } from './daemon';

export type ExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorCode?: string;
};

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

export type DeviceOpsDeps = {
  url: string;
  home: string;
  cwd: string;
  userHome?: string;
  exec?: CommandRunner;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  hostname?: string;
  nodeVersion?: string;
  /** When true (running inside background launchd/systemd unit), setup ops require explicit `repoPath`. */
  daemonMode?: boolean;
  /** Optional `@inixiative/daemon` options (used in tests for isolated daemon home / mock OS manager). */
  daemonOptions?: DaemonOptions;
};

const SIGKILL_GRACE_MS = 1_500;
const ARCHIVE_HEALTH_URL = 'http://127.0.0.1:4700/health';
const REPO_SCAN_MAX_DEPTH = 4;
const REPO_SCAN_MAX_DIRS = 600;
const REPO_SCAN_MAX_MATCHES = 8;
const REPO_SCAN_BUDGET_MS = 1_500;
const REPO_SCAN_SKIP_DIRS = new Set([
  'node_modules',
  'Library',
  'Applications',
  'Pictures',
  'Movies',
  'Music',
  'Downloads',
  'Public',
  'dist',
  'build',
  'target',
  'vendor',
  'coverage',
  'tmp',
]);

/**
 * Streams stdout/stderr with a hard cap of `kcpOutputLimit` chars (never killing verbose commands
 * via `maxBuffer`) and enforces `timeoutMs` deterministically with `SIGTERM` → `SIGKILL` escalation.
 */
export const defaultCommandRunner: CommandRunner = (command, args, options) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }, SIGKILL_GRACE_MS);
    }, options.timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < kcpOutputLimit) {
        stdout += chunk.slice(0, kcpOutputLimit - stdout.length);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < kcpOutputLimit) {
        stderr += chunk.slice(0, kcpOutputLimit - stderr.length);
      }
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        ...(typeof err.code === 'string' ? { errorCode: err.code } : {}),
      });
    });
    child.on('close', (code) => {
      finish({
        exitCode: timedOut ? null : code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });

export const parseGitRepoSlug = (remoteUrl: string): string | null => {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, '');
  const sshMatch = /^[^@]+@[^:]+:([^/]+\/[^/]+)$/.exec(trimmed);
  if (sshMatch?.[1]) return sshMatch[1];
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segments.length >= 2) return `${segments[0]}/${segments[1]}`;
  } catch {
    return null;
  }
  return null;
};

const checkBinary = async (exec: CommandRunner, bin: string, args: readonly string[]) => {
  const result = await exec(bin, args, { timeoutMs: 3_000 });
  return result.exitCode === 0;
};

const readExistingJsonObjectStrict = async (
  file: string,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; message: string }> => {
  try {
    const raw = await readFile(file, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        message: `${file} does not contain a JSON object; refusing to overwrite.`,
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return { ok: true, data: {} };
    return {
      ok: false,
      message: `Could not parse ${file}: ${err.message}; refusing to overwrite.`,
    };
  }
};

const checkArchiveRunning = async (fetchImpl: typeof fetch): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetchImpl(ARCHIVE_HEALTH_URL, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

const hasClaudeKcpWiring = async (
  userHome: string,
  candidateDirs: readonly string[],
  projectId?: string,
): Promise<boolean> => {
  const candidates = [
    ...new Set(candidateDirs.map((dir) => join(dir, '.claude', 'settings.local.json'))),
    join(userHome, '.claude', 'settings.json'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const read = await readExistingJsonObjectStrict(file);
    if (!read.ok) continue;
    const env = read.data.env;
    if (!env || typeof env !== 'object' || Array.isArray(env)) continue;
    const record = env as Record<string, unknown>;
    if (typeof record.KINGDOM_URL !== 'string' || !record.KINGDOM_URL.trim()) continue;
    if (projectId) {
      if (record.KINGDOM_PROJECT_ID === projectId) return true;
      if (typeof record.KINGDOM_PROJECT_ID === 'string' && file.endsWith('settings.local.json'))
        return false;
      continue;
    }
    return true;
  }
  return false;
};

const findMatchingRepoPaths = async (
  exec: CommandRunner,
  userHome: string,
  canonicalCwd: string,
  expectedSlug: string,
): Promise<string[]> => {
  const deadline = Date.now() + REPO_SCAN_BUDGET_MS;
  const visited = new Set<string>();
  const matches: string[] = [];
  let scannedDirs = 0;

  const realHome = await realpath(userHome).catch(() => null);
  const realParent = await realpath(dirname(canonicalCwd)).catch(() => null);
  const scopedParent = realHome && realParent?.startsWith(`${realHome}/`) ? [realParent] : [];

  const preferredRoots = [
    ...scopedParent,
    join(userHome, 'code'),
    join(userHome, 'Code'),
    join(userHome, 'projects'),
    join(userHome, 'Projects'),
    join(userHome, 'dev'),
    join(userHome, 'src'),
    join(userHome, 'repos'),
    userHome,
  ];

  const queue: Array<{ dir: string; depth: number }> = [];
  for (const root of preferredRoots) {
    const real = await realpath(root).catch(() => null);
    if (!real || visited.has(real)) continue;
    visited.add(real);
    queue.push({ dir: real, depth: 0 });
  }

  while (
    queue.length > 0 &&
    matches.length < REPO_SCAN_MAX_MATCHES &&
    scannedDirs < REPO_SCAN_MAX_DIRS &&
    Date.now() < deadline
  ) {
    const current = queue.shift();
    if (!current) break;
    scannedDirs += 1;

    const entries = await readdir(current.dir, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;

    if (entries.some((entry) => entry.name === '.git')) {
      if (current.dir.length <= 1024) {
        const remote = await exec('git', ['-C', current.dir, 'remote', 'get-url', 'origin'], {
          timeoutMs: 1_000,
        });
        const slug = remote.exitCode === 0 ? parseGitRepoSlug(remote.stdout) : null;
        if (slug && slug.toLowerCase() === expectedSlug) matches.push(current.dir);
      }
      continue;
    }

    if (current.depth >= REPO_SCAN_MAX_DEPTH) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.') || REPO_SCAN_SKIP_DIRS.has(entry.name)) continue;
      const nextDir = join(current.dir, entry.name);
      if (visited.has(nextDir)) continue;
      visited.add(nextDir);
      queue.push({ dir: nextDir, depth: current.depth + 1 });
    }
  }

  return matches;
};

const resolveWorkingDirectory = async (
  requested: string | undefined,
  fallbackCwd: string,
  fieldLabel: string,
  verifyFallback = false,
): Promise<
  | { ok: true; dir: string }
  | { ok: false; refusal: 'invalid_request' | 'permission_denied'; message: string }
> => {
  if (!requested) {
    if (!verifyFallback) return { ok: true, dir: fallbackCwd };
    const info = await stat(fallbackCwd).catch(() => null);
    if (!info?.isDirectory()) {
      return {
        ok: false,
        refusal: 'invalid_request',
        message: `${fieldLabel} not found: ${fallbackCwd}`,
      };
    }
    return { ok: true, dir: fallbackCwd };
  }
  const linkInfo = await lstat(requested).catch(() => null);
  if (!linkInfo) {
    return {
      ok: false,
      refusal: 'invalid_request',
      message: `${fieldLabel} not found: ${requested}`,
    };
  }
  const realTarget = await realpath(requested).catch(() => null);
  if (!realTarget || realTarget !== requested) {
    return {
      ok: false,
      refusal: 'permission_denied',
      message: `${fieldLabel} must be an existing non-symlink directory.`,
    };
  }
  const dirInfo = await stat(realTarget).catch(() => null);
  if (!dirInfo?.isDirectory()) {
    return { ok: false, refusal: 'invalid_request', message: `${fieldLabel} must be a directory.` };
  }
  return { ok: true, dir: realTarget };
};

const assertNotSymlink = async (target: string): Promise<boolean> => {
  try {
    const info = await lstat(target);
    return !info.isSymbolicLink();
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
};

const parseArchiveSetupJson = (
  stdout: string,
): { sourceId: string | null; published: boolean | null; agentsInstalled: boolean | null } => {
  try {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        sourceId: typeof parsed.sourceId === 'string' ? parsed.sourceId : null,
        published: typeof parsed.published === 'boolean' ? parsed.published : null,
        agentsInstalled:
          typeof parsed.agentsInstalled === 'boolean' ? parsed.agentsInstalled : null,
      };
    }
  } catch {
    // Fall through to non-JSON output handling.
  }
  const sourceMatch = /source(?:\s+id)?[:=\s]+([0-9a-f-]{36})/i.exec(stdout);
  return { sourceId: sourceMatch?.[1] ?? null, published: null, agentsInstalled: null };
};

const CLAUDE_LOCAL_SETTINGS_REL = '.claude/settings.local.json';

async function ensureLocalSettingsExcluded(exec: CommandRunner, repoDir: string): Promise<void> {
  const ignored = await exec('git', ['check-ignore', '-q', CLAUDE_LOCAL_SETTINGS_REL], {
    cwd: repoDir,
    timeoutMs: 3_000,
  });
  if (ignored.exitCode === 0) return;
  const excludeRes = await exec('git', ['rev-parse', '--git-path', 'info/exclude'], {
    cwd: repoDir,
    timeoutMs: 3_000,
  });
  if (excludeRes.exitCode !== 0) return;
  const rawPath = excludeRes.stdout.trim();
  if (!rawPath) return;
  const excludePath = isAbsolute(rawPath) ? rawPath : resolve(repoDir, rawPath);
  if (!(await assertNotSymlink(excludePath))) return;
  const current = await readFile(excludePath, 'utf8').catch(() => '');
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(CLAUDE_LOCAL_SETTINGS_REL) || lines.includes(`/${CLAUDE_LOCAL_SETTINGS_REL}`))
    return;
  await mkdir(dirname(excludePath), { recursive: true });
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
  await writeFile(excludePath, `${current}${prefix}${CLAUDE_LOCAL_SETTINGS_REL}\n`, 'utf8');
}

export function makeKcpDeviceHandlers(
  deps: DeviceOpsDeps,
): RelayedOperationHandlers<typeof kcpRelayedOperations> {
  const exec = deps.exec ?? defaultCommandRunner;
  const fetchImpl = deps.fetch ?? fetch;
  const userHome = deps.userHome ?? homedir();
  const platform = deps.platform ?? process.platform;
  const deviceHostname = deps.hostname ?? hostname();
  const nodeVersion = deps.nodeVersion ?? process.version;

  return {
    'device.inspect': async (frame) => {
      const canonicalCwd = await realpath(deps.cwd).catch(() => deps.cwd);
      const [bunInstalled, dockerAvailable, claudeCliAvailable, gitRemote, archiveRunning] =
        await Promise.all([
          checkBinary(exec, 'bun', ['--version']),
          checkBinary(exec, 'docker', ['info']),
          checkBinary(exec, 'claude', ['--version']),
          exec('git', ['-C', canonicalCwd, 'remote', 'get-url', 'origin'], { timeoutMs: 3_000 }),
          checkArchiveRunning(fetchImpl),
        ]);
      const repoSlug = gitRemote.exitCode === 0 ? parseGitRepoSlug(gitRemote.stdout) : null;
      const expectedSlug = frame.input.repoSlug?.trim().toLowerCase();
      const repoMatched = Boolean(
        expectedSlug && repoSlug && repoSlug.toLowerCase() === expectedSlug,
      );
      let matchedRepoPaths: string[] | undefined;
      if (expectedSlug) {
        matchedRepoPaths = repoMatched
          ? [canonicalCwd]
          : await findMatchingRepoPaths(exec, userHome, canonicalCwd, expectedSlug);
      }
      const claudeCandidateDirs = expectedSlug ? (matchedRepoPaths ?? []) : [canonicalCwd];
      const claudeWired = await hasClaudeKcpWiring(
        userHome,
        claudeCandidateDirs,
        frame.input.projectId,
      );
      const foundryConnected =
        existsSync(join(userHome, '.foundry', 'acp-launch.json')) ||
        existsSync(join(userHome, '.foundry', 'home', '.foundry', 'settings.json'));

      return relayedOperationResult({
        platform,
        hostname: deviceHostname,
        cwd: canonicalCwd,
        nodeVersion,
        bunInstalled,
        dockerAvailable,
        claudeCliAvailable,
        repoSlug,
        repoMatched,
        ...(matchedRepoPaths ? { matchedRepoPaths } : {}),
        archiveRunning,
        claudeWired,
        foundryConnected,
      });
    },

    'archive.setup': async (frame) => {
      if (frame.input.confirmCapture === false) {
        return relayedOperationRefusal('capture_declined', 'Local session capture was declined.');
      }
      if (frame.input.setupCode?.startsWith('-')) {
        return relayedOperationRefusal('invalid_request', 'setupCode must not start with `-`.');
      }
      if (deps.daemonMode && !frame.input.repoPath) {
        return relayedOperationRefusal(
          'invalid_request',
          'archive.setup requires an explicit repoPath when KCP runs as a background daemon.',
        );
      }
      const resolvedCwd = await resolveWorkingDirectory(frame.input.repoPath, deps.cwd, 'repoPath');
      if (!resolvedCwd.ok) return relayedOperationRefusal(resolvedCwd.refusal, resolvedCwd.message);
      const cwd = resolvedCwd.dir;
      const archiveArgs = [
        'setup',
        '--kingdom',
        deps.url,
        '--organization',
        frame.input.organizationId,
        '--kingdom-project-id',
        frame.input.projectId,
        ...(frame.input.libraryResourceId ? ['--library', frame.input.libraryResourceId] : []),
        ...(frame.input.setupCode ? [`--setup-code=${frame.input.setupCode}`] : []),
        ...(frame.input.confirmCapture ? ['--yes'] : []),
      ];
      const hasBun = await checkBinary(exec, 'bun', ['--version']);
      let upgradeDetail: string | undefined;
      if (hasBun) {
        // why: upgrade the global install before running `archive setup` so launchd units stay pointed
        // at ~/.bun/install/global/node_modules/@inixiative/archive (required by `archive update`),
        // never at a transient bunx cache path
        const upgrade = await exec('bun', ['add', '-g', '@inixiative/archive@latest'], {
          cwd,
          timeoutMs: 60_000,
        });
        if (upgrade.timedOut) {
          upgradeDetail = 'bun add -g @inixiative/archive@latest timed out.';
        } else if (upgrade.exitCode !== 0) {
          upgradeDetail = (upgrade.stderr || upgrade.stdout || 'bun add -g failed').slice(0, 450);
        }
      }
      const bunGlobalArchive = join(homedir(), '.bun', 'bin', 'archive');
      let archiveCommand: string | undefined;
      if (await checkBinary(exec, 'archive', ['--help'])) {
        archiveCommand = 'archive';
      } else if (await checkBinary(exec, bunGlobalArchive, ['--help'])) {
        archiveCommand = bunGlobalArchive;
      }
      if (!archiveCommand) {
        if (upgradeDetail) return relayedOperationRefusal('failed', upgradeDetail);
        return relayedOperationRefusal(
          'prerequisite_missing',
          'Local Archive requires `bun` on PATH (install Bun so @inixiative/archive can be installed globally).',
        );
      }
      const run = await exec(archiveCommand, archiveArgs, { cwd, timeoutMs: 170_000 });
      if (run.timedOut) {
        return relayedOperationRefusal('timed_out', 'archive setup timed out.');
      }
      if (run.exitCode !== 0) {
        const detail = (run.stderr || run.stdout || 'archive setup exited with an error').slice(
          0,
          450,
        );
        return relayedOperationRefusal('failed', detail);
      }
      const output = run.stdout.trim();
      const parsed = parseArchiveSetupJson(output);
      if (parsed.published === false) {
        return relayedOperationRefusal(
          'capture_declined',
          'Archive paired, but publishing sessions was not confirmed.',
        );
      }
      return relayedOperationResult({
        configured: true,
        sourceId: parsed.sourceId,
        archiveUrl: 'http://127.0.0.1:4700',
        publishedProject: frame.input.projectId,
        collectorsInstalled: parsed.agentsInstalled ?? true,
        message: (output || 'Local Archive connected to Hosted Archive.').slice(0, 1_000),
      });
    },

    'foundry.setup': async (frame) => {
      if (frame.input.ownerRef.startsWith('-') || frame.input.repository?.startsWith('-')) {
        return relayedOperationRefusal(
          'invalid_request',
          'ownerRef and repository must not start with `-`.',
        );
      }
      if (deps.daemonMode && !frame.input.repoPath) {
        return relayedOperationRefusal(
          'invalid_request',
          'foundry.setup requires an explicit repoPath when KCP runs as a background daemon.',
        );
      }
      const resolvedCwd = await resolveWorkingDirectory(frame.input.repoPath, deps.cwd, 'repoPath');
      if (!resolvedCwd.ok) return relayedOperationRefusal(resolvedCwd.refusal, resolvedCwd.message);
      const cwd = resolvedCwd.dir;
      const foundryArgs = [
        'setup',
        '--yes',
        `--chorus=${frame.input.chorusResourceId}`,
        `--owner=${frame.input.ownerRef}`,
        ...(frame.input.repository ? [`--repository=${frame.input.repository}`] : []),
        `--kingdom=${deps.url}`,
      ];
      const hasBun = await checkBinary(exec, 'bun', ['--version']);
      const hasFoundry = hasBun ? false : await checkBinary(exec, 'foundry-acp', ['--help']);
      if (!hasBun && !hasFoundry) {
        return relayedOperationRefusal(
          'prerequisite_missing',
          'Foundry ACP requires `bun` or `foundry-acp` on PATH.',
        );
      }
      // why: prefer `bunx @inixiative/foundry-acp@latest` so re-running setup upgrades stale global installs
      const command = hasBun ? 'bunx' : 'foundry-acp';
      const args = hasBun ? ['@inixiative/foundry-acp@latest', ...foundryArgs] : foundryArgs;
      const run = await exec(command, args, { cwd, timeoutMs: 110_000 });
      if (run.timedOut) {
        return relayedOperationRefusal('timed_out', 'foundry-acp setup timed out.');
      }
      if (run.exitCode !== 0) {
        const detail = (run.stderr || run.stdout || 'foundry-acp setup failed').slice(0, 450);
        return relayedOperationRefusal('failed', detail);
      }
      return relayedOperationResult({
        connected: true,
        editorsConfigured: [],
        message: (run.stdout.trim() || 'Foundry ACP connected to Chorus.').slice(0, 1_000),
      });
    },

    'claudeCode.wire': async (frame) => {
      const resolvedDir = await resolveWorkingDirectory(frame.input.repoPath, deps.cwd, 'repoPath');
      if (!resolvedDir.ok) return relayedOperationRefusal(resolvedDir.refusal, resolvedDir.message);
      const targetDir = resolvedDir.dir;
      const claudeDir = frame.input.repoPath
        ? join(targetDir, '.claude')
        : join(userHome, '.claude');
      const configPath = frame.input.repoPath
        ? join(claudeDir, 'settings.local.json')
        : join(claudeDir, 'settings.json');

      if (!(await assertNotSymlink(claudeDir)) || !(await assertNotSymlink(configPath))) {
        return relayedOperationRefusal(
          'permission_denied',
          `Refusing to write through symlink at ${configPath}.`,
        );
      }

      const existing = await readExistingJsonObjectStrict(configPath);
      if (!existing.ok) {
        return relayedOperationRefusal('failed', existing.message);
      }
      const existingEnv =
        existing.data.env &&
        typeof existing.data.env === 'object' &&
        !Array.isArray(existing.data.env)
          ? (existing.data.env as Record<string, unknown>)
          : {};
      const nextEnv: Record<string, unknown> = {
        ...existingEnv,
        KINGDOM_URL: deps.url,
        KCP_HOME: deps.home,
        KINGDOM_PROJECT_ID: frame.input.projectId,
        ...(frame.input.chorusResourceId
          ? { KINGDOM_CHORUS_RESOURCE_ID: frame.input.chorusResourceId }
          : {}),
      };
      let hookNote: string;
      let nextHooks: Record<string, unknown> | undefined;
      if (frame.input.repoPath) {
        const hasKcp = await checkBinary(exec, 'kcp', ['--help']);
        if (hasKcp) {
          const merged = mergeClaudeCodeHooks(existing.data.hooks, frame.input.chorusResourceId);
          if (!merged.ok) {
            return relayedOperationRefusal('failed', merged.message);
          }
          nextHooks = merged.hooks;
          hookNote = 'and installed Chorus push hooks';
        } else {
          hookNote =
            'but skipped Chorus push hooks because `kcp` is not on PATH (install `@inixiative/kcp` globally to enable hooks)';
        }
      } else {
        hookNote = '(push hooks are only installed for project-scoped `repoPath` settings)';
      }

      const updated = {
        ...existing.data,
        env: nextEnv,
        ...(nextHooks ? { hooks: nextHooks } : {}),
      };
      try {
        await mkdir(dirname(configPath), { recursive: true });
        const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
        await rename(tmpPath, configPath);
        if (frame.input.repoPath) {
          await ensureLocalSettingsExcluded(exec, targetDir).catch(() => {});
        }
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') {
          return relayedOperationRefusal('permission_denied', `Cannot write ${configPath}.`);
        }
        return relayedOperationRefusal(
          'failed',
          error instanceof Error ? error.message : 'Failed to write Claude Code settings.',
        );
      }

      let verified = false;
      let details = `Wrote Kingdom environment to ${configPath} ${hookNote}.`;
      if (frame.input.verify !== false) {
        const claudeCheck = await exec('claude', ['--version'], {
          cwd: targetDir,
          timeoutMs: 5_000,
        });
        verified = claudeCheck.exitCode === 0;
        details = verified
          ? `Wired ${configPath} ${hookNote}, and verified Claude Code (${claudeCheck.stdout.trim()}).`
          : `Wired ${configPath} ${hookNote}, but could not verify the \`claude\` CLI on PATH.`;
      }
      return relayedOperationResult({
        wired: true,
        verified,
        configPath,
        details: details.slice(0, 2_000),
      });
    },

    'daemon.status': async (frame) => {
      try {
        const statuses = await fetchDaemonStatus(frame.input.service, deps.daemonOptions);
        const appStatuses = statuses.filter(
          (status): status is ServiceStatus & { id: ManagedAppServiceId } =>
            (managedAppServiceIds as readonly string[]).includes(status.id),
        );
        return relayedOperationResult({
          services: appStatuses.map(toKcpDaemonServiceStatus),
        });
      } catch (error) {
        return relayedOperationRefusal(
          'failed',
          error instanceof Error ? error.message : 'Failed to read daemon status.',
        );
      }
    },

    'daemon.configure': async (frame) => {
      if (deps.daemonMode && frame.input.service === 'kcp' && frame.input.enabled === false) {
        return relayedOperationRefusal(
          'invalid_request',
          'Cannot disable kcp over its own tunnel; run `kcp daemon disable` (or `daemon disable kcp`) locally.',
        );
      }
      try {
        const updated = await applyServiceSettings(
          frame.input.service,
          {
            ...(frame.input.enabled !== undefined ? { enabled: frame.input.enabled } : {}),
            ...(frame.input.autoUpdate !== undefined ? { autoUpdate: frame.input.autoUpdate } : {}),
            ...(frame.input.updateCheckSeconds !== undefined
              ? { updateCheckSeconds: frame.input.updateCheckSeconds }
              : {}),
          },
          deps.daemonOptions,
        );
        return relayedOperationResult({
          service: toKcpDaemonServiceStatus({ ...updated, id: frame.input.service }),
        });
      } catch (error) {
        return relayedOperationRefusal(
          'failed',
          error instanceof Error ? error.message : 'Failed to configure daemon service.',
        );
      }
    },

    'daemon.update': async (frame) => {
      try {
        const outcome = await triggerServiceUpdate(frame.input.service, deps.daemonOptions);
        return relayedOperationResult({
          service: frame.input.service,
          state: outcome.state,
          ...('target' in outcome && outcome.target ? { target: outcome.target } : {}),
          ...('detail' in outcome && outcome.detail ? { detail: outcome.detail } : {}),
        });
      } catch (error) {
        return relayedOperationRefusal(
          'failed',
          error instanceof Error ? error.message : 'Failed to trigger daemon update.',
        );
      }
    },

    'command.run': async (frame) => {
      const { command, args, cwd, timeoutMs } = frame.input;
      const resolvedCwd = await resolveWorkingDirectory(cwd, deps.cwd, 'Working directory', true);
      if (!resolvedCwd.ok) return relayedOperationRefusal(resolvedCwd.refusal, resolvedCwd.message);
      const effectiveCwd = resolvedCwd.dir;
      const run = await exec(command, args, {
        cwd: effectiveCwd,
        timeoutMs: Math.min(timeoutMs ?? 30_000, kcpCommandTimeoutLimitMs),
      });
      if (run.errorCode === 'ENOENT') {
        return relayedOperationRefusal('command_not_found', `Command not found: ${command}`);
      }
      if (run.errorCode === 'EACCES' || run.errorCode === 'EPERM') {
        return relayedOperationRefusal('permission_denied', `Permission denied running ${command}`);
      }
      return relayedOperationResult({
        exitCode: run.exitCode,
        stdout: run.stdout,
        stderr: run.stderr,
        timedOut: run.timedOut,
      });
    },
  };
}
