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
import { dirname, join } from 'node:path';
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
  'Desktop',
  'Documents',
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
    if (!('KINGDOM_URL' in record)) continue;
    if (projectId && record.KINGDOM_PROJECT_ID !== projectId) continue;
    return true;
  }
  return false;
};

const readGitConfigOriginSlug = async (repoDir: string): Promise<string | null> => {
  const configPath = join(repoDir, '.git', 'config');
  try {
    const raw = await readFile(configPath, 'utf8');
    let inOriginSection = false;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      if (line.startsWith('[')) {
        inOriginSection = /^\[remote\s+"origin"\]$/i.test(line);
        continue;
      }
      if (!inOriginSection) continue;
      const urlMatch = /^url\s*=\s*(.+)$/i.exec(line);
      if (urlMatch?.[1]) return parseGitRepoSlug(urlMatch[1]);
    }
  } catch {
    return null;
  }
  return null;
};

const findMatchingRepoPaths = async (
  userHome: string,
  canonicalCwd: string,
  expectedSlug: string,
): Promise<string[]> => {
  const deadline = Date.now() + REPO_SCAN_BUDGET_MS;
  const visited = new Set<string>();
  const matches: string[] = [];
  let scannedDirs = 0;

  const preferredRoots = [
    dirname(canonicalCwd),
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

    if (entries.some((entry) => entry.name === '.git' && entry.isDirectory())) {
      const slug = await readGitConfigOriginSlug(current.dir);
      if (slug && slug.toLowerCase() === expectedSlug) {
        matches.push(current.dir);
      }
      // Do not descend inside a matched git repository's source tree.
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

const validateNonSymlinkDirectory = async (
  target: string,
  fieldLabel: string,
): Promise<
  | { ok: true; dir: string }
  | { ok: false; refusal: 'invalid_request' | 'permission_denied'; message: string }
> => {
  const info = await lstat(target).catch(() => null);
  if (!info) {
    return { ok: false, refusal: 'invalid_request', message: `${fieldLabel} not found: ${target}` };
  }
  if (info.isSymbolicLink()) {
    return {
      ok: false,
      refusal: 'permission_denied',
      message: `${fieldLabel} must be an existing non-symlink directory.`,
    };
  }
  if (!info.isDirectory()) {
    return { ok: false, refusal: 'invalid_request', message: `${fieldLabel} must be a directory.` };
  }
  const realTarget = await realpath(target).catch(() => null);
  if (!realTarget || realTarget !== target) {
    return {
      ok: false,
      refusal: 'permission_denied',
      message: `${fieldLabel} must be an existing non-symlink directory.`,
    };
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
          : await findMatchingRepoPaths(userHome, canonicalCwd, expectedSlug);
      }
      const claudeWired = await hasClaudeKcpWiring(
        userHome,
        [canonicalCwd, ...(matchedRepoPaths ?? [])],
        frame.input.projectId,
      );
      const foundryConnected =
        existsSync(join(userHome, '.foundry', 'daemon.json')) ||
        existsSync(join(userHome, '.foundry', 'config.json'));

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
      let cwd = deps.cwd;
      if (frame.input.repoPath) {
        const checked = await validateNonSymlinkDirectory(frame.input.repoPath, 'repoPath');
        if (!checked.ok) return relayedOperationRefusal(checked.refusal, checked.message);
        cwd = checked.dir;
      }
      const archiveArgs = [
        'setup',
        '--kingdom',
        deps.url,
        '--organization',
        frame.input.organizationId,
        '--kingdom-project-id',
        frame.input.projectId,
        ...(frame.input.libraryResourceId ? ['--library', frame.input.libraryResourceId] : []),
        ...(frame.input.setupCode ? ['--setup-code', frame.input.setupCode] : []),
        ...(frame.input.confirmCapture ? ['--yes'] : []),
      ];
      const hasArchive = await checkBinary(exec, 'archive', ['--help']);
      const hasBun = hasArchive ? false : await checkBinary(exec, 'bun', ['--version']);
      if (!hasArchive && !hasBun) {
        return relayedOperationRefusal(
          'prerequisite_missing',
          'Local Archive requires `archive` or `bun` on PATH (install Bun or @inixiative/archive first).',
        );
      }
      const command = hasArchive ? 'archive' : 'bunx';
      const args = hasArchive ? archiveArgs : ['@inixiative/archive@latest', ...archiveArgs];
      const run = await exec(command, args, { cwd, timeoutMs: 170_000 });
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
      let cwd = deps.cwd;
      if (frame.input.repoPath) {
        const checked = await validateNonSymlinkDirectory(frame.input.repoPath, 'repoPath');
        if (!checked.ok) return relayedOperationRefusal(checked.refusal, checked.message);
        cwd = checked.dir;
      }
      const foundryArgs = [
        'setup',
        '--yes',
        `--chorus=${frame.input.chorusResourceId}`,
        `--owner=${frame.input.ownerRef}`,
        ...(frame.input.repository ? [`--repository=${frame.input.repository}`] : []),
        ...(frame.input.setupCode ? [`--setup-code=${frame.input.setupCode}`] : []),
        `--kingdom=${deps.url}`,
      ];
      const hasFoundry = await checkBinary(exec, 'foundry-acp', ['--help']);
      const hasBun = hasFoundry ? false : await checkBinary(exec, 'bun', ['--version']);
      if (!hasFoundry && !hasBun) {
        return relayedOperationRefusal(
          'prerequisite_missing',
          'Foundry ACP requires `foundry-acp` or `bun` on PATH.',
        );
      }
      const command = hasFoundry ? 'foundry-acp' : 'bunx';
      const args = hasFoundry ? foundryArgs : ['@inixiative/foundry-acp@latest', ...foundryArgs];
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
      let targetDir = deps.cwd;
      if (frame.input.repoPath) {
        const checked = await validateNonSymlinkDirectory(frame.input.repoPath, 'repoPath');
        if (!checked.ok) return relayedOperationRefusal(checked.refusal, checked.message);
        targetDir = checked.dir;
      }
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
      const updated = { ...existing.data, env: nextEnv };
      try {
        await mkdir(dirname(configPath), { recursive: true });
        const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
        await rename(tmpPath, configPath);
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
      let details = `Wrote Kingdom environment to ${configPath}.`;
      if (frame.input.verify !== false) {
        const claudeCheck = await exec('claude', ['--version'], {
          cwd: targetDir,
          timeoutMs: 5_000,
        });
        verified = claudeCheck.exitCode === 0;
        details = verified
          ? `Wired ${configPath} and verified Claude Code (${claudeCheck.stdout.trim()}).`
          : `Wired ${configPath}, but could not verify the \`claude\` CLI on PATH.`;
      }
      return relayedOperationResult({
        wired: true,
        verified,
        configPath,
        details: details.slice(0, 2_000),
      });
    },

    'command.run': async (frame) => {
      const { command, args, cwd, timeoutMs } = frame.input;
      let effectiveCwd = deps.cwd;
      if (cwd) {
        const checked = await validateNonSymlinkDirectory(cwd, 'Working directory');
        if (!checked.ok) return relayedOperationRefusal(checked.refusal, checked.message);
        effectiveCwd = checked.dir;
      } else {
        const cwdStat = await stat(effectiveCwd).catch(() => null);
        if (!cwdStat?.isDirectory()) {
          return relayedOperationRefusal(
            'invalid_request',
            `Working directory not found: ${effectiveCwd}`,
          );
        }
      }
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
