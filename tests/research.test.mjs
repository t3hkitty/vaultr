import test from 'node:test';
import assert from 'node:assert/strict';
import { ResearchTool } from '../dist/research/index.js';

test('ResearchTool isolates fetches, caches responses, and falls back when AI key is absent', async () => {
  let fetchCount = 0;
  let now = 1000;
  const tool = new ResearchTool({
    nowFn: () => now,
    minIntervalPerHostMs: 100,
    fetcher: async (url) => {
      fetchCount += 1;
      return {
        status: 200,
        title: 'Mock Page',
        body: `<html><body><h1>Hello</h1><p>Content for ${url}</p></body></html>`
      };
    }
  });

  const res1 = await tool.execute({
    jobId: 'res_1',
    urls: ['https://example.com/a'],
    maxRequests: 5,
    maxBytes: 10_000,
    timeoutMs: 2000,
    useAi: true
  });

  assert.equal(res1.status, 'partial'); // warning emitted for AI fallback
  assert.equal(res1.artifacts.length, 1);
  assert.equal(res1.metrics.requestsMade, 1);
  assert.equal(res1.metrics.aiFallbackUsed, true);
  assert.ok(res1.artifacts[0].extractedText.includes('Content for https://example.com/a'));

  // Second call hits cache
  now += 50;
  const res2 = await tool.execute({
    jobId: 'res_2',
    urls: ['https://example.com/a'],
    maxRequests: 5,
    maxBytes: 10_000,
    timeoutMs: 2000,
    useAi: false
  });
  assert.equal(fetchCount, 1);
  assert.equal(res2.metrics.cacheHits, 1);
  assert.equal(res2.status, 'ok');
});

test('ResearchTool enforces per-host rate limits and maxRequests', async () => {
  let now = 5000;
  const tool = new ResearchTool({
    nowFn: () => now,
    minIntervalPerHostMs: 500,
    fetcher: async () => ({ status: 200, body: '<p>ok</p>' })
  });

  const res = await tool.execute({
    jobId: 'res_rl',
    urls: ['https://host.test/1', 'https://host.test/2'],
    maxRequests: 5,
    maxBytes: 10_000,
    timeoutMs: 1000
  });

  assert.equal(res.artifacts.length, 1);
  assert.ok(res.warnings.some((w) => w.includes('Rate-limited')));
});
