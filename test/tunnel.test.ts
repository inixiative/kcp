import { afterEach, describe, expect, test } from 'bun:test';
import { execFile as nodeExecFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { kcpOutputLimit, kcpRelayedOperations } from '@inixiative/integrations/contracts';
import { installationDirectory, makeRelayedOperations } from '@inixiative/signet';
import {
  type CommandRunner,
  defaultCommandRunner,
  makeKcpDeviceHandlers,
  parseGitRepoSlug,
} from '../src/deviceOps';
import { connectDeviceTunnel, type TunnelEvent } from '../src/tunnel';
import { id, token43 } from './fixtures';

const execFileAsync = promisify(nodeExecFile);
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const tempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return realpath(dir);
};

const baseFrame = {
  type: 'operation.request' as const,
  requestId: id(90),
  signetId: id(91),
  acceptedRevision: 1,
  deviceId: 'dev_test_01',
};

describe('parseGitRepoSlug', () => {
  test('parses SSH and HTTPS git remotes', () => {
    expect(parseGitRepoSlug('git@github.com:inixiative/kingdom.git\n')).toBe('inixiative/kingdom');
    expect(parseGitRepoSlug('https://github.com/flame-factory/erp.git')).toBe('flame-factory/erp');
    expect(parseGitRepoSlug('https://github.com/flame-factory/erp')).toBe('flame-factory/erp');
    expect(parseGitRepoSlug('not-a-url')).toBeNull();
  });
});

describe('defaultCommandRunner', () => {
  test('caps large output at kcpOutputLimit without killing the process', async () => {
    const result = await defaultCommandRunner(
      'node',
      ['-e', `process.stdout.write('x'.repeat(${kcpOutputLimit + 50_000}))`],
      { timeoutMs: 5_000 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout.length).toBe(kcpOutputLimit);
  });

  test('escalates SIGTERM to SIGKILL when a child ignores SIGTERM', async () => {
    const started = Date.now();
    const result = await defaultCommandRunner(
      'node',
      ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 10_000)'],
      { timeoutMs: 150 },
    );
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(4_000);
  });
});

describe('makeKcpDeviceHandlers', () => {
  test('device.inspect reports repo match, tools, canonical cwd, and archive health', async () => {
    const cwd = await tempDir('kcp-cwd-');
    const userHome = await tempDir('kcp-user-');
    const exec: CommandRunner = async (command) => {
      if (command === 'bun') return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      if (command === 'docker') return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      if (command === 'claude')
        return { exitCode: 0, stdout: '2.1.0', stderr: '', timedOut: false };
      if (command === 'git')
        return {
          exitCode: 0,
          stdout: 'git@github.com:flame-factory/erp.git\n',
          stderr: '',
          timedOut: false,
        };
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    };
    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd,
      userHome,
      exec,
      fetch: Object.assign(async () => new Response('ok', { status: 200 }), {
        preconnect: fetch.preconnect,
      }),
      platform: 'darwin',
      hostname: 'dev-mac',
      nodeVersion: 'v22.14.0',
    });

    const outcome = await handlers['device.inspect']?.({
      ...baseFrame,
      operation: 'device.inspect',
      input: { repoSlug: 'Flame-Factory/ERP' },
    });
    expect(outcome).toEqual({
      ok: true,
      result: {
        platform: 'darwin',
        hostname: 'dev-mac',
        cwd,
        nodeVersion: 'v22.14.0',
        bunInstalled: false,
        dockerAvailable: true,
        claudeCliAvailable: true,
        repoSlug: 'flame-factory/erp',
        repoMatched: true,
        matchedRepoPaths: [cwd],
        archiveRunning: true,
        claudeWired: false,
        foundryConnected: false,
      },
    });
  });

  test('device.inspect discovers matchedRepoPaths inside userHome without escaping and scopes claudeWired by projectId', async () => {
    const parentRoot = await tempDir('kcp-users-');
    const userHome = join(parentRoot, 'alice');
    const siblingUserRepo = join(parentRoot, 'bob', 'secret-repo');
    const matchedRepo = join(userHome, 'code', 'acme-web');
    await mkdir(join(siblingUserRepo, '.git'), { recursive: true });
    await mkdir(join(matchedRepo, '.git'), { recursive: true });
    await Bun.write(
      join(matchedRepo, '.claude', 'settings.local.json'),
      JSON.stringify({
        env: { KINGDOM_URL: 'https://api.kingdom.inixiative.com', KINGDOM_PROJECT_ID: id(40) },
      }),
    );

    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd: userHome,
      userHome,
      exec: async (command, args) => {
        if (
          command === 'git' &&
          args[0] === '-C' &&
          (args[1] === matchedRepo || args[1] === siblingUserRepo)
        ) {
          return {
            exitCode: 0,
            stdout: 'git@github.com:acme/web.git\n',
            stderr: '',
            timedOut: false,
          };
        }
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      },
      fetch: Object.assign(async () => new Response('down', { status: 503 }), {
        preconnect: fetch.preconnect,
      }),
    });

    const matchingProject = await handlers['device.inspect']?.({
      ...baseFrame,
      operation: 'device.inspect',
      input: { repoSlug: 'Acme/Web', projectId: id(40) },
    });
    expect(matchingProject).toMatchObject({
      ok: true,
      result: {
        repoMatched: false,
        matchedRepoPaths: [matchedRepo],
        claudeWired: true,
      },
    });

    const differentProject = await handlers['device.inspect']?.({
      ...baseFrame,
      operation: 'device.inspect',
      input: { repoSlug: 'Acme/Web', projectId: id(41) },
    });
    expect(differentProject).toMatchObject({
      ok: true,
      result: {
        repoMatched: false,
        matchedRepoPaths: [matchedRepo],
        claudeWired: false,
      },
    });
  });

  test('claudeCode.wire installs project-scoped push hooks only with repoPath + kcp on PATH, preserves JSON, and refuses malformed/symlinks', async () => {
    const cwd = await tempDir('kcp-repo-');
    const userHome = await tempDir('kcp-user-');
    const kcpHomeDir = await tempDir('kcp-home-');
    const globalSettings = join(userHome, '.claude', 'settings.json');
    const repoSettings = join(cwd, '.claude', 'settings.local.json');
    await Bun.write(
      globalSettings,
      JSON.stringify({
        model: 'claude-sonnet',
        env: { EXISTING: 'keep' },
      }),
    );
    await Bun.write(
      repoSettings,
      JSON.stringify({
        model: 'claude-sonnet',
        env: { EXISTING: 'keep' },
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo custom' }] }],
        },
      }),
    );

    let kcpAvailable = true;
    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: kcpHomeDir,
      cwd,
      userHome,
      exec: async (cmd) => {
        if (cmd === 'claude')
          return { exitCode: 0, stdout: '2.1.4 (Claude Code)\n', stderr: '', timedOut: false };
        if (cmd === 'kcp' && kcpAvailable)
          return { exitCode: 0, stdout: 'KCP usage', stderr: '', timedOut: false };
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      },
    });

    // Global (no repoPath): writes env ONLY — never installs machine-wide hooks.
    const globalOutcome = await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), verify: true },
    });
    expect(globalOutcome).toMatchObject({
      ok: true,
      result: { wired: true, verified: true, configPath: globalSettings },
    });
    expect(JSON.parse(await readFile(globalSettings, 'utf8'))).toEqual({
      model: 'claude-sonnet',
      env: {
        EXISTING: 'keep',
        KINGDOM_URL: 'https://api.kingdom.inixiative.com',
        KCP_HOME: kcpHomeDir,
        KINGDOM_PROJECT_ID: id(50),
        KINGDOM_CHORUS_RESOURCE_ID: id(51),
      },
    });

    // Project-scoped (repoPath + kcp on PATH): installs idempotent hooks with --on <resourceId>.
    const repoOutcome = await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), repoPath: cwd, verify: false },
    });
    expect(repoOutcome).toMatchObject({
      ok: true,
      result: { wired: true, verified: false, configPath: repoSettings },
    });
    await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), repoPath: cwd, verify: false },
    });
    expect(JSON.parse(await readFile(repoSettings, 'utf8'))).toEqual({
      model: 'claude-sonnet',
      env: {
        EXISTING: 'keep',
        KINGDOM_URL: 'https://api.kingdom.inixiative.com',
        KCP_HOME: kcpHomeDir,
        KINGDOM_PROJECT_ID: id(50),
        KINGDOM_CHORUS_RESOURCE_ID: id(51),
      },
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'echo custom' }] },
          {
            hooks: [
              {
                type: 'command',
                command: `kcp hook claude UserPromptSubmit --on ${id(51)}`,
                timeout: 15,
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash',
            hooks: [
              {
                type: 'command',
                command: `kcp hook claude PostToolUse --on ${id(51)}`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    });

    // Project-scoped when `kcp` is not on PATH: skips hooks cleanly and says why in details.
    kcpAvailable = false;
    const repoNoKcp = await tempDir('kcp-repo-nokcp-');
    const noKcpOutcome = await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), repoPath: repoNoKcp, verify: false },
    });
    expect(noKcpOutcome).toMatchObject({
      ok: true,
      result: { wired: true, details: expect.stringContaining('not on PATH') },
    });
    expect(
      JSON.parse(await readFile(join(repoNoKcp, '.claude', 'settings.local.json'), 'utf8')).hooks,
    ).toBeUndefined();

    // Malformed JSON must not be wiped.
    await Bun.write(globalSettings, '{ broken json');
    const badJson = await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), verify: false },
    });
    expect(badJson).toMatchObject({ ok: false, refusal: 'failed' });
    expect(await readFile(globalSettings, 'utf8')).toBe('{ broken json');

    // Symlinked .claude directory in repoPath must be refused.
    const symlinkRepo = await tempDir('kcp-repo-sym-');
    const outside = await tempDir('kcp-outside-');
    await symlink(outside, join(symlinkRepo, '.claude'));
    const symlinkAttempt = await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), repoPath: symlinkRepo, verify: false },
    });
    expect(symlinkAttempt).toMatchObject({ ok: false, refusal: 'permission_denied' });

    // Project-scoped wiring appends `.claude/settings.local.json` to `.git/info/exclude` when not already gitignored.
    const gitRepo = await tempDir('kcp-git-exclude-');
    const excludeFile = join(gitRepo, '.git', 'info', 'exclude');
    const excludeHandlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: kcpHomeDir,
      cwd: gitRepo,
      userHome,
      exec: async (cmd, args) => {
        if (cmd === 'kcp') return { exitCode: 0, stdout: 'usage', stderr: '', timedOut: false };
        if (cmd === 'git' && args[0] === 'check-ignore')
          return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
        if (cmd === 'git' && args[0] === 'rev-parse')
          return { exitCode: 0, stdout: '.git/info/exclude\n', stderr: '', timedOut: false };
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      },
    });
    await excludeHandlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), repoPath: gitRepo, verify: false },
    });
    await excludeHandlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), repoPath: gitRepo, verify: false },
    });
    expect(await readFile(excludeFile, 'utf8')).toBe('.claude/settings.local.json\n');
  });

  test('archive.setup uses --kingdom-project-id, parses JSON output, and catches declined publish', async () => {
    const cwd = await tempDir('kcp-repo-');
    const recorded: Array<{ command: string; args: readonly string[] }> = [];
    let archiveOutput = JSON.stringify({
      sourceId: id(77),
      published: true,
      agentsInstalled: true,
    });
    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd,
      exec: async (command, args) => {
        recorded.push({ command, args });
        if (command === 'bun' && args[0] === '--version')
          return { exitCode: 0, stdout: '1.4.4', stderr: '', timedOut: false };
        if (command === 'bun' && args[0] === 'add')
          return { exitCode: 0, stdout: 'installed', stderr: '', timedOut: false };
        if (command === 'archive' && args[0] === '--help')
          return { exitCode: 0, stdout: 'usage', stderr: '', timedOut: false };
        if (command === 'archive' && args[0] === 'setup')
          return { exitCode: 0, stdout: archiveOutput, stderr: '', timedOut: false };
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      },
    });

    expect(
      await handlers['archive.setup']?.({
        ...baseFrame,
        operation: 'archive.setup',
        input: { organizationId: id(1), projectId: id(2), confirmCapture: false },
      }),
    ).toEqual({
      ok: false,
      refusal: 'capture_declined',
      message: 'Local session capture was declined.',
    });

    const ok = await handlers['archive.setup']?.({
      ...baseFrame,
      operation: 'archive.setup',
      input: {
        organizationId: id(1),
        projectId: id(2),
        libraryResourceId: id(3),
        setupCode: 'WXYZ-9999',
        confirmCapture: true,
      },
    });
    expect(ok).toMatchObject({
      ok: true,
      result: {
        configured: true,
        sourceId: id(77),
        publishedProject: id(2),
        collectorsInstalled: true,
      },
    });
    expect(recorded[1]).toEqual({
      command: 'bun',
      args: ['add', '-g', '@inixiative/archive@latest'],
    });
    expect(recorded[3]).toEqual({
      command: 'archive',
      args: [
        'setup',
        '--kingdom',
        'https://api.kingdom.inixiative.com',
        '--organization',
        id(1),
        '--kingdom-project-id',
        id(2),
        '--library',
        id(3),
        '--setup-code=WXYZ-9999',
        '--yes',
      ],
    });

    archiveOutput = JSON.stringify({ sourceId: id(77), published: false, agentsInstalled: false });
    expect(
      await handlers['archive.setup']?.({
        ...baseFrame,
        operation: 'archive.setup',
        input: { organizationId: id(1), projectId: id(2) },
      }),
    ).toMatchObject({ ok: false, refusal: 'capture_declined' });
  });

  test('foundry.setup honors repoPath and rejects unsafe inputs', async () => {
    const cwd = await tempDir('kcp-repo-');
    const targetRepo = await tempDir('kcp-foundry-target-');
    const symlinkTarget = join(cwd, 'sym-repo');
    await symlink(targetRepo, symlinkTarget);
    const recorded: Array<{ command: string; args: readonly string[]; cwd?: string }> = [];
    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd,
      exec: async (command, args, options) => {
        recorded.push({ command, args, cwd: options.cwd });
        return { exitCode: 0, stdout: 'connected', stderr: '', timedOut: false };
      },
    });
    expect(
      await handlers['foundry.setup']?.({
        ...baseFrame,
        operation: 'foundry.setup',
        input: { chorusResourceId: id(5), ownerRef: '--reinstall' },
      }),
    ).toMatchObject({ ok: false, refusal: 'invalid_request' });

    expect(
      await handlers['foundry.setup']?.({
        ...baseFrame,
        operation: 'foundry.setup',
        input: { chorusResourceId: id(5), ownerRef: 'org-user', repoPath: symlinkTarget },
      }),
    ).toMatchObject({ ok: false, refusal: 'permission_denied' });

    const ok = await handlers['foundry.setup']?.({
      ...baseFrame,
      operation: 'foundry.setup',
      input: {
        chorusResourceId: id(5),
        ownerRef: 'org-user',
        repository: 'acme/web',
        repoPath: targetRepo,
      },
    });
    expect(ok).toMatchObject({ ok: true, result: { connected: true } });
    expect(recorded[1]).toEqual({
      command: 'bunx',
      args: [
        '@inixiative/foundry-acp@latest',
        'setup',
        '--yes',
        `--chorus=${id(5)}`,
        '--owner=org-user',
        '--repository=acme/web',
        '--kingdom=https://api.kingdom.inixiative.com',
      ],
      cwd: targetRepo,
    });

    // Falls back to local foundry-acp when bun is unavailable.
    const fallbackRecorded: Array<{ command: string; args: readonly string[] }> = [];
    const fallbackHandlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd,
      exec: async (command, args) => {
        fallbackRecorded.push({ command, args });
        if (command === 'bun') return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
        return { exitCode: 0, stdout: 'connected', stderr: '', timedOut: false };
      },
    });
    const fallbackOk = await fallbackHandlers['foundry.setup']?.({
      ...baseFrame,
      operation: 'foundry.setup',
      input: { chorusResourceId: id(5), ownerRef: 'org-user', repoPath: targetRepo },
    });
    expect(fallbackOk).toMatchObject({ ok: true, result: { connected: true } });
    expect(fallbackRecorded.at(-1)).toEqual({
      command: 'foundry-acp',
      args: [
        'setup',
        '--yes',
        `--chorus=${id(5)}`,
        '--owner=org-user',
        '--kingdom=https://api.kingdom.inixiative.com',
      ],
    });
  });

  test('command.run refuses missing or symlinked cwd and maps ENOENT/EACCES refusals', async () => {
    const cwd = await tempDir('kcp-repo-');
    const outside = await tempDir('kcp-outside-');
    const linked = join(cwd, 'link');
    await symlink(outside, linked);

    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd,
      exec: async (command) => {
        if (command === 'missing')
          return { exitCode: null, stdout: '', stderr: '', timedOut: false, errorCode: 'ENOENT' };
        if (command === 'locked')
          return { exitCode: null, stdout: '', stderr: '', timedOut: false, errorCode: 'EACCES' };
        return { exitCode: 0, stdout: 'hello', stderr: '', timedOut: false };
      },
    });

    expect(
      await handlers['command.run']?.({
        ...baseFrame,
        operation: 'command.run',
        input: { command: 'git', args: ['status'], cwd },
      }),
    ).toEqual({
      ok: true,
      result: { exitCode: 0, stdout: 'hello', stderr: '', timedOut: false },
    });
    expect(
      await handlers['command.run']?.({
        ...baseFrame,
        operation: 'command.run',
        input: { command: 'git', args: ['status'], cwd: linked },
      }),
    ).toMatchObject({ ok: false, refusal: 'permission_denied' });
    expect(
      await handlers['command.run']?.({
        ...baseFrame,
        operation: 'command.run',
        input: { command: 'git', args: ['status'], cwd: join(cwd, 'does-not-exist') },
      }),
    ).toMatchObject({ ok: false, refusal: 'invalid_request' });
    expect(
      await handlers['command.run']?.({
        ...baseFrame,
        operation: 'command.run',
        input: { command: 'missing', args: [] },
      }),
    ).toMatchObject({ ok: false, refusal: 'command_not_found' });
    expect(
      await handlers['command.run']?.({
        ...baseFrame,
        operation: 'command.run',
        input: { command: 'locked', args: [] },
      }),
    ).toMatchObject({ ok: false, refusal: 'permission_denied' });
  });

  test('makeRelayedOperations binds every kcpRelayedOperations entry cleanly', () => {
    const bound = makeRelayedOperations(
      kcpRelayedOperations,
      makeKcpDeviceHandlers({
        url: 'https://api.kingdom.inixiative.com',
        home: '/tmp/kcp-test',
        cwd: '/tmp',
      }),
    );
    expect(Object.keys(bound).sort()).toEqual([
      'archive.setup',
      'claudeCode.wire',
      'command.run',
      'daemon.configure',
      'daemon.status',
      'daemon.update',
      'device.inspect',
      'foundry.setup',
    ]);
  });
});

describe('connectDeviceTunnel', () => {
  test('emits connected only after auth and relays device.inspect requests', async () => {
    const home = await tempDir('kcp-tunnel-home-');
    const cwd = await tempDir('kcp-tunnel-cwd-');
    const responses: Record<string, unknown>[] = [];
    const events: TunnelEvent[] = [];
    const controller = new AbortController();

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, srv) {
        const path = new URL(req.url).pathname;
        if (path === '/api/v1/access/nonce') {
          return Response.json({ data: { nonce: token43('n') } });
        }
        if (srv.upgrade(req)) return;
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: 'connected' }));
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>;
          if (frame.action === 'authenticateInstallation') {
            ws.send(JSON.stringify({ type: 'installation' }));
            ws.send(
              JSON.stringify({
                type: 'installation.snapshot',
                pending: null,
                declinedAt: null,
                inquiries: [],
                hostedSignetRequests: [],
                signets: [],
              }),
            );
            ws.send(
              JSON.stringify({
                type: 'operation.request',
                requestId: id(95),
                signetId: id(96),
                acceptedRevision: 1,
                deviceId: 'dev_ws_1',
                operation: 'device.inspect',
                input: {},
              }),
            );
            return;
          }
          if (frame.action === 'operation.response') {
            responses.push(frame);
            controller.abort();
          }
        },
      },
    });

    try {
      const url = `http://127.0.0.1:${server.port}`;
      await installationDirectory(home, url);
      const outcome = await connectDeviceTunnel({
        home,
        url,
        cwd,
        signal: controller.signal,
        onEvent: (event) => events.push(event),
        deps: {
          exec: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false }),
          fetch: Object.assign(async () => new Response('down', { status: 503 }), {
            preconnect: fetch.preconnect,
          }),
          platform: 'darwin',
          hostname: 'ws-test-host',
          nodeVersion: 'v22.0.0',
        },
      });
      expect(outcome).toEqual({ reason: 'aborted' });
      expect(responses).toHaveLength(1);
      expect(responses[0]).toMatchObject({
        action: 'operation.response',
        requestId: id(95),
        outcome: {
          ok: true,
          result: { platform: 'darwin', hostname: 'ws-test-host', nodeVersion: 'v22.0.0' },
        },
      });
      expect(events[0]?.kind).toBe('connected');
      expect(events.some((event) => event.kind === 'operation.done' && event.ok)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test('beginDrain refuses new requests with schema-valid refusal and message without errors', async () => {
    const home = await tempDir('kcp-drain-home-');
    const cwd = await tempDir('kcp-drain-cwd-');
    const responses: Record<string, unknown>[] = [];
    const errors: unknown[] = [];
    const controller = new AbortController();

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, srv) {
        const path = new URL(req.url).pathname;
        if (path === '/api/v1/access/nonce') {
          return Response.json({ data: { nonce: token43('n') } });
        }
        if (srv.upgrade(req)) return;
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: 'connected' }));
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>;
          if (frame.action === 'authenticateInstallation') {
            ws.send(JSON.stringify({ type: 'installation' }));
            ws.send(
              JSON.stringify({
                type: 'operation.request',
                requestId: id(97),
                signetId: id(98),
                acceptedRevision: 1,
                deviceId: 'dev_ws_drain',
                operation: 'device.inspect',
                input: {},
              }),
            );
            return;
          }
          if (frame.action === 'operation.response') {
            responses.push(frame);
            controller.abort();
          }
        },
      },
    });

    try {
      const url = `http://127.0.0.1:${server.port}`;
      await installationDirectory(home, url);
      const outcome = await connectDeviceTunnel({
        home,
        url,
        cwd,
        signal: controller.signal,
        onControl: (control) => {
          control.beginDrain();
        },
        onError: (error) => errors.push(error),
      });
      expect(outcome).toEqual({ reason: 'aborted' });
      expect(errors).toEqual([]);
      expect(responses).toHaveLength(1);
      expect(responses[0]).toMatchObject({
        action: 'operation.response',
        requestId: id(97),
        outcome: {
          ok: false,
          refusal: 'failed',
          message: 'KCP is restarting onto a new release; retry shortly.',
        },
      });
    } finally {
      server.stop(true);
    }
  });
});

describe('Node CLI build', () => {
  test('dist/cli.js executes natively under node without Bun', async () => {
    const cliPath = resolve(import.meta.dir, '../dist/cli.js');
    const { stdout } = await execFileAsync('node', [cliPath, '--help'], { timeout: 10_000 });
    expect(stdout).toContain('kcp setup [--code CODE]');
    expect(stdout).toContain('kcp connect');
  });
});
