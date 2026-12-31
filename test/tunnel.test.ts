import { afterEach, describe, expect, test } from 'bun:test';
import { execFile as nodeExecFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { kcpRelayedOperations } from '@inixiative/integrations/contracts';
import { installationDirectory, makeRelayedOperations } from '@inixiative/signet';
import { type CommandRunner, makeKcpDeviceHandlers, parseGitRepoSlug } from '../src/deviceOps';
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
  return dir;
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

describe('makeKcpDeviceHandlers', () => {
  test('device.inspect reports repo match, tools, and archive health', async () => {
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
        archiveRunning: true,
        claudeWired: false,
        foundryConnected: false,
      },
    });
  });

  test('claudeCode.wire preserves existing settings and verifies claude CLI', async () => {
    const cwd = await tempDir('kcp-repo-');
    const userHome = await tempDir('kcp-user-');
    const kcpHomeDir = await tempDir('kcp-home-');
    const settingsDir = join(userHome, '.claude');
    await Bun.write(
      join(settingsDir, 'settings.json'),
      JSON.stringify({ model: 'claude-sonnet', env: { EXISTING: 'keep' } }),
    );
    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: kcpHomeDir,
      cwd,
      userHome,
      exec: async (cmd) =>
        cmd === 'claude'
          ? { exitCode: 0, stdout: '2.1.4 (Claude Code)\n', stderr: '', timedOut: false }
          : { exitCode: 1, stdout: '', stderr: '', timedOut: false },
    });

    const outcome = await handlers['claudeCode.wire']?.({
      ...baseFrame,
      operation: 'claudeCode.wire',
      input: { projectId: id(50), chorusResourceId: id(51), verify: true },
    });
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        wired: true,
        verified: true,
        configPath: join(userHome, '.claude', 'settings.json'),
      },
    });
    const written = JSON.parse(await readFile(join(userHome, '.claude', 'settings.json'), 'utf8'));
    expect(written).toEqual({
      model: 'claude-sonnet',
      env: {
        EXISTING: 'keep',
        KINGDOM_URL: 'https://api.kingdom.inixiative.com',
        KCP_HOME: kcpHomeDir,
        KINGDOM_PROJECT_ID: id(50),
        KINGDOM_CHORUS_RESOURCE_ID: id(51),
      },
    });
  });

  test('archive.setup refuses declined capture and missing prerequisites, and passes connected Kingdom URL', async () => {
    const cwd = await tempDir('kcp-repo-');
    const recorded: Array<{ command: string; args: readonly string[] }> = [];
    const handlers = makeKcpDeviceHandlers({
      url: 'https://api.kingdom.inixiative.com',
      home: await tempDir('kcp-home-'),
      cwd,
      exec: async (command, args) => {
        recorded.push({ command, args });
        if (command === 'archive' && args[0] === '--help')
          return { exitCode: 0, stdout: 'usage', stderr: '', timedOut: false };
        if (command === 'archive' && args[0] === 'setup')
          return {
            exitCode: 0,
            stdout: `Connected source id: ${id(77)}`,
            stderr: '',
            timedOut: false,
          };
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
      input: { organizationId: id(1), projectId: id(2), confirmCapture: true },
    });
    expect(ok).toMatchObject({
      ok: true,
      result: { configured: true, sourceId: id(77), publishedProject: id(2) },
    });
    expect(recorded[1]).toEqual({
      command: 'archive',
      args: [
        'setup',
        '--kingdom',
        'https://api.kingdom.inixiative.com',
        '--organization',
        id(1),
        '--project',
        id(2),
        '--yes',
      ],
    });
  });

  test('command.run executes bare commands safely and maps ENOENT/EACCES refusals', async () => {
    const cwd = await tempDir('kcp-repo-');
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
        input: { command: 'git', args: ['status'] },
      }),
    ).toEqual({
      ok: true,
      result: { exitCode: 0, stdout: 'hello', stderr: '', timedOut: false },
    });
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
      'device.inspect',
      'foundry.setup',
    ]);
  });
});

describe('connectDeviceTunnel', () => {
  test('authenticates over InstallationSocket and relays device.inspect requests', async () => {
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
      expect(events.some((event) => event.kind === 'operation.done' && event.ok)).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe('Node >= 20 CLI build', () => {
  test('dist/cli.js executes natively under node without Bun', async () => {
    const cliPath = resolve(import.meta.dir, '../dist/cli.js');
    const { stdout } = await execFileAsync('node', [cliPath, '--help'], { timeout: 10_000 });
    expect(stdout).toContain('kcp setup [--code CODE]');
    expect(stdout).toContain('kcp connect');
  });
});
