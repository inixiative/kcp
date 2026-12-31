import { kcpRelayedOperations } from '@inixiative/integrations/contracts';
import {
  authorizingServerOrigin,
  type BoundRelayedOperations,
  type InstallationSnapshot,
  InstallationSocket,
  installationDirectory,
  makeRelayedOperations,
} from '@inixiative/signet';
import { type DeviceOpsDeps, makeKcpDeviceHandlers } from './deviceOps';
import { holdGrantedSignets } from './session';

export type TunnelEvent =
  | { kind: 'connected'; url: string }
  | { kind: 'snapshot'; signetCount: number; inquiryCount: number }
  | { kind: 'operation.start'; operation: string; requestId: string }
  | { kind: 'operation.done'; operation: string; requestId: string; ok: boolean; refusal?: string }
  | { kind: 'disconnected' }
  | { kind: 'revoked' };

export type ConnectDeviceTunnelInput = {
  home: string;
  url: string;
  cwd?: string;
  onEvent?: (event: TunnelEvent) => void;
  onError?: (error: unknown) => void;
  signal?: AbortSignal;
  WebSocket?: typeof WebSocket;
  deps?: Partial<DeviceOpsDeps>;
};

const wrapWithLogging = (
  operations: BoundRelayedOperations,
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
              onEvent?.({ kind: 'operation.start', operation, requestId });
              await bound.handle?.(frame, (outcome) => {
                onEvent?.({
                  kind: 'operation.done',
                  operation,
                  requestId,
                  ok: outcome.ok,
                  ...(outcome.ok ? {} : { refusal: outcome.refusal }),
                });
                return respond(outcome);
              });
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
  const url = authorizingServerOrigin(input.url);
  const { keyFile } = await installationDirectory(input.home, url);
  const handlers = makeKcpDeviceHandlers({
    url,
    home: input.home,
    cwd: input.cwd ?? process.cwd(),
    ...input.deps,
  });
  const operations = wrapWithLogging(
    makeRelayedOperations(kcpRelayedOperations, handlers),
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
      ...(input.WebSocket ? { WebSocket: input.WebSocket } : {}),
      onSnapshot: async (snapshot: InstallationSnapshot) => {
        input.onEvent?.({
          kind: 'snapshot',
          signetCount: snapshot.signets.length,
          inquiryCount: snapshot.inquiries.length,
        });
        await holdGrantedSignets(input.home, url).catch(() => {});
      },
      onDisconnected: () => input.onEvent?.({ kind: 'disconnected' }),
      onRevoked: () => {
        input.onEvent?.({ kind: 'revoked' });
        finish('revoked');
      },
      onError: input.onError,
    });

    if (input.signal?.aborted) {
      finish('aborted');
      return;
    }
    input.signal?.addEventListener('abort', onAbort, { once: true });
    input.onEvent?.({ kind: 'connected', url });
    socket.start();
  });
}
