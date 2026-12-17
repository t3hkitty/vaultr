import test from 'node:test';
import assert from 'node:assert/strict';
import { RunnerService } from '../dist/runner/index.js';

test('RunnerService computes deterministic priority balancing importance, wrangler, age, and retries', () => {
  let now = 1_000_000;
  const runner = new RunnerService({
    nowFn: () => now,
    wranglerPriorityList: { high_ext: 5 }
  });

  const low = runner.enqueue({
    id: 'job_low',
    kind: 'noop',
    payload: {},
    microextension: 'low_ext',
    microextensionImportance: 1,
    maxRetries: 2,
    retryCount: 2
  });

  const high = runner.enqueue({
    id: 'job_high',
    kind: 'noop',
    payload: {},
    microextension: 'high_ext',
    microextensionImportance: 4,
    maxRetries: 2
  });

  now += 10_000; // +10s age
  const queue = runner.getOrderedRunnableQueue();
  assert.equal(queue[0].id, high.id);
  assert.equal(queue[1].id, low.id);
  assert.ok(runner.computePriorityScore(high) > runner.computePriorityScore(low));
});

test('RunnerService retries with exponential backoff and marks failed after maxRetries', async () => {
  let now = 10_000;
  const runner = new RunnerService({
    nowFn: () => now,
    baseBackoffMs: 100,
    maxBackoffMs: 1000
  });

  let attempts = 0;
  runner.registerHandler('flaky', async () => {
    attempts += 1;
    throw new Error('transient');
  });

  runner.enqueue({
    id: 'flaky_1',
    kind: 'flaky',
    payload: {},
    microextension: 'test',
    microextensionImportance: 1,
    maxRetries: 1
  });

  await runner.runNextTick();
  assert.equal(attempts, 1);
  assert.equal(runner.getJob('flaky_1')?.state, 'pending');
  assert.equal(runner.getJob('flaky_1')?.retryCount, 1);

  now += 200;
  await runner.runNextTick();
  assert.equal(attempts, 2);
  assert.equal(runner.getJob('flaky_1')?.state, 'failed');
});

test('RunnerService manual head-of-queue preemption checkpoints active job and re-queues it', async () => {
  const runner = new RunnerService({ concurrency: 1 });
  let activeJobStarted = false;
  let headRan = false;
  let resumedFromStep = null;

  runner.registerHandler('long_task', async (ctx) => {
    if (ctx.job.checkpoint?.step === 'page_3') {
      resumedFromStep = ctx.job.checkpoint.step;
      return 'resumed_done';
    }
    activeJobStarted = true;
    ctx.checkpoint({ step: 'page_3', state: { cursor: 3 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return 'initial_done';
  });

  runner.registerHandler('urgent_head', async () => {
    headRan = true;
    return 'head_ok';
  });

  runner.enqueue({
    id: 'bg_1',
    kind: 'long_task',
    payload: {},
    microextension: 'ext_a',
    microextensionImportance: 2,
    maxRetries: 1
  });

  const tickPromise = runner.runNextTick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(activeJobStarted, true);

  const preempt = await runner.preemptWithHeadJob({
    id: 'head_1',
    kind: 'urgent_head',
    payload: {},
    microextension: 'admin',
    microextensionImportance: 10,
    maxRetries: 0
  });

  assert.equal(headRan, true);
  assert.equal(preempt.result, 'head_ok');
  assert.deepEqual(preempt.preemptedJobIds, ['bg_1']);
  assert.equal(runner.getJob('bg_1')?.state, 'queued_resumable');
  assert.equal(runner.getJob('bg_1')?.checkpoint?.step, 'page_3');

  await tickPromise;
  await runner.runNextTick();
  assert.equal(resumedFromStep, 'page_3');
  assert.equal(runner.getJob('bg_1')?.state, 'done');
});
