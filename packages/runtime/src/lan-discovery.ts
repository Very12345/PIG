/**
 * LanDiscovery — real UDP broadcast / multicast LAN peer discovery for PIG nodes.
 *
 * Beacons are JSON { magic:'PIG_NODE_V1', nodeId, endpointUrl, pubKeyPem, fingerprint }.
 * Discovery is an untrusted endpoint hint only: callers must still complete RemoteCore SAS pairing
 * before trusting pubKeyPem or sending sensitive traffic.
 */
import dgram from 'node:dgram';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PigException } from '@pig/contract';

export const LAN_DISCOVERY_MAGIC = 'PIG_NODE_V1';
export const DEFAULT_LAN_DISCOVERY_PORT = 37890;

export interface DiscoveredLanPeer {
  nodeId: string;
  endpointUrl: string;
  pubKeyPem: string;
  fingerprint: string;
  lastSeen: number;
  rinfoAddress?: string;
}

export interface LanDiscoveryOptions {
  nodeId: string;
  endpointUrl: string;
  pubKeyPem?: string;
  privateKeyPem?: string;
  port?: number;
  /** Ports to send beacons to (default [port]). Useful when two local instances bind different test ports. */
  targetPorts?: number[];
  /** Target broadcast addresses (default subnet-directed broadcasts + 255.255.255.255). Pass [] to disable broadcast. */
  broadcastAddresses?: string[];
  /** Optional multicast group address, e.g. 239.255.42.99. */
  multicastAddress?: string;
  /** Optional local interface IPv4 for multicast membership (omit to let OS pick). */
  multicastInterface?: string;
  intervalMs?: number;
  /** Peer cache TTL in ms (default 60_000). */
  peerTtlMs?: number;
  /** Minimum interval between repeated onPeer notifications for the same peer (default peerTtlMs). */
  emitIntervalMs?: number;
  onPeer?: (peer: DiscoveredLanPeer) => void;
}

export function listSubnetBroadcastAddresses(): string[] {
  const addrs = new Set<string>(['255.255.255.255']);
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (!ni.address || !ni.netmask) continue;
      const ipParts = ni.address.split('.').map(Number);
      const maskParts = ni.netmask.split('.').map(Number);
      if (ipParts.length !== 4 || maskParts.length !== 4 || ipParts.some(isNaN) || maskParts.some(isNaN)) continue;
      const bcast = ipParts.map((b, i) => (b | (~maskParts[i] & 0xff)) & 0xff).join('.');
      addrs.add(bcast);
    }
  }
  return [...addrs];
}

export class LanDiscovery extends EventEmitter {
  readonly nodeId: string;
  readonly endpointUrl: string;
  readonly pubKeyPem?: string;
  readonly privateKeyPem?: string;
  readonly port: number;
  readonly targetPorts: number[];
  readonly broadcastAddresses: string[];
  readonly multicastAddress?: string;
  readonly multicastInterface?: string;
  readonly intervalMs: number;
  readonly peerTtlMs: number;
  readonly emitIntervalMs: number;

  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private started = false;
  private boundPort = 0;
  private readonly peers = new Map<string, DiscoveredLanPeer & { notifiedAt: number }>();
  private readonly onPeerCb?: (peer: DiscoveredLanPeer) => void;

  constructor(opts: LanDiscoveryOptions) {
    super();
    if (!opts?.nodeId || !opts?.endpointUrl) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'LanDiscovery requires nodeId and endpointUrl');
    }
    this.nodeId = opts.nodeId;
    this.endpointUrl = opts.endpointUrl;
    if (opts.pubKeyPem !== undefined) this.pubKeyPem = opts.pubKeyPem;
    if (opts.privateKeyPem !== undefined) this.privateKeyPem = opts.privateKeyPem;
    this.port = opts.port ?? DEFAULT_LAN_DISCOVERY_PORT;
    this.targetPorts = [...new Set(opts.targetPorts && opts.targetPorts.length > 0 ? opts.targetPorts : [this.port])];
    this.broadcastAddresses = opts.broadcastAddresses ?? listSubnetBroadcastAddresses();
    if (opts.multicastAddress !== undefined) this.multicastAddress = opts.multicastAddress;
    if (opts.multicastInterface !== undefined) this.multicastInterface = opts.multicastInterface;
    this.intervalMs = Math.max(200, opts.intervalMs ?? 5000);
    this.peerTtlMs = Math.max(100, opts.peerTtlMs ?? 60_000);
    this.emitIntervalMs = opts.emitIntervalMs ?? this.peerTtlMs;
    this.onPeerCb = opts.onPeer;
  }

  isStarted(): boolean {
    return this.started && this.socket !== null;
  }

  getBoundPort(): number {
    return this.boundPort;
  }

  getPeers(now = Date.now()): DiscoveredLanPeer[] {
    this.prunePeers(now);
    return [...this.peers.values()].map(({ notifiedAt: _n, ...p }) => ({ ...p }));
  }

  private prunePeers(now: number): void {
    for (const [id, entry] of this.peers) {
      if (now - entry.lastSeen > this.peerTtlMs) this.peers.delete(id);
    }
  }

  async start(): Promise<void> {
    if (this.started && this.socket) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = sock;

    sock.on('message', (msg, rinfo) => {
      this.handleDatagram(msg, rinfo);
    });
    sock.on('error', (err) => {
      // Emit only when someone listens; never throw uncaught inside event loop.
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        sock.off('listening', onListen);
        try { sock.close(); } catch { /* ignore */ }
        if (this.socket === sock) this.socket = null;
        reject(err);
      };
      const onListen = () => {
        sock.off('error', onErr);
        try { sock.setBroadcast(true); } catch { /* best effort */ }
        if (this.multicastAddress) {
          try {
            if (this.multicastInterface) {
              sock.addMembership(this.multicastAddress, this.multicastInterface);
              try { sock.setMulticastInterface(this.multicastInterface); } catch { /* best effort */ }
            } else {
              sock.addMembership(this.multicastAddress);
              // On macOS/BSD, also join loopback so same-host discovery still works when no default multicast route exists.
              if (process.platform === 'darwin') {
                try { sock.addMembership(this.multicastAddress, '127.0.0.1'); } catch { /* best effort */ }
              }
            }
            sock.setMulticastLoopback(true);
            sock.setMulticastTTL(4);
          } catch {
            if (process.platform === 'darwin' && !this.multicastInterface) {
              try {
                sock.addMembership(this.multicastAddress, '127.0.0.1');
                try { sock.setMulticastInterface('127.0.0.1'); } catch { /* best effort */ }
                sock.setMulticastLoopback(true);
              } catch { /* membership best effort */ }
            } else {
              try {
                sock.addMembership(this.multicastAddress);
                sock.setMulticastLoopback(true);
              } catch { /* membership best effort */ }
            }
          }
        }
        this.boundPort = (sock.address() as { port: number }).port;
        this.started = true;
        this.sendBeacon();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.started) this.sendBeacon();
        }, 250);
        this.retryTimer.unref?.();
        this.timer = setInterval(() => {
          if (this.started) this.sendBeacon();
        }, this.intervalMs);
        this.timer.unref?.();
        resolve();
      };
      sock.once('error', onErr);
      sock.once('listening', onListen);
      try {
        sock.bind(this.port, '0.0.0.0');
      } catch (err) {
        sock.off('error', onErr);
        reject(err);
      }
    });
  }

  private handleDatagram(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(msg.toString('utf8')) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!j || j.magic !== LAN_DISCOVERY_MAGIC) return;
    const nodeId = typeof j.nodeId === 'string' ? j.nodeId : '';
    const endpointUrl = typeof j.endpointUrl === 'string' ? j.endpointUrl : '';
    if (!nodeId || !endpointUrl || nodeId === this.nodeId) return;

    const now = Date.now();
    this.prunePeers(now);
    const prev = this.peers.get(nodeId);
    const entry = {
      nodeId,
      endpointUrl,
      pubKeyPem: typeof j.pubKeyPem === 'string' ? j.pubKeyPem : '',
      fingerprint: typeof j.fingerprint === 'string' ? j.fingerprint : '',
      lastSeen: now,
      rinfoAddress: rinfo.address,
      notifiedAt: prev && now - prev.notifiedAt < this.emitIntervalMs ? prev.notifiedAt : now,
    };
    this.peers.set(nodeId, entry);

    if (!prev || now - prev.notifiedAt >= this.emitIntervalMs) {
      const { notifiedAt: _n, ...publicPeer } = entry;
      try {
        this.onPeerCb?.(publicPeer);
        this.emit('peer', publicPeer);
      } catch {
        // consumer callback errors must not kill the UDP socket
      }
    }
  }

  sendBeacon(): void {
    const sock = this.socket;
    if (!sock || !this.started) return;
    const body: Record<string, unknown> = {
      magic: LAN_DISCOVERY_MAGIC,
      nodeId: this.nodeId,
      endpointUrl: this.endpointUrl,
      pubKeyPem: this.pubKeyPem ?? '',
      fingerprint: crypto.createHash('sha256').update(this.pubKeyPem || this.endpointUrl, 'utf8').digest('hex').slice(0, 32),
    };
    if (this.privateKeyPem) {
      try {
        body.signature = crypto.sign(null, Buffer.from(JSON.stringify(body), 'utf8'), crypto.createPrivateKey(this.privateKeyPem)).toString('hex');
      } catch {
        // optional signature
      }
    }
    const packet = Buffer.from(JSON.stringify(body), 'utf8');

    if (this.multicastAddress) {
      for (const port of this.targetPorts) {
        try {
          sock.send(packet, port, this.multicastAddress, (err) => {
            if (!err || !this.started || this.socket !== sock) return;
            const code = (err as NodeJS.ErrnoException).code;
            if (
              process.platform === 'darwin' &&
              !this.multicastInterface &&
              (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EADDRNOTAVAIL')
            ) {
              try {
                sock.setMulticastInterface('127.0.0.1');
                sock.send(packet, port, this.multicastAddress!, () => { /* best effort */ });
              } catch { /* ignore fallback errors */ }
            }
          });
        } catch { /* ignore send errors */ }
      }
    }
    for (const addr of this.broadcastAddresses) {
      for (const port of this.targetPorts) {
        try { sock.send(packet, port, addr); } catch { /* ignore send errors */ }
      }
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const sock = this.socket;
    this.socket = null;
    this.peers.clear();
    if (!sock) return;
    await new Promise<void>((resolve) => {
      try {
        sock.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
