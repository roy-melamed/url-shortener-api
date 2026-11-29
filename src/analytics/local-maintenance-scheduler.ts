import {
  LOCAL_MAINTENANCE_JOBS,
  type AnalyticsMaintenance,
  type LocalMaintenanceJob,
  type MaintenanceResult,
} from './maintenance.ts';

type Report = (job: LocalMaintenanceJob, result: MaintenanceResult) => void;
export interface MaintenanceTimers {
  set(callback: () => void, delay: number): unknown;
  clear(timer: unknown): void;
}

/**
 * Explicit local driver. It creates no timer unless start(true) is called.
 * A process-local busy gate prevents overlap; operations themselves remain
 * idempotent across restarts. No deployed or ambient runtime is wired here.
 */
export class LocalMaintenanceScheduler {
  private readonly maintenance: Pick<AnalyticsMaintenance, 'runJob'>;
  private readonly clock: () => Date;
  private readonly report: Report;
  private readonly onError: (error: unknown) => void;
  private readonly last = new Map<LocalMaintenanceJob, string>();
  private busy = false;
  private running = false;
  private generation = 0;
  private timer?: unknown;
  private readonly timers: MaintenanceTimers;
  constructor(options: {
    maintenance: Pick<AnalyticsMaintenance, 'runJob'>;
    clock?: () => Date;
    report: Report;
    onError: (error: unknown) => void;
    timers?: MaintenanceTimers;
  }) {
    this.maintenance = options.maintenance;
    this.clock = options.clock ?? (() => new Date());
    this.report = options.report;
    this.onError = options.onError;
    this.timers = options.timers ?? {
      set: (callback, delay) => setTimeout(callback, delay),
      clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    };
  }
  async tick(): Promise<void> {
    return this.dispatch();
  }
  private async dispatch(generation?: number): Promise<void> {
    if (this.busy) throw new Error('Maintenance already running.');
    const now = this.clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new Error('Invalid maintenance clock.');
    const day = now.toISOString().slice(0, 10);
    const hour = now.getUTCHours();
    this.busy = true;
    const errors: unknown[] = [];
    try {
      for (const job of LOCAL_MAINTENANCE_JOBS) {
        if (generation !== undefined && (!this.running || generation !== this.generation)) return;
        if (hour < (job === 'tombstone-audit' ? 4 : 3) || (this.last.get(job) ?? '') >= day)
          continue;
        try {
          const result = await this.maintenance.runJob(job, new Date(now.getTime()));
          this.last.set(job, day);
          if (generation !== undefined && (!this.running || generation !== this.generation)) return;
          if (result !== null) this.report(job, result);
        } catch (error) {
          if (generation !== undefined && (!this.running || generation !== this.generation)) return;
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Scheduled maintenance failed.');
    } finally {
      this.busy = false;
    }
  }
  start(enabled = false): boolean {
    if (enabled !== true) return false;
    if (this.running) throw new Error('Maintenance already started.');
    this.running = true;
    this.arm(++this.generation);
    return true;
  }
  private arm(generation: number): void {
    if (!this.running || generation !== this.generation) return;
    const time = this.clock().getTime();
    if (!Number.isFinite(time)) {
      this.running = false;
      this.onError(new Error('Invalid maintenance clock.'));
      return;
    }
    this.timer = this.timers.set(
      () => {
        if (!this.running || generation !== this.generation) return;
        this.timer = undefined;
        void this.dispatch(generation)
          .catch((error: unknown) => {
            if (this.running && generation === this.generation) this.onError(error);
          })
          .finally(() => this.arm(generation));
      },
      60_000 - (time % 60_000),
    );
  }
  stop(): void {
    this.running = false;
    this.generation++;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }
}
