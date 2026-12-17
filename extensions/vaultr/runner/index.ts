import type {
  JobCheckpoint,
  JobPriorityWeights,
  JobState,
  RunnerJob
} from '../contracts.js';

export interface JobExecutionContext<TPayload = Record<string, unknown>> {
  job: RunnerJob<TPayload>;
  signal: AbortSignal;
  checkpoint: (cp: Omit<JobCheckpoint, 'savedAt'>) => void;
}

export type JobHandler<TPayload = Record<string, unknown>, TResult = unknown> = (
  ctx: JobExecutionContext<TPayload>
) => Promise<TResult>;

export interface RunnerConfig {
  concurrency?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  weights?: Partial<JobPriorityWeights>;
  wranglerPriorityList?: Record<string, number>;
  nowFn?: () => number;
}

const DEFAULT_WEIGHTS: JobPriorityWeights = {
  microextensionImportance: 10,
  wranglerPriority: 15,
  ageBoostPerSec: 0.5,
  retryPenalty: 8
};

/**
 * RunnerService: Timekeeping & Queue Wrangling Only.
 * Owns schedules, timers, concurrency limits, retries/backoff, job states,
 * deterministic priority scoring, and manual head-of-queue preemption.
 * Contains NO web-fetch logic or AI API keys.
 */
export class RunnerService {
  private readonly concurrency: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly weights: JobPriorityWeights;
  private readonly wranglerPriorityList: Record<string, number>;
  private readonly nowFn: () => number;

  private readonly jobs = new Map<string, RunnerJob>();
  private readonly handlers = new Map<string, JobHandler<any, any>>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(config: RunnerConfig = {}) {
    this.concurrency = Math.max(1, config.concurrency ?? 2);
    this.baseBackoffMs = config.baseBackoffMs ?? 100;
    this.maxBackoffMs = config.maxBackoffMs ?? 30_000;
    this.weights = { ...DEFAULT_WEIGHTS, ...config.weights };
    this.wranglerPriorityList = { ...(config.wranglerPriorityList ?? {}) };
    this.nowFn = config.nowFn ?? (() => Date.now());
  }

  public registerHandler<TPayload = Record<string, unknown>, TResult = unknown>(
    kind: string,
    handler: JobHandler<TPayload, TResult>
  ): void {
    this.handlers.set(kind, handler);
  }

  public setWranglerPriority(key: string, priority: number): void {
    this.wranglerPriorityList[key] = priority;
  }

  public enqueue<TPayload = Record<string, unknown>>(
    input: Omit<
      RunnerJob<TPayload>,
      'state' | 'createdAtMs' | 'updatedAtMs' | 'retryCount' | 'nextRunAtMs'
    > & {
      retryCount?: number;
      nextRunAtMs?: number;
    }
  ): RunnerJob<TPayload> {
    const now = this.nowFn();
    const job: RunnerJob<TPayload> = {
      ...input,
      state: 'pending',
      createdAtMs: now,
      updatedAtMs: now,
      retryCount: input.retryCount ?? 0,
      nextRunAtMs: input.nextRunAtMs ?? now
    };
    this.jobs.set(job.id, job as RunnerJob);
    return job;
  }

  public getJob(jobId: string): RunnerJob | undefined {
    return this.jobs.get(jobId);
  }

  public listJobs(state?: JobState): RunnerJob[] {
    const all = Array.from(this.jobs.values());
    return state ? all.filter((j) => j.state === state) : all;
  }

  /**
   * Deterministic priority score balancing microextension importance,
   * Wrangler priority list/overrides, age, and retry penalties.
   */
  public computePriorityScore(job: RunnerJob, nowMs = this.nowFn()): number {
    if (job.pinnedHead) return Number.MAX_SAFE_INTEGER;
    const wranglerOverride =
      job.wranglerPriority ??
      this.wranglerPriorityList[job.id] ??
      this.wranglerPriorityList[job.microextension] ??
      0;
    const ageSec = Math.max(0, (nowMs - job.createdAtMs) / 1000);
    return (
      job.microextensionImportance * this.weights.microextensionImportance +
      wranglerOverride * this.weights.wranglerPriority +
      ageSec * this.weights.ageBoostPerSec -
      job.retryCount * this.weights.retryPenalty
    );
  }

  public getOrderedRunnableQueue(nowMs = this.nowFn()): RunnerJob[] {
    return Array.from(this.jobs.values())
      .filter(
        (j) =>
          (j.state === 'pending' || j.state === 'queued_resumable') &&
          j.nextRunAtMs <= nowMs
      )
      .sort((a, b) => {
        const diff = this.computePriorityScore(b, nowMs) - this.computePriorityScore(a, nowMs);
        if (diff !== 0) return diff;
        return a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id);
      });
  }

  /**
   * Manual head-of-queue preemption:
   * 1. Checkpoints/bookmarks any active running jobs safely (`paused_for_head` -> `queued_resumable`).
   * 2. Launches the pinned head-of-queue job immediately.
   * 3. Re-queues the bookmarked jobs once the head job completes.
   */
  public async preemptWithHeadJob<TPayload = Record<string, unknown>, TResult = unknown>(
    headJobInput: Omit<
      RunnerJob<TPayload>,
      'state' | 'createdAtMs' | 'updatedAtMs' | 'retryCount' | 'nextRunAtMs'
    >,
    checkpointExtractor?: (runningJob: RunnerJob) => Omit<JobCheckpoint, 'savedAt'>
  ): Promise<{ headJob: RunnerJob<TPayload>; result: TResult; preemptedJobIds: string[] }> {
    const now = this.nowFn();
    const preemptedJobIds: string[] = [];

    for (const [runningId, controller] of this.activeControllers.entries()) {
      const runningJob = this.jobs.get(runningId);
      if (!runningJob || runningJob.state !== 'running') continue;

      runningJob.state = 'paused_for_head';
      runningJob.updatedAtMs = now;
      if (checkpointExtractor) {
        runningJob.checkpoint = {
          ...checkpointExtractor(runningJob),
          savedAt: new Date(now).toISOString()
        };
      } else if (!runningJob.checkpoint) {
        runningJob.checkpoint = {
          step: 'preempted_by_head',
          state: {},
          savedAt: new Date(now).toISOString()
        };
      }
      controller.abort();
      this.activeControllers.delete(runningId);
      preemptedJobIds.push(runningId);
    }

    const headJob = this.enqueue({
      ...headJobInput,
      pinnedHead: true
    });

    const result = await this.executeJob<TPayload, TResult>(headJob.id);

    for (const id of preemptedJobIds) {
      const job = this.jobs.get(id);
      if (job && job.state === 'paused_for_head') {
        job.state = 'queued_resumable';
        job.nextRunAtMs = this.nowFn();
        job.updatedAtMs = this.nowFn();
      }
    }

    return { headJob, result, preemptedJobIds };
  }

  public async runNextTick(): Promise<string[]> {
    const now = this.nowFn();
    const runningCount = Array.from(this.jobs.values()).filter(
      (j) => j.state === 'running'
    ).length;
    const availableSlots = Math.max(0, this.concurrency - runningCount);
    if (availableSlots === 0) return [];

    const candidates = this.getOrderedRunnableQueue(now).slice(0, availableSlots);
    const launchedIds = candidates.map((j) => j.id);
    await Promise.all(candidates.map((j) => this.executeJob(j.id).catch(() => undefined)));
    return launchedIds;
  }

  public scheduleTick(delayMs: number, onTick?: (launched: string[]) => void): string {
    const timerId = `timer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const handle = setTimeout(async () => {
      this.timers.delete(timerId);
      const launched = await this.runNextTick();
      onTick?.(launched);
    }, delayMs);
    this.timers.set(timerId, handle);
    return timerId;
  }

  public cancelAllTimers(): void {
    for (const handle of this.timers.values()) {
      clearTimeout(handle);
    }
    this.timers.clear();
  }

  private async executeJob<TPayload = Record<string, unknown>, TResult = unknown>(
    jobId: string
  ): Promise<TResult> {
    const job = this.jobs.get(jobId) as RunnerJob<TPayload> | undefined;
    if (!job) throw new Error(`Job not found: ${jobId}`);

    const handler = this.handlers.get(job.kind);
    if (!handler) {
      job.state = 'failed';
      job.error = `No handler registered for job kind: ${job.kind}`;
      job.updatedAtMs = this.nowFn();
      throw new Error(job.error);
    }

    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);
    job.state = 'running';
    job.updatedAtMs = this.nowFn();

    try {
      const result = await handler({
        job,
        signal: controller.signal,
        checkpoint: (cp) => {
          job.checkpoint = {
            ...cp,
            savedAt: new Date(this.nowFn()).toISOString()
          };
          job.updatedAtMs = this.nowFn();
        }
      });

      if (
        controller.signal.aborted ||
        (job.state as JobState) === 'paused_for_head' ||
        (job.state as JobState) === 'queued_resumable'
      ) {
        return result;
      }

      job.state = 'done';
      job.updatedAtMs = this.nowFn();
      return result;
    } catch (err) {
      if ((job.state as JobState) === 'paused_for_head' || controller.signal.aborted) {
        return undefined as TResult;
      }

      const message = err instanceof Error ? err.message : String(err);
      if (job.retryCount < job.maxRetries) {
        job.retryCount += 1;
        const backoff = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * Math.pow(2, job.retryCount - 1)
        );
        job.state = 'pending';
        job.nextRunAtMs = this.nowFn() + backoff;
        job.error = message;
        job.updatedAtMs = this.nowFn();
      } else {
        job.state = 'failed';
        job.error = message;
        job.updatedAtMs = this.nowFn();
      }
      throw err;
    } finally {
      this.activeControllers.delete(job.id);
    }
  }
}
