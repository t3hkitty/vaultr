import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AnyMDService } from '../dist/anymd/index.js';
import { MappingManager } from '../dist/mapping/index.js';
import { DiffMicroextension } from '../dist/diff/index.js';
import {
  BlinkerSquad,
  CheesemasterScout,
  compile12FullPathsWithMeta,
  MouserScout,
  SearchAndRescueCoordinator
} from '../dist/sr/index.js';
import createVaultrExtension from '../dist/index.js';

test('Case-insensitive VAULTR:// and DAVJUMP: prefix normalization across diff, sr, and BlinkerSquad.defaultProbe', async () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd);
  const nowMs = Date.parse('2026-12-16T15:00:00.000Z');

  diff.recordRecentOperation(
    {
      jobId: 'job_upper_vaultr',
      targetAddress: 'VAULTR://m_vault//sub//book.yaml',
      newAddress: 'vaultr://m_vault/sub/moved_book.yaml',
      action: 'move',
      state: 'in_flight',
      timestamp: new Date(nowMs - 1000).toISOString()
    },
    nowMs
  );

  const matchRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/sub/book.yaml',
    targetNotFound: true,
    nowMs,
    runId: 'run_upper_vaultr'
  });
  assert.equal(matchRes.tier, 'moved_too_fast');
  assert.equal(matchRes.resolvedAddress, 'vaultr://m_vault/sub/moved_book.yaml');

  const mapping = new MappingManager();
  const compiled = compile12FullPathsWithMeta('M:\\meow-vault\\note.yaml', mapping, [
    'VAULTR://m_vault//note.yaml',
    'vaultr://m_vault/note.yaml',
    'DAVJUMP:meow-vault/note.yaml',
    'davjump:meow-vault/note.yaml'
  ]);
  assert.equal(compiled.paths.length, 12);
  const vaultrHits = compiled.paths.filter(
    (p) =>
      p.toLowerCase().startsWith('vaultr://') &&
      p.toLowerCase().slice('vaultr://'.length).replace(/\/{2,}/g, '/') === 'm_vault/note.yaml'
  );
  const davHits = compiled.paths.filter((p) => p.toLowerCase() === 'davjump:meow-vault/note.yaml');
  assert.equal(vaultrHits.length, 1);
  assert.equal(davHits.length, 1);

  const defaultSquad = new BlinkerSquad();
  const remotePaths = Array.from({ length: 12 }, (_, i) =>
    i % 2 === 0 ? `VAULTR://m_vault/item_${i}.yaml` : `DAVJUMP:meow-vault/item_${i}.yaml`
  );
  const assignments = defaultSquad.assignCoordinates(remotePaths);
  const results = await defaultSquad.testAll(assignments);
  assert.equal(results.length, 12);
  for (const r of results) {
    assert.equal(r.status, 'not_found');
    assert.equal(r.confidence, 0.1);
    assert.match(r.evidence, /Remote\/canonical coordinate requires live rclone/);
  }
});

test('DiffMicroextension evicts overflow recents entries in ascending timestamp order regardless of insertion order', () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd, undefined, {
    maxEntries: 2,
    ttlMs: 30_000,
    clockSkewToleranceMs: 5_000
  });
  const nowMs = Date.parse('2026-12-16T15:05:00.000Z');

  diff.recordRecentOperation(
    {
      jobId: 'job_mid',
      targetAddress: 'M:\\vault\\mid.yaml',
      action: 'write',
      state: 'completed',
      timestamp: new Date(nowMs - 2_000).toISOString()
    },
    nowMs
  );
  diff.recordRecentOperation(
    {
      jobId: 'job_oldest',
      targetAddress: 'M:\\vault\\oldest.yaml',
      action: 'write',
      state: 'completed',
      timestamp: new Date(nowMs - 5_000).toISOString()
    },
    nowMs
  );
  diff.recordRecentOperation(
    {
      jobId: 'job_newest',
      targetAddress: 'M:\\vault\\newest.yaml',
      action: 'write',
      state: 'completed',
      timestamp: new Date(nowMs - 1_000).toISOString()
    },
    nowMs
  );

  const queue = diff.getRecentsQueue(nowMs);
  assert.equal(queue.length, 2);
  assert.deepEqual(
    queue.map((e) => e.jobId),
    ['job_mid', 'job_newest']
  );
});

test('DiffMicroextension escalation guards: in_flight + outsideModified, omitted flags -> low_priority_flag, and missing srCoordinator warning', async () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd);
  const nowMs = Date.parse('2026-12-16T15:10:00.000Z');

  diff.recordRecentOperation(
    {
      jobId: 'job_inflight',
      targetAddress: 'vaultr://m_vault/race.yaml',
      newAddress: 'vaultr://m_vault/moved/race.yaml',
      action: 'move',
      state: 'in_flight',
      timestamp: new Date(nowMs - 500).toISOString()
    },
    nowMs
  );

  // in_flight must NOT mask outsideModified: true
  const outsideRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/race.yaml',
    outsideModified: true,
    previousVersionTimestamp: '2026-12-16T15:00:00Z',
    nowMs,
    runId: 'run_inflight_outside'
  });
  assert.equal(outsideRes.tier, 'healer_wakeup');
  assert.equal(outsideRes.healerWoken, true);
  assert.equal(outsideRes.recommendedAction, 'admin_alert');
  assert.ok(outsideRes.outsideEditReport);

  // Omitting all failure flags returns explicit low_priority_flag fallback
  const omittedRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/no_flags.yaml',
    nowMs,
    runId: 'run_no_flags'
  });
  assert.equal(omittedRes.tier, 'low_priority_flag');
  assert.equal(omittedRes.healerWoken, false);
  assert.equal(omittedRes.recommendedAction, 'low_priority_review');

  // runSearchAndRescue: true without srCoordinator surfaces warnings
  const noSrRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/no_sr.yaml',
    targetNotFound: true,
    runSearchAndRescue: true,
    nowMs,
    runId: 'run_no_sr'
  });
  assert.equal(noSrRes.tier, 'healer_wakeup');
  assert.equal(noSrRes.healerWoken, true);
  assert.ok(Array.isArray(noSrRes.warnings) && noSrRes.warnings.length > 0);
  assert.match(noSrRes.warnings[0], /no SearchAndRescueCoordinator is configured/);
});

test('S&R: truncatedCandidateCount, AbortSignal timeout propagation, CheesemasterOptions, MouserOptions, and lone frontmatter_shift routing', async () => {
  const anymd = new AnyMDService();
  const mapping = new MappingManager();
  const extra15 = Array.from({ length: 15 }, (_, i) => `M:\\vault\\extra_${i}.yaml`);

  const compiled = compile12FullPathsWithMeta('M:\\vault\\missing.yaml', mapping, extra15);
  assert.equal(compiled.paths.length, 12);
  assert.ok(compiled.truncatedCount >= 3);

  // BlinkerSquad AbortSignal propagation on timeout
  let signalAborted = false;
  const abortSquad = new BlinkerSquad(
    async (fullPath, _blinkerId, signal) => {
      if (fullPath.includes('extra_0')) {
        await new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            signalAborted = true;
            resolve();
          });
          setTimeout(resolve, 200);
        });
      }
      return { status: 'not_found', evidence: 'Miss', confidence: 0 };
    },
    { probeTimeoutMs: 20 }
  );

  // CheesemasterOptions: resolveVolumeId + maxEntriesPerArea
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-m2-cheese-'));
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(tmpDir, `filler_${i}.yaml`), 'k: v\n', 'utf8');
  }
  const cheesemaster = new CheesemasterScout(undefined, {
    scanTimeoutMs: 2_000,
    maxEntriesPerArea: 2,
    resolveVolumeId: () => 'custom_vol'
  });
  const cheeseReport = await cheesemaster.sniffAreas([tmpDir], 'M:\\vault\\filler_4.yaml');
  assert.equal(cheeseReport.leads.length, 0);

  const cheesemasterHit = new CheesemasterScout(undefined, {
    resolveVolumeId: () => 'custom_vol'
  });
  const hitReport = await cheesemasterHit.sniffAreas([tmpDir], 'M:\\vault\\filler_0.yaml');
  assert.equal(hitReport.leads.length, 1);
  assert.equal(hitReport.leads[0].volumeId, 'custom_vol');
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // MouserOptions: clockSkewToleranceMs, previous_path exact basename, lone frontmatter_shift (0.75) -> healer_fix
  const nowMs = Date.parse('2026-12-16T15:15:00.000Z');
  const mouser = new MouserScout(
    anymd,
    cheesemaster,
    async () => [
      {
        filePath: 'M:\\vault\\main\\suffix_collision.yaml',
        content: 'moved_to: archive/other.yaml\nprevious_path: old/other_missing.yaml\n',
        mtimeMs: nowMs - 1000
      },
      {
        filePath: 'M:\\vault\\main\\shift_only.yaml',
        content: 'previous_folder: archive/missing.yaml\n',
        mtimeMs: nowMs - 1000
      }
    ],
    { clockSkewToleranceMs: 1_000, probeTimeoutMs: 500 }
  );

  const coord = new SearchAndRescueCoordinator(mapping, abortSquad, mouser);
  const report = await coord.dispatch({
    missingTarget: 'M:\\vault\\main\\missing.yaml',
    extraCandidates: extra15,
    nowMs
  });

  assert.equal(signalAborted, true);
  assert.ok((report.truncatedCandidateCount ?? 0) >= 3);
  assert.equal(report.mouserReport.siblingFindings.length, 1);
  assert.equal(report.mouserReport.siblingFindings[0].reason, 'frontmatter_shift');
  assert.equal(report.mouserReport.siblingFindings[0].confidence, 0.75);
  assert.equal(report.recommendedAction, 'healer_fix');
});

test('VaultrExtension enable()/disable() wires init()/destroy() for DiffMicroextension and SearchAndRescueCoordinator', () => {
  const logs = [];
  const ext = createVaultrExtension({
    log: (entry) => logs.push(entry)
  });

  assert.equal(ext.getDiffExtension(), null);
  assert.equal(ext.getSearchAndRescueCoordinator(), null);

  ext.enable('sidebar-tool');
  assert.ok(ext.getDiffExtension() !== null);
  assert.ok(ext.getSearchAndRescueCoordinator() !== null);
  assert.equal(ext.getState().enabled, true);

  ext.disable();
  assert.equal(ext.getDiffExtension(), null);
  assert.equal(ext.getSearchAndRescueCoordinator(), null);
  assert.equal(ext.getState().enabled, false);
});
