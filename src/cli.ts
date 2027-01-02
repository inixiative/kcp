import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { type DaemonOptions, fetchDaemonStatus, runServiceDaemonCli } from '@inixiative/daemon';
import { heldCredentials, installationPaths, SignetHttpError } from '@inixiative/signet';
import { grantedOperations } from './call';
import { isClaudeHookEvent, runClaudeHook } from './claudeHook';
import { installKcpDaemon, toKcpDaemonServiceStatus, uninstallKcpDaemon } from './daemon';
import { defaultKingdomUrl, kcpHome, savedKingdomUrl } from './kingdom';
import { fetchKingdomReach, formatMap, kingdomMap } from './kingdomReach';
import { NoOperationsError } from './operations';
import { expiredMessage, heldReach, RouteError, runCommand, unreadMessage } from './run';
import { redactSecrets } from './secrets';
import { integrationNamed, SelectorError } from './selectors';
import {
  type EnrollCandidate,
  holdGrantedSignets,
  loginWithSignet,
  loginWithToken,
  logout,
  pairedInstallation,
  pairKcp,
  status,
} from './session';
import { connectDeviceTunnel, type TunnelEvent } from './tunnel';

export const usage = `KCP, the Kingdom CLI protocol

  kcp setup [--code CODE] [--url URL] [--name NAME] [--organization SLUG|ID] [--no-open] [--foreground]
  kcp connect [--url URL]
  kcp login [--url URL] [--name NAME] [--organization SLUG|ID] [--no-open]
  kcp login --token -|env [--signet SIGNET_ID | --yes] [--url URL]
  kcp login --token -|env --request -i INTEGRATION_ID --operation OP [--operation OP…]
  kcp login --signet FILE|SIGNET_ID [--token -|env] [--url URL]
  kcp logout [--url URL]
  kcp status [--url URL]
  kcp daemon <status|enable|disable|pause|resume|restart|update|auto-update|logs>
  kcp map [--json] --token -|env [--url URL]
  kcp hook claude <UserPromptSubmit|PostToolUse> [--on RESOURCE]

  kcp operations [INTEGRATION]
  kcp [selectors] call <integration> <operation> [--on RESOURCE] [--input JSON]
  kcp [selectors] <railway|gh|vercel|infisical> <args…>
    -i INTEGRATION_ID   -o ORGANIZATION_ID   -s SPACE_ID   -u USER_ID
    -o ORG -u USER      organization membership
    -s SPACE -u USER    space membership
    --signet SIGNET_ID  that exact grant

  kcp setup pairs this computer with Kingdom (auto-linking to Setup when --code is passed) and
  installs KCP as a persistent auto-updating background service via @inixiative/daemon
  (pass --foreground to run the tunnel in this terminal instead; disable anytime with \`kcp daemon disable\`).
  kcp operations prints every call this machine's Signets grant, where each may go and the input
  it takes. kcp call makes one, on any integration: Kingdom runs it and holds the credential.

  --token takes a Kingdom API token from stdin (-) or from KINGDOM_TOKEN (env), never as an
  argument. It is for Kingdom's own API (login, map), never a selector: integrations run only
  through Signets. Without --signet, login --token lists the Signets it would enroll and asks
  first; --yes accepts them when nothing can ask.
  The Kingdom is --url, else KINGDOM_URL, else the last login, else hosted production.
  Keys and Signets live in KCP_HOME (default ~/.kcp).`;

const sessionOptions = {
  url: { type: 'string' },
  code: { type: 'string' },
  token: { type: 'string' },
  signet: { type: 'string' },
  name: { type: 'string' },
  organization: { type: 'string' },
  integration: { type: 'string', short: 'i' },
  operation: { type: 'string', multiple: true },
  request: { type: 'boolean' },
  yes: { type: 'boolean' },
  json: { type: 'boolean' },
  'no-open': { type: 'boolean' },
  foreground: { type: 'boolean' },
} as const;

/** The terminal: stdin's whole text, one answered line, and whether a person can answer. */
export type Terminal = {
  readStdin: () => Promise<string>;
  ask: (question: string) => Promise<string | null>;
  interactive: boolean;
};

const readNodeStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
};

const terminal: Terminal = {
  readStdin: readNodeStdin,
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return await rl.question(question);
    } catch {
      return null;
    } finally {
      rl.close();
    }
  },
  interactive: Boolean(process.stdin.isTTY),
};

const openInBrowser = (url: string) => {
  const opener =
    process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (!opener) return;
  try {
    const child = spawn(opener, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Non-fatal: the review link is already printed in stderr.
  }
};

/**
 * A Kingdom API token from where `--token` says: `-` reads stdin, `env` reads KINGDOM_TOKEN. A
 * token on the command line would land in shell history and the process list, so it is refused.
 */
export async function apiToken(
  value: string | undefined,
  env: Record<string, string | undefined>,
  io: Pick<Terminal, 'readStdin'>,
) {
  if (value === undefined) return undefined;
  const token =
    value === '-'
      ? (await io.readStdin()).trim()
      : value === 'env'
        ? env.KINGDOM_TOKEN?.trim()
        : null;
  if (token === null)
    throw Error(
      '--token takes - (read the token from stdin) or env (read KINGDOM_TOKEN), never the token itself: an argument lands in shell history and the process list',
    );
  if (!token)
    throw Error(value === '-' ? 'No token on stdin' : 'KINGDOM_TOKEN is empty or not set');
  return token;
}

/** Lists what `login --token` would enroll, then takes --yes, or asks when a person can answer. */
const confirmEnrollment =
  (yes: boolean | undefined, io: Terminal, stdinUsed: boolean) =>
  async (candidates: readonly EnrollCandidate[]) => {
    console.error(`Signets issued to you that KCP would enroll on this machine:`);
    for (const candidate of candidates)
      console.error(
        `  ${candidate.name}  --signet ${candidate.signetId}  (${candidate.integrations.map(({ family, integrationId }) => `${family} ${integrationId}`).join(', ')})`,
      );
    if (yes) return true;
    if (!io.interactive || stdinUsed) return false;
    const answer = await io.ask(`Enroll these ${candidates.length}? [y/N] `);
    return /^y(es)?$/i.test(answer?.trim() ?? '');
  };

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

const logTunnelEvent = (event: TunnelEvent) => {
  switch (event.kind) {
    case 'connected':
      console.error(`Connected KCP device tunnel to ${event.url}. Press Ctrl+C to exit.`);
      break;
    case 'operation.start':
      console.error(`→ Running ${event.operation} (${event.requestId.slice(0, 8)})…`);
      break;
    case 'operation.done':
      console.error(
        event.ok
          ? `✓ Completed ${event.operation} (${event.requestId.slice(0, 8)})`
          : `✗ Refused ${event.operation} (${event.refusal ?? 'failed'})`,
      );
      break;
    case 'disconnected':
      console.error('Connection lost; reconnecting…');
      break;
    case 'revoked':
      console.error('This KCP device was revoked in Kingdom; exiting.');
      break;
    default:
      break;
  }
};

const pairWithReviewOutput = (input: {
  home: string;
  url: string;
  name?: string;
  organization?: string;
  setupCode?: string;
  noOpen?: boolean;
}) =>
  pairKcp({
    home: input.home,
    url: input.url,
    ...(input.name ? { name: input.name } : {}),
    ...(input.organization ? { organization: input.organization } : {}),
    ...(input.setupCode ? { setupCode: input.setupCode } : {}),
    onReview: ({ review, reviewCode, expiresAt }) => {
      if (input.setupCode) {
        console.error(`Linking this device to your open Setup page (review code ${reviewCode}).`);
        console.error(`Fallback approval link: ${review}`);
      } else {
        console.error(`Approve this KCP in Kingdom: ${review}`);
        console.error(
          `Confirm the review code matches: ${reviewCode} (expires ${new Date(expiresAt).toLocaleTimeString()})`,
        );
        if (!input.noOpen) openInBrowser(review);
      }
      console.error('Waiting for approval…');
    },
    onWaiting: (message) => console.error(`Still waiting: ${message}`),
  });

const runDeviceTunnelUntilSignal = async (home: string, url: string) => {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const result = await connectDeviceTunnel({
      home,
      url,
      cwd: process.cwd(),
      signal: controller.signal,
      onEvent: logTunnelEvent,
      onError: (error) =>
        console.error(
          `KCP tunnel notice: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
    return result.reason === 'revoked' ? 1 : 0;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
};

export async function main(
  argv: readonly string[],
  env = process.env,
  io = terminal,
  daemonOptions?: DaemonOptions,
) {
  const [command, ...rest] = argv;
  if (command === 'daemon') {
    return runServiceDaemonCli('kcp', rest, daemonOptions);
  }
  if (command === 'hook') {
    const [harness, event, ...hookArgs] = rest;
    if (harness !== 'claude' || !isClaudeHookEvent(event)) return 0;
    const onIndex = hookArgs.indexOf('--on');
    const resourceId = onIndex >= 0 ? hookArgs[onIndex + 1] : undefined;
    const output = await runClaudeHook(event, {
      env,
      ...(resourceId ? { resourceId } : {}),
      readStdin: io.readStdin,
    });
    if (output) console.log(JSON.stringify(output));
    return 0;
  }
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return command ? 0 : 1;
  }
  const home = kcpHome(env);
  if (!['login', 'logout', 'status', 'map', 'setup', 'connect'].includes(command)) {
    const url = defaultKingdomUrl(undefined, await savedKingdomUrl(home), env);
    if (command === 'operations') {
      const { positionals } = parseArgs({ args: [...rest], allowPositionals: true });
      const [name, ...extra] = positionals;
      if (extra.length) throw new SelectorError('kcp operations takes one integration');
      const family = name === undefined ? undefined : integrationNamed(name);
      await holdGrantedSignets(home, url);
      const { reach, unread, expired } = await heldReach(home, url);
      print(grantedOperations(reach, family));
      if (expired.length) console.error(expiredMessage(expired));
      if (unread.length) console.error(`This list may be short. ${unreadMessage(unread)}`);
      return unread.length ? 1 : 0;
    }
    print(await runCommand({ argv, home, url, cwd: process.cwd(), onNotice: console.error }));
    return 0;
  }
  const { values } = parseArgs({ args: [...rest], options: sessionOptions, strict: true });
  const url = defaultKingdomUrl(values.url, await savedKingdomUrl(home), env);
  const token = await apiToken(values.token, env, io);

  if (command === 'setup') {
    const setupCode = values.code?.trim();
    if (values.code !== undefined && !setupCode) {
      throw Error('--code cannot be empty');
    }
    const existing = await pairedInstallation(home, url);
    if (!existing || setupCode) {
      await pairWithReviewOutput({
        home,
        url,
        ...(values.name ? { name: values.name } : {}),
        ...(values.organization ? { organization: values.organization } : {}),
        ...(setupCode ? { setupCode } : {}),
        noOpen: values['no-open'],
      });
    }
    if (values.foreground || (process.platform !== 'darwin' && process.platform !== 'linux')) {
      return runDeviceTunnelUntilSignal(home, url);
    }
    try {
      const reg = await installKcpDaemon({
        home,
        url,
        ...(daemonOptions ? { daemonOptions } : {}),
      });
      const runtimeLabel = reg.runtimeVersion
        ? `${reg.manifest.runtime} ${reg.runtimeVersion}`
        : reg.manifest.runtime;
      console.error(
        `✓ KCP background service installed (${runtimeLabel}, auto-updates ${reg.autoUpdate}).`,
      );
      console.error('  You can close this terminal — KCP stays connected in the background.');
      console.error(
        '  Manage anytime with: kcp daemon status | kcp daemon disable (or daemon status)',
      );
      return 0;
    } catch (error) {
      console.error(
        `Could not install background daemon (${error instanceof Error ? error.message : String(error)}); running in foreground instead.`,
      );
      return runDeviceTunnelUntilSignal(home, url);
    }
  }

  if (command === 'connect') {
    if (!(await pairedInstallation(home, url))) {
      throw Error(
        'This machine is not paired with Kingdom yet. Run `kcp setup` or `kcp login` first.',
      );
    }
    return runDeviceTunnelUntilSignal(home, url);
  }

  if (command === 'login') {
    if (values.signet) {
      print(
        await loginWithSignet({
          home,
          url,
          signet: values.signet,
          ...(token ? { apiToken: token } : {}),
          ...(values.name ? { name: values.name } : {}),
        }),
      );
      return 0;
    }
    if (token) {
      if (values.request && (!values.integration || !values.operation?.length))
        throw Error('--request needs -i INTEGRATION_ID and at least one --operation');
      print(
        await loginWithToken({
          home,
          url,
          apiToken: token,
          ...(values.request && values.integration && values.operation
            ? { request: { integrationId: values.integration, operations: values.operation } }
            : {}),
          ...(values.name ? { name: values.name } : {}),
          confirm: confirmEnrollment(values.yes, io, values.token === '-'),
          onReview: ({ reviewCode }) =>
            console.error(`Waiting for the owner to approve request ${reviewCode} in Kingdom…`),
        }),
      );
      return 0;
    }
    print(
      await pairWithReviewOutput({
        home,
        url,
        ...(values.name ? { name: values.name } : {}),
        ...(values.organization ? { organization: values.organization } : {}),
        noOpen: values['no-open'],
      }),
    );
    return 0;
  }
  if (command === 'logout') {
    await uninstallKcpDaemon(daemonOptions);
    const removed = await logout(home, url);
    console.error("Removed this machine's key and Signets.");
    if (removed.withdrawError)
      console.error(
        `Kingdom refused to withdraw the open pairing (${removed.withdrawError}); decline it in Kingdom.`,
      );
    const { signetIds, integrationId } = removed.revokeInKingdom;
    if (signetIds.length || integrationId)
      console.error(
        `Revoke in Kingdom: ${[
          ...signetIds.map((id) => `Signet ${id}`),
          ...(integrationId ? [`KCP integration ${integrationId}`] : []),
        ].join(', ')}`,
      );
    print(removed);
    return removed.withdrawError ? 1 : 0;
  }
  if (command === 'status') {
    const [current, daemonStatuses] = await Promise.all([
      status(home, url),
      fetchDaemonStatus('kcp', daemonOptions).catch(() => []),
    ]);
    const kcpDaemon = daemonStatuses[0];
    print({
      ...current,
      daemon: kcpDaemon ? toKcpDaemonServiceStatus({ ...kcpDaemon, id: 'kcp' }) : null,
    });
    return current.loggedIn ? 0 : 1;
  }
  if (!token)
    throw Error(
      'kcp map reads your Kingdom owners, integrations and Signets as you, which takes a Kingdom API token (--token - or --token env), not a Signet',
    );
  const held = await heldCredentials(installationPaths(home, url).directory);
  const owners = kingdomMap(
    await fetchKingdomReach(url, token),
    new Set(held.map((credential) => credential.signetId)),
  );
  console.log(values.json ? JSON.stringify(owners, null, 2) : formatMap(owners));
  return 0;
}

const operatorErrors = [SelectorError, RouteError, NoOperationsError, SignetHttpError];

export async function runCli(argv = process.argv.slice(2)) {
  try {
    process.exitCode = await main(argv);
  } catch (error: unknown) {
    const message =
      error instanceof Error &&
      (error.name === 'Error' ||
        // A flag `parseArgs` doesn't know, named in its message.
        ('code' in error && String(error.code).startsWith('ERR_PARSE_ARGS')) ||
        operatorErrors.some((type) => error instanceof type))
        ? error.message
        : 'kcp failed; check the Kingdom address and KCP_HOME';
    console.error(redactSecrets(message));
    process.exitCode = 1;
  } finally {
    if (argv[0] === 'hook') {
      const code = typeof process.exitCode === 'number' ? process.exitCode : 0;
      await new Promise<void>((resolve) => {
        process.stdout.write('', () => resolve());
      });
      process.exit(code);
    }
  }
}
