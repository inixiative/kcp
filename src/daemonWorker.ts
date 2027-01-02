#!/usr/bin/env bun
import {
  createNpmReleaseSource,
  drainActiveWork,
  runUnitSupervisor,
  TERMINAL_HOLD_EXIT_CODE,
} from '@inixiative/daemon';
import { KCP_DAEMON_UNIT_ID, kcpPackageInfo } from './daemon';
import { defaultKingdomUrl, kcpHome, savedKingdomUrl } from './kingdom';
import { connectDeviceTunnel, type TunnelControl } from './tunnel';

const home = kcpHome(process.env);
const url = defaultKingdomUrl(undefined, await savedKingdomUrl(home), process.env);
const cwd = process.cwd();
const pkg = kcpPackageInfo();

const source = createNpmReleaseSource({
  packageName: '@inixiative/kcp',
  versionFeed: 'config',
  ...(pkg.version !== '0.0.0' ? { installedFallback: { id: pkg.version, dir: pkg.dir } } : {}),
});

await runUnitSupervisor({
  serviceId: 'kcp',
  unitId: KCP_DAEMON_UNIT_ID,
  source,
  // Health = process up & listening (never "connected", so offline laptops don't reject good releases).
  readyAfterMs: 5_000,
  startUnit: async () => {
    const controller = new AbortController();
    let tunnelControl: TunnelControl | null = null;

    const onSignal = () => controller.abort();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    void connectDeviceTunnel({
      home,
      url,
      cwd,
      signal: controller.signal,
      deps: { daemonMode: true },
      onControl: (control) => {
        tunnelControl = control;
      },
      onEvent: (event) => {
        if (event.kind === 'connected') {
          console.log(`[kcp-daemon] connected to ${event.url}`);
        } else if (event.kind === 'revoked') {
          console.error('[kcp-daemon] device revoked in Kingdom; entering terminal hold');
        }
      },
      onError: (error) => {
        console.error(
          `[kcp-daemon] notice: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    }).then((result) => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      if (result.reason === 'revoked') {
        process.exit(TERMINAL_HOLD_EXIT_CODE);
      }
    });

    return {
      activeWorkCount: () => tunnelControl?.activeWorkCount() ?? 0,
      offerRestart: async (offer) => {
        tunnelControl?.beginDrain();
        await drainActiveWork(
          () => tunnelControl?.activeWorkCount() ?? 0,
          offer.timeoutMs,
          500,
          (msg) => console.log(`[kcp-daemon] ${msg}`),
        );
        await offer.restart();
      },
      beforeExit: async () => {
        tunnelControl?.close();
        controller.abort();
      },
    };
  },
});
