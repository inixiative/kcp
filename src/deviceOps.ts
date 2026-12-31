import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  kcpCommandTimeoutLimitMs,
  kcpInputSchemas,
  kcpOutputLimit,
  type kcpRelayedOperations,
} from '@inixiative/integrations/contracts';
import {
  type RelayedOperationHandlers,
  relayedOperationRefusal,
  relayedOperationResult,
} from '@inixiative/signet';

const execFileAsync = promisify(nodeExecFile);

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

const truncate = (text: string, limit = kcpOutputLimit) =>
  text.length <= limit ? text : text.slice(0, limit);

export const defaultCommandRunner: CommandRunner = async (command, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: kcpOutputLimit * 2,
      env: options.env ?? process.env,
      encoding: 'utf8',
    });
    return {
      exitCode: 0,
      stdout: truncate(stdout),
      stderr: truncate(stderr),
      timedOut: false,
    };
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: string | number;
      killed?: boolean;
      signal?: string | null;
    };
    const stdout = truncate(typeof err.stdout === 'string' ? err.stdout : String(err.stdout ?? ''));
    const stderr = truncate(typeof err.stderr === 'string' ? err.stderr : String(err.stderr ?? ''));
    if (typeof err.code === 'string') {
      return {
        exitCode: null,
        stdout,
        stderr,
        timedOut: Boolean(err.killed && err.signal),
        errorCode: err.code,
      };
    }
    return {
      exitCode: typeof err.code === 'number' ? err.code : null,
      stdout,
      stderr,
      timedOut: Boolean(err.killed && err.signal),
    };
  }
};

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

const readJsonObject = async (file: string): Promise<Record<string, unknown>> => {
  try {
    const raw = await readFile(file, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
};

const checkArchiveRunning = async (fetchImpl: typeof fetch): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetchImpl('http://127.0.0.1:4700/health', { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

const hasClaudeKcpWiring = async (userHome: string, cwd: string): Promise<boolean> => {
  const candidates = [
    join(cwd, '.claude', 'settings.local.json'),
    join(userHome, '.claude', 'settings.json'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const data = await readJsonObject(file);
    const env = data.env;
    if (env && typeof env === 'object' && 'KINGDOM_URL' in (env as Record<string, unknown>)) {
      return true;
    }
  }
  return false;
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
      const [
        bunInstalled,
        dockerAvailable,
        claudeCliAvailable,
        gitRemote,
        archiveRunning,
        claudeWired,
      ] = await Promise.all([
        checkBinary(exec, 'bun', ['--version']),
        checkBinary(exec, 'docker', ['info']),
        checkBinary(exec, 'claude', ['--version']),
        exec('git', ['-C', deps.cwd, 'remote', 'get-url', 'origin'], { timeoutMs: 3_000 }),
        checkArchiveRunning(fetchImpl),
        hasClaudeKcpWiring(userHome, deps.cwd),
      ]);
      const repoSlug = gitRemote.exitCode === 0 ? parseGitRepoSlug(gitRemote.stdout) : null;
      const expectedSlug = frame.input.repoSlug?.trim().toLowerCase();
      const repoMatched = Boolean(
        expectedSlug && repoSlug && repoSlug.toLowerCase() === expectedSlug,
      );
      const foundryConnected =
        existsSync(join(userHome, '.foundry', 'daemon.json')) ||
        existsSync(join(userHome, '.foundry', 'config.json'));

      return relayedOperationResult({
        platform,
        hostname: deviceHostname,
        cwd: deps.cwd,
        nodeVersion,
        bunInstalled,
        dockerAvailable,
        claudeCliAvailable,
        repoSlug,
        repoMatched,
        archiveRunning,
        claudeWired,
        foundryConnected,
      });
    },

    'archive.setup': async (frame) => {
      if (frame.input.confirmCapture === false) {
        return relayedOperationRefusal('capture_declined', 'Local session capture was declined.');
      }
      const cwd = frame.input.repoPath ?? deps.cwd;
      const archiveArgs = [
        'setup',
        '--kingdom',
        deps.url,
        '--organization',
        frame.input.organizationId,
        '--project',
        frame.input.projectId,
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
      const sourceMatch = /source(?:\s+id)?[:=\s]+([0-9a-f-]{36})/i.exec(output);
      return relayedOperationResult({
        configured: true,
        sourceId: sourceMatch?.[1] ?? null,
        archiveUrl: 'http://127.0.0.1:4700',
        publishedProject: frame.input.projectId,
        collectorsInstalled: true,
        message: (output || 'Local Archive connected to Hosted Archive.').slice(0, 1_000),
      });
    },

    'foundry.setup': async (frame) => {
      const foundryArgs = [
        'setup',
        '--yes',
        '--chorus',
        frame.input.chorusResourceId,
        '--owner',
        frame.input.ownerRef,
        ...(frame.input.repository ? ['--repository', frame.input.repository] : []),
        '--kingdom',
        deps.url,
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
      const run = await exec(command, args, { cwd: deps.cwd, timeoutMs: 110_000 });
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
      const targetDir = frame.input.repoPath ?? deps.cwd;
      const configPath = frame.input.repoPath
        ? join(targetDir, '.claude', 'settings.local.json')
        : join(userHome, '.claude', 'settings.json');
      const existing = await readJsonObject(configPath);
      const existingEnv =
        existing.env && typeof existing.env === 'object' && !Array.isArray(existing.env)
          ? (existing.env as Record<string, unknown>)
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
      const updated = { ...existing, env: nextEnv };
      await mkdir(dirname(configPath), { recursive: true });
      await writeFile(configPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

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
      const parsed = kcpInputSchemas['command.run'].safeParse(frame.input);
      if (!parsed.success) {
        return relayedOperationRefusal('invalid_request', 'Invalid command input.');
      }
      const { command, args, cwd, timeoutMs } = parsed.data;
      const run = await exec(command, args, {
        cwd: cwd ?? deps.cwd,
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
        stdout: truncate(run.stdout),
        stderr: truncate(run.stderr),
        timedOut: run.timedOut,
      });
    },
  };
}
