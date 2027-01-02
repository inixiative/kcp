import { kcpRelayedOperations } from '@inixiative/integrations/contracts';
import {
  authorizingServerOrigin,
  type BoundRelayedOperations,
  holdInstallationSignets,
  type InstallationSnapshot,
  InstallationSocket,
  installationDirectory,
  makeRelayedOperations,
  relayedOperationRefusal,
} from '@inixiative/signet';
import { type DeviceOpsDeps, makeKcpDeviceHandlers } from './deviceOps';

export type TunnelEvent =
  | { kind: 'connected'; url: string }
  | { kind: 'operation.start'; operation: string; requestId: string }
  | { kind: 'operation.done'; operation: string; requestId: string; ok: boolean; refusal?: string }
  | { kind: 'disconnected' }
  | { kind: 'revoked' };

export type TunnelControl = {
  readonly activeWorkCount: () => number;
  readonly beginDrain: () => void;
  readonly close: () => void;
};

export type ConnectDeviceTunnelInput = {
  home: string;
  url: string;
  cwd?: string;
  onEvent?: (event: TunnelEvent) => void;
  onError?: (error: unknown) => void;
  onControl?: (control: TunnelControl) => void;
  signal?: AbortSignal;
  WebSocket?: typeof WebSocket;
  deps?: Partial<DeviceOpsDeps>;
};

const wrapWithTracking = (
  operations: BoundRelayedOperations,
  state: { inFlight: number; draining: boolean },
  onEvent?: (event: TunnelEvent) => void,
): BoundRelayedOperations =>
  Object.fromEntries(
    Object.entries(operations).map(([operation, bound]) => [
      operation,
      bound.handle
        ? {
            ...bound,
            handle: async (frame, respond) => {
              const requestId =
                frame && typeof frame === 'object' && 'requestId' in frame
                  ? String((frame as { requestId: unknown }).requestId)
                  : 'unknown';
              if (state.draining) {
                onEvent?.({
                  kind: 'operation.done',
                  operation,
                  requestId,
                  ok: false,
                  refusal: 'unavailable',
                });
                respond(
                  relayedOperationRefusal(
                    'unavailable',
                    'KCP is restarting onto a new release; retry shortly.',
                  ),
                );
                return;
              }
              state.inFlight++;
              onEvent?.({ kind: 'operation.start', operation, requestId });
              let answered = false;
              try {
                await bound.handle?.(frame, (outcome) => {
                  answered = true;
                  onEvent?.({
                    kind: 'operation.done',
                    operation,
                    requestId,
                    ok: outcome.ok,
                    ...(outcome.ok ? {} : { refusal: outcome.refusal }),
                  });
                  return respond(outcome);
                });
              } catch (error) {
                if (!answered) {
                  onEvent?.({
                    kind: 'operation.done',
                    operation,
                    requestId,
                    ok: false,
                    refusal: 'failed',
                  });
                }
                throw error;
              } finally {
                state.inFlight = Math.max(0, state.inFlight - 1);
              }
            },
          }
        : bound,
    ]),
  );

/**
 * Opens Kingdom's shared `InstallationSocket` tunnel for this paired KCP device and serves the
 * Signet-gated `kcpRelayedOperations`. Resolves when `signal` aborts or Kingdom revokes the device.
 */
export async function connectDeviceTunnel(input: ConnectDeviceTunnelInput): Promise<{
  reason: 'aborted' | 'revoked';
}> {
  if (!input.WebSocket && typeof globalThis.WebSocket === 'undefined') {
    throw Error(
      'KCP requires global WebSocket support (Node >= 22, Node 20 with --experimental-websocket, or Bun).',
    );
  }
  const url = authorizingServerOrigin(input.url);
  const { keyFile, directory } = await installationDirectory(input.home, url);
  const handlers = makeKcpDeviceHandlers({
    url,
    home: input.home,
    cwd: input.cwd ?? process.cwd(),
    ...input.deps,
  });
  const trackState = { inFlight: 0, draining: false };
  const operations = wrapWithTracking(
    makeRelayedOperations(kcpRelayedOperations, handlers),
    trackState,
    input.onEvent,
  );

  return new Promise((resolve) => {
    let settled = false;
    const finish = (reason: 'aborted' | 'revoked') => {
      if (settled) return;
      settled = true;
      input.signal?.removeEventListener('abort', onAbort);
      socket.close();
      resolve({ reason });
    };
    const onAbort = () => finish('aborted');

    const socket = new InstallationSocket({
      url,
      keyFile,
      operations,
      extensions: [
        {
          onAuthenticated: () => input.onEvent?.({ kind: 'connected', url }),
        },
      ],
      ...(input.WebSocket ? { WebSocket: input.WebSocket } : {}),
      onSnapshot: async (snapshot: InstallationSnapshot) => {
        try {
          await holdInstallationSignets(url, keyFile, directory, snapshot.signets);
        } catch (error) {
          input.onError?.(error);
        }
      },
      onDisconnected: () => input.onEvent?.({ kind: 'disconnected' }),
      onRevoked: () => {
        input.onEvent?.({ kind: 'revoked' });
        finish('revoked');
      },
      onError: input.onError,
    });

    input.onControl?.({
      activeWorkCount: () => trackState.inFlight,
      beginDrain: () => {
        trackState.draining = true;
      },
      close: () => finish('aborted'),
    });

    if (input.signal?.aborted) {
      finish('aborted');
      return;
    }
    input.signal?.addEventListener('abort', onAbort, { once: true });
    socket.start();
  });
}
