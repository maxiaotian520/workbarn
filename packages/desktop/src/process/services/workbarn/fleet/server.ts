/**
 * Fleet TLS server: the host "answers the phone" when an agent dials in. Agents
 * always connect outbound to here; the host never dials them. Messages are the
 * same newline-delimited JSON envelopes the agent uses.
 *
 * The framing and message handling (feed / handleEnvelope / sendToDevice) are
 * transport-agnostic and unit-tested with a fake socket. `listen()` is the thin
 * tls.createServer wrapper that presents the pinned certificate.
 */

import type { Server as TlsServer } from 'node:tls';
import type { FleetService } from './service';
import type { Envelope, JsonValue } from '@/common/fleet/types';

/** Minimal sink the framing layer writes to (a TLS socket in production). */
export type SocketLike = {
  write: (data: string) => void;
  end?: () => void;
  /** Bytes written but not yet flushed (TLS socket `writableLength`). */
  pending?: () => number;
};

/** Per-connection state: buffers inbound bytes, splits complete JSON lines. */
export class Connection {
  private buf = '';
  deviceId?: string;
  constructor(readonly socket: SocketLike) {}

  /** Append raw text and yield any complete envelopes. Malformed lines skipped. */
  take(chunk: string): Envelope[] {
    this.buf += chunk;
    const out: Envelope[] = [];
    let nl = this.buf.indexOf('\n');
    while (nl >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim().length > 0) {
        try {
          out.push(JSON.parse(line) as Envelope);
        } catch {
          // skip malformed line
        }
      }
      nl = this.buf.indexOf('\n');
    }
    return out;
  }
}

export function encodeEnvelope(env: Envelope): string {
  return JSON.stringify(env) + '\n';
}

export class FleetServer {
  private connections = new Set<Connection>();
  private byDevice = new Map<string, Connection>();
  private tls: TlsServer | null = null;

  constructor(private readonly service: FleetService) {}

  /** Register a new connection (called by listen() per socket, or tests). */
  accept(socket: SocketLike): Connection {
    const conn = new Connection(socket);
    this.connections.add(conn);
    return conn;
  }

  drop(conn: Connection): void {
    this.connections.delete(conn);
    // Only forget the device if this is still its current connection: a socket
    // replaced by a reconnect closes later and must not unmap the new one.
    if (conn.deviceId && this.byDevice.get(conn.deviceId) === conn) {
      this.byDevice.delete(conn.deviceId);
    }
  }

  /** True when the device has a live, authenticated connection. */
  isConnected(deviceId: string): boolean {
    return this.byDevice.has(deviceId);
  }

  /** Feed raw bytes for a connection and process every complete message. */
  feed(conn: Connection, chunk: string, nowMs: number): void {
    for (const env of conn.take(chunk)) {
      this.handleEnvelope(conn, env, nowMs);
    }
  }

  private handleEnvelope(conn: Connection, env: Envelope, nowMs: number): void {
    if (env.type === 'enroll.request') {
      this.handleEnroll(conn, env, nowMs);
      return;
    }
    // A reconnecting agent proves who it is with the secret it got at
    // enrollment (rules.md §12) before anything else on this socket counts.
    if (!conn.deviceId && env.type === 'hello') {
      this.handleReconnect(conn, env, nowMs);
      return;
    }
    // Only messages from an authenticated connection whose claimed device
    // matches the one bound to this socket are accepted.
    if (!conn.deviceId || env.deviceId !== conn.deviceId || !this.connections.has(conn)) {
      return;
    }
    // Self-heal: a live authenticated socket whose binding was lost is the
    // device's channel again, so sends reach it.
    if (!this.byDevice.has(conn.deviceId)) {
      this.byDevice.set(conn.deviceId, conn);
    }
    this.service.handleAgentMessage(env, nowMs);
  }

  private handleReconnect(conn: Connection, env: Envelope, nowMs: number): void {
    const body = (env.body ?? {}) as Record<string, JsonValue>;
    const registry = this.service.registry;
    if (!registry.verifySecret(env.deviceId, body.secret)) {
      const known = registry.markAuthFailed(env.deviceId, nowMs);
      if (known) this.service.registryChanged();
      this.service.audit({
        at: nowMs,
        type: 'auth.failed',
        deviceId: env.deviceId,
        detail: known ? 'bad secret' : 'unknown device',
      });
      conn.socket.write(
        encodeEnvelope({
          v: 1,
          id: 'auth_rejected',
          type: 'auth.rejected',
          ts: new Date(nowMs).toISOString(),
          deviceId: '',
          body: { ok: false, error: known ? 'device secret mismatch' : 'unknown device' },
        })
      );
      conn.socket.end?.();
      this.drop(conn);
      return;
    }
    // A newer connection for the same device replaces the old one.
    const previous = this.byDevice.get(env.deviceId);
    if (previous && previous !== conn) {
      // Unbind the old socket so its late close or stray messages no longer
      // count for this device.
      previous.deviceId = undefined;
      previous.socket.end?.();
      this.connections.delete(previous);
    }
    conn.deviceId = env.deviceId;
    this.byDevice.set(env.deviceId, conn);
    this.service.handleAgentMessage(env, nowMs);
  }

  private handleEnroll(conn: Connection, env: Envelope, nowMs: number): void {
    const body = (env.body ?? {}) as Record<string, JsonValue>;
    const code = typeof body.code === 'string' ? body.code : '';
    const name = typeof body.name === 'string' ? body.name : 'unnamed';
    const info = (body.info && typeof body.info === 'object' && !Array.isArray(body.info) ? body.info : {}) as Record<
      string,
      JsonValue
    >;
    try {
      const { device, secret } = this.service.registry.enroll(
        code,
        name,
        { hostname: str(info.hostname), os: str(info.os), ip: str(info.ip), account: str(info.account) },
        nowMs
      );
      conn.deviceId = device.id;
      this.byDevice.set(device.id, conn);
      this.service.registryChanged();
      this.service.audit({ at: nowMs, type: 'device.enrolled', deviceId: device.id, detail: name });
      conn.socket.write(
        encodeEnvelope({
          v: 1,
          id: `enroll_${device.id}`,
          type: 'enroll.result',
          ts: new Date(nowMs).toISOString(),
          deviceId: device.id,
          body: { ok: true, deviceId: device.id, deviceSecret: secret },
        })
      );
    } catch (e) {
      this.service.registryChanged(); // the code may have been consumed
      this.service.audit({ at: nowMs, type: 'enroll.rejected', detail: e instanceof Error ? e.message : String(e) });
      conn.socket.write(
        encodeEnvelope({
          v: 1,
          id: 'enroll_rejected',
          type: 'enroll.rejected',
          ts: new Date(nowMs).toISOString(),
          deviceId: '',
          body: { ok: false, error: e instanceof Error ? e.message : String(e) },
        })
      );
    }
  }

  /** Write an envelope to a specific enrolled device. Returns false if offline. */
  sendToDevice(deviceId: string, env: Envelope): boolean {
    const conn = this.byDevice.get(deviceId);
    if (!conn) {
      return false;
    }
    conn.socket.write(encodeEnvelope(env));
    return true;
  }

  /** Bytes queued on a device's socket (0 when offline or unknown); file
   *  transfers wait while it is large. */
  backlog(deviceId: string): number {
    return this.byDevice.get(deviceId)?.socket.pending?.() ?? 0;
  }

  connectionCount(): number {
    return this.connections.size;
  }

  /** Close every live connection (the "disconnect all" switch). */
  disconnectAll(): void {
    for (const conn of this.connections) {
      conn.socket.end?.();
    }
    this.connections.clear();
    this.byDevice.clear();
  }

  /** Bind the real TLS listener. Integration path (not unit-tested). */
  async listen(port: number, certPem: string, keyPem: string): Promise<void> {
    const tls = await import('node:tls');
    this.tls = tls.createServer({ cert: certPem, key: keyPem }, (socket) => {
      socket.setEncoding('utf8');
      const conn = this.accept({
        write: (d) => void socket.write(d),
        end: () => socket.end(),
        pending: () => socket.writableLength,
      });
      socket.on('data', (chunk: string) => this.feed(conn, chunk, Date.now()));
      socket.on('close', () => this.drop(conn));
      socket.on('error', () => this.drop(conn));
    });
    // A bind failure (e.g. port in use) must reject the promise, not surface as
    // an unhandled 'error' event that crashes the process.
    await new Promise<void>((resolve, reject) => {
      const server = this.tls!;
      const onError = (err: Error) => {
        server.off('listening', onListening);
        this.tls = null;
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port);
    });
  }

  async close(): Promise<void> {
    this.disconnectAll();
    if (this.tls) {
      await new Promise<void>((resolve) => this.tls!.close(() => resolve()));
      this.tls = null;
    }
  }
}

function str(v: JsonValue | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
