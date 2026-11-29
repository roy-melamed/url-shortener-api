import type { ClickMessage } from '../redirect/service.ts';
import { BoundedClickAggregator } from './bounded-aggregate.ts';
import { decodeStreamMessage, REPLAY_HORIZON_MS } from './stream-message.ts';

/** A connected, dedicated worker client; never share it with the producer. */
export interface WorkerRedis {
  readonly isReady: boolean;
  sendCommand(args: string[]): Promise<unknown>;
  destroy(): void;
}

type Entry = { id: string; fields: string[] };
type Claimed = Entry & { delivery: number };
type Eligible = Claimed & { message: ClickMessage };
type Reason = 'malformed' | 'expired' | 'exhausted';

const GROUP = 'analytics';
const ACK = `
local p = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
if #p ~= 1 or p[1][2] ~= ARGV[2] or tonumber(p[1][4]) ~= tonumber(ARGV[4]) then return 0 end
redis.call('XACK', KEYS[1], ARGV[1], ARGV[3])
redis.call('XDEL', KEYS[1], ARGV[3])
return 1
`;
const TERMINAL = `
local p = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
if #p ~= 1 or p[1][2] ~= ARGV[2] or tonumber(p[1][4]) ~= tonumber(ARGV[4]) then return 0 end
redis.call('XADD', KEYS[2], '*', 'sourceId', ARGV[3], 'reason', ARGV[5], 'deliveries', ARGV[4], 'appendedAt', ARGV[6], 'terminalAt', ARGV[7])
redis.call('XACK', KEYS[1], ARGV[1], ARGV[3])
redis.call('XDEL', KEYS[1], ARGV[3])
return 1
`;

function entries(value: unknown): Entry[] {
  if (!Array.isArray(value)) throw new Error('Invalid stream reply.');
  return value.map((entry: unknown) => {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1]))
      throw new Error('Invalid stream entry.');
    if (!entry[1].every((field: unknown) => typeof field === 'string'))
      throw new Error('Invalid stream fields.');
    return { id: entry[0], fields: entry[1] as string[] };
  });
}

/**
 * Explicit local worker, invoked by the caller; no timers or scheduler.
 * The connected Redis client belongs exclusively to this worker.
 */
export class LocalStreamWorker {
  readonly metrics = {
    accepted: 0,
    duplicates: 0,
    orphaned: 0,
    acked: 0,
    terminal: 0,
    cleanupFailures: 0,
  };
  private readonly redis: WorkerRedis;
  private readonly aggregator: BoundedClickAggregator;
  private readonly stream: string;
  private readonly dead: string;
  private readonly consumer: string;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private cursor = '0-0';
  private busy = false;
  private closed = false;

  constructor(options: {
    redis: WorkerRedis;
    aggregator: BoundedClickAggregator;
    namespace: string;
    consumerId: string;
    leaseMs?: number;
    now?: () => number;
  }) {
    if (
      !/^fixture:[a-f0-9]{32}$/.test(options.namespace) ||
      !/^[a-f0-9]{32}$/.test(options.consumerId) ||
      !options.redis.isReady
    )
      throw new Error('Invalid local worker fixture.');
    const lease = options.leaseMs ?? 20_000;
    if (!Number.isSafeInteger(lease) || lease <= options.aggregator.maxBatchMs || lease > 120_000)
      throw new Error('Invalid worker claim lease.');
    this.redis = options.redis;
    this.aggregator = options.aggregator;
    this.stream = `${options.namespace}:clicks`;
    this.dead = `${options.namespace}:dlq`;
    this.consumer = `${options.namespace}:worker:${options.consumerId}`;
    this.leaseMs = lease;
    this.now = options.now ?? Date.now;
  }

  private async command(args: string[]): Promise<unknown> {
    if (this.closed) throw new Error('Worker client closed.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.redis.sendCommand(args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.closed = true;
            try {
              this.redis.destroy();
            } catch {
              // Connection may already have closed.
            }
            reject(new Error('Worker transport deadline exceeded.'));
          }, 1500);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async initialize(): Promise<void> {
    try {
      await this.command(['XGROUP', 'CREATE', this.stream, GROUP, '0', 'MKSTREAM']);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('BUSYGROUP ')) throw error;
    }
  }

  /** Explicit, bounded maintenance of terminal metadata only; never trims source. */
  async cleanupTerminal(): Promise<number> {
    if (this.busy || this.closed) throw new Error('Worker unavailable.');
    this.busy = true;
    try {
      return await this.pruneTerminal();
    } finally {
      this.busy = false;
    }
  }

  private async pruneTerminal(): Promise<number> {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid worker clock.');
    const cutoff = now - REPLAY_HORIZON_MS;
    if (cutoff < 0) return 0;
    const old = entries(
      await this.command([
        'XRANGE',
        this.dead,
        '-',
        `${cutoff}-18446744073709551615`,
        'COUNT',
        '100',
      ]),
    );
    if (!old.length) return 0;
    return Number(await this.command(['XDEL', this.dead, ...old.map((entry) => entry.id)]));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.redis.destroy();
    } catch {
      // The owned client may already have closed after a transport error.
    }
  }

  private async pending(entry: Entry): Promise<Claimed | null> {
    const value = await this.command(['XPENDING', this.stream, GROUP, entry.id, entry.id, '1']);
    if (!Array.isArray(value)) throw new Error('Invalid pending reply.');
    const row = value[0];
    if (!row) return null;
    if (
      !Array.isArray(row) ||
      row[0] !== entry.id ||
      typeof row[1] !== 'string' ||
      !Number.isSafeInteger(Number(row[3])) ||
      Number(row[3]) < 1
    )
      throw new Error('Invalid pending entry.');
    return row[1] === this.consumer ? { ...entry, delivery: Number(row[3]) } : null;
  }

  private async finalize(entry: Claimed, reason?: Reason): Promise<boolean> {
    const args = [
      'EVAL',
      reason ? TERMINAL : ACK,
      reason ? '2' : '1',
      this.stream,
      ...(reason ? [this.dead] : []),
      GROUP,
      this.consumer,
      entry.id,
      String(entry.delivery),
    ];
    if (reason) args.push(reason, entry.id.split('-')[0]!, String(this.now()));
    return Number(await this.command(args)) === 1;
  }

  /** One bounded reclaim/new read, followed by at most one DB transaction. */
  async poll(): Promise<void> {
    if (this.busy || this.closed) throw new Error('Worker unavailable.');
    this.busy = true;
    try {
      try {
        await this.pruneTerminal();
      } catch {
        this.metrics.cleanupFailures = Math.min(
          Number.MAX_SAFE_INTEGER,
          this.metrics.cleanupFailures + 1,
        );
        if (this.closed) throw new Error('Worker transport unavailable.');
      }
      const claimed = await this.command([
        'XAUTOCLAIM',
        this.stream,
        GROUP,
        this.consumer,
        String(this.leaseMs),
        this.cursor,
        'COUNT',
        '100',
      ]);
      if (!Array.isArray(claimed) || typeof claimed[0] !== 'string')
        throw new Error('Invalid reclaim reply.');
      this.cursor = claimed[0];
      const batch = entries(claimed[1]);
      if (batch.length > 100) throw new Error('Invalid reclaim size.');
      if (batch.length < 100) {
        const read = await this.command([
          'XREADGROUP',
          'GROUP',
          GROUP,
          this.consumer,
          'COUNT',
          String(100 - batch.length),
          'BLOCK',
          '200',
          'STREAMS',
          this.stream,
          '>',
        ]);
        if (read !== null) {
          if (
            !Array.isArray(read) ||
            read.length !== 1 ||
            !Array.isArray(read[0]) ||
            read[0][0] !== this.stream
          )
            throw new Error('Invalid stream read.');
          batch.push(...entries(read[0][1]));
        }
      }
      if (batch.length > 100) throw new Error('Invalid stream batch.');
      const eligible: Eligible[] = [];
      for (const item of batch) {
        const owned = await this.pending(item);
        if (!owned) continue;
        const decoded = decodeStreamMessage(
          item.id,
          item.fields,
          this.now(),
          this.aggregator.maxBatchMs,
        );
        const reason: Reason | undefined =
          owned.delivery > 3
            ? 'exhausted'
            : decoded.status === 'malformed'
              ? 'malformed'
              : decoded.status === 'expired'
                ? 'expired'
                : undefined;
        if (reason) {
          if (await this.finalize(owned, reason))
            this.metrics.terminal = Math.min(Number.MAX_SAFE_INTEGER, this.metrics.terminal + 1);
        } else if (decoded.status === 'eligible') {
          eligible.push({ ...owned, message: decoded.message });
        }
      }
      // The horizon can shrink while fetching status and finalizing terminal
      // entries; re-evaluate immediately before starting PostgreSQL.
      const fresh = eligible.filter(
        (item) =>
          decodeStreamMessage(item.id, item.fields, this.now(), this.aggregator.maxBatchMs)
            .status === 'eligible',
      );
      if (!fresh.length) return;
      const result = await this.aggregator.aggregate(fresh.map((item) => item.message));
      this.metrics.accepted = Math.min(
        Number.MAX_SAFE_INTEGER,
        this.metrics.accepted + result.accepted,
      );
      this.metrics.duplicates = Math.min(
        Number.MAX_SAFE_INTEGER,
        this.metrics.duplicates + result.duplicates,
      );
      this.metrics.orphaned = Math.min(
        Number.MAX_SAFE_INTEGER,
        this.metrics.orphaned + result.orphaned,
      );
      for (const item of fresh)
        if (await this.finalize(item))
          this.metrics.acked = Math.min(Number.MAX_SAFE_INTEGER, this.metrics.acked + 1);
    } finally {
      this.busy = false;
    }
  }
}
