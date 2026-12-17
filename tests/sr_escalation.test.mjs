import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AnyMDService } from '../dist/anymd/index.js';
import { MappingManager } from '../dist/mapping/index.js';
import { DiffMicroextension } from '../dist/diff/index.js';
import {
  BLINKER_IDS,
  BlinkerSquad,
  CheesemasterScout,
  compile12FullPaths,
  MouserScout,
  SearchAndRescueCoordinator
} from '../dist/sr/index.js';

test('DiffMicroextension checks recents queue first and returns moved_too_fast without waking Healer', async () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd);

  diff.recordRecentOperation({
    jobId: 'job_move_99',
    targetAddress: 'vaultr://m_vault/old/book.yaml',
    newAddress: 'vaultr://m_vault/new/book.yaml',
    action: 'move',
    state: 'in_flight',
    timestamp: new Date().toISOString()
  });

  const res = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/old/book.yaml',
    targetNotFound: true,
    runId: 'run_check_1'
  });

  assert.equal(res.tier, 'moved_too_fast');
  assert.equal(res.healerWoken, false);
  assert.equal(res.resolvedAddress, 'vaultr://m_vault/new/book.yaml');
});

test('DiffMicroextension raises low_priority_flag when prior data is reachable vs waking Healer on vanished target', async () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd);

  const lowRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/soft_miss.yaml',
    priorDataReachable: true,
    runId: 'run_low'
  });
  assert.equal(lowRes.tier, 'low_priority_flag');
  assert.equal(lowRes.healerWoken, false);

  const wakeRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/vanished.yaml',
    vaultVanished: true,
    outsideModified: true,
    previousVersionTimestamp: '2026-12-16T11:00:00Z',
    runId: 'run_wake'
  });
  assert.equal(wakeRes.tier, 'healer_wakeup');
  assert.equal(wakeRes.healerWoken, true);
  assert.match(
    wakeRes.outsideEditReport ?? '',
    /^outside commit may have caused corruption\. date: 2026-12-16T11:00:00Z;/
  );
});

test('6 Blinkers test 12 full paths (2 exact coordinates per Blinker, one at a time)', async () => {
  const testedOrder = [];
  const squad = new BlinkerSquad(async (fullPath, blinkerId) => {
    testedOrder.push(`${blinkerId}:${fullPath}`);
    if (fullPath.includes('blinker_hit')) {
      return { status: 'found', evidence: 'Matched exact coordinate', confidence: 0.98 };
    }
    return { status: 'not_found', evidence: 'Missing', confidence: 0 };
  });

  const paths12 = Array.from({ length: 12 }, (_, i) =>
    i === 7 ? `M:\\vault\\blinker_hit_${i}.yaml` : `M:\\vault\\cand_${i}.yaml`
  );
  const assignments = squad.assignCoordinates(paths12);
  assert.equal(assignments.length, 6);
  assert.deepEqual(
    assignments.map((a) => a.blinkerId),
    [...BLINKER_IDS]
  );
  for (const a of assignments) {
    assert.equal(a.coordinates.length, 2);
  }

  const results = await squad.testAll(assignments);
  assert.equal(results.length, 12);
  const hit = results.find((r) => r.status === 'found');
  assert.equal(hit?.blinkerId, 'blinker-4');
  assert.equal(hit?.fullPath, 'M:\\vault\\blinker_hit_7.yaml');
});

test('Mouser scans same-folder sibling YAML clues and Cheesemaster reports adjacent-area leads to Mouser', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-mouser-'));
  const mainFolder = path.join(tmpDir, 'main');
  const adjacentFolder = path.join(tmpDir, 'adjacent');
  fs.mkdirSync(mainFolder, { recursive: true });
  fs.mkdirSync(adjacentFolder, { recursive: true });

  const missingTarget = path.join(mainFolder, 'lost_note.yaml');
  fs.writeFileSync(
    path.join(mainFolder, 'sibling_index.yaml'),
    'moved_to: adjacent/lost_note.yaml\n',
    'utf8'
  );
  const recoveredPath = path.join(adjacentFolder, 'lost_note.yaml');
  fs.writeFileSync(recoveredPath, 'title: Found by Cheesemaster\n', 'utf8');

  const anymd = new AnyMDService();
  const mapping = new MappingManager();
  const blinkers = new BlinkerSquad(async () => ({
    status: 'not_found',
    evidence: 'Not in primary 12',
    confidence: 0
  }));
  const cheesemaster = new CheesemasterScout();
  const mouser = new MouserScout(anymd, cheesemaster);
  const coordinator = new SearchAndRescueCoordinator(mapping, blinkers, mouser);

  const report = await coordinator.dispatch({
    missingTarget,
    adjacentAreas: [adjacentFolder]
  });

  assert.equal(report.candidatePaths.length, 12);
  assert.equal(report.mouserReport.siblingFindings.length, 1);
  assert.equal(report.mouserReport.siblingFindings[0].reason, 'pointer_change');
  assert.equal(report.mouserReport.cheesemasterReport?.reportedTo, 'mouser');
  assert.equal(report.mouserReport.cheesemasterReport?.leads.length, 1);
  assert.equal(report.recommendedRecoveryPath, recoveredPath);
  assert.equal(report.recommendedAction, 'vaultr_move');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('DiffMicroextension enforces recents TTL, maxEntries cap, clock-skew tolerance, and normalized path matching', async () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd, undefined, {
    maxEntries: 2,
    ttlMs: 10_000,
    clockSkewToleranceMs: 2_000
  });
  const nowMs = Date.parse('2026-12-16T12:00:00.000Z');

  // Stale entry (older than 10s TTL) and excessive future skew (> 2s) should be ignored
  diff.recordRecentOperation(
    {
      jobId: 'job_stale',
      targetAddress: 'M:\\Meow-Vault\\Stale.yaml',
      action: 'move',
      state: 'in_flight',
      timestamp: new Date(nowMs - 20_000).toISOString()
    },
    nowMs
  );
  diff.recordRecentOperation(
    {
      jobId: 'job_future_skew',
      targetAddress: 'M:\\Meow-Vault\\Future.yaml',
      action: 'move',
      state: 'in_flight',
      timestamp: new Date(nowMs + 10_000).toISOString()
    },
    nowMs
  );
  assert.equal(diff.getRecentsQueue(nowMs).length, 0);

  // Add 3 valid entries within TTL/skew; maxEntries: 2 keeps the 2 newest
  for (const [idx, name] of ['First.yaml', 'Second.yaml', 'Book.yaml'].entries()) {
    diff.recordRecentOperation(
      {
        jobId: `job_${idx}`,
        targetAddress: `M:\\Meow-Vault\\${name}`,
        newAddress: `M:\\Meow-Vault\\Archive\\${name}`,
        action: 'move',
        state: 'in_flight',
        timestamp: new Date(nowMs - (3 - idx) * 1000).toISOString()
      },
      nowMs
    );
  }
  const queue = diff.getRecentsQueue(nowMs);
  assert.equal(queue.length, 2);
  assert.equal(queue[0].jobId, 'job_1');
  assert.equal(queue[1].jobId, 'job_2');

  // Normalized path matching across slashes, casing, and trailing slash
  const res = await diff.evaluateMissingTarget({
    targetAddress: 'm:/meow-vault/book.yaml/',
    targetNotFound: true,
    nowMs,
    runId: 'run_norm_match'
  });
  assert.equal(res.tier, 'moved_too_fast');
  assert.equal(res.healerWoken, false);
  assert.equal(res.resolvedAddress, 'M:\\Meow-Vault\\Archive\\Book.yaml');
});

test('DiffMicroextension prevents moved_too_fast and low_priority_flag from masking vaultVanished or outsideModified, and forwards adjacentAreas', async () => {
  const anymd = new AnyMDService();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-diff-forward-'));
  const adjacentDir = path.join(tmpDir, 'adj');
  fs.mkdirSync(adjacentDir, { recursive: true });
  const recovered = path.join(adjacentDir, 'target.yaml');
  fs.writeFileSync(recovered, 'title: Found\n', 'utf8');

  const coordinator = new SearchAndRescueCoordinator(
    new MappingManager(),
    new BlinkerSquad(async () => ({ status: 'not_found', evidence: 'miss', confidence: 0 })),
    new MouserScout(anymd, new CheesemasterScout())
  );
  const diff = new DiffMicroextension(anymd, coordinator);
  const nowMs = Date.parse('2026-12-16T12:05:00.000Z');

  diff.recordRecentOperation(
    {
      jobId: 'job_completed_move',
      targetAddress: 'vaultr://m_vault/target.yaml',
      newAddress: 'vaultr://m_vault/moved/target.yaml',
      action: 'move',
      state: 'completed',
      timestamp: new Date(nowMs - 1000).toISOString()
    },
    nowMs
  );

  // vaultVanished must not be masked by moved_too_fast
  const vanishedRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/target.yaml',
    vaultVanished: true,
    nowMs,
    runId: 'run_vanished'
  });
  assert.equal(vanishedRes.tier, 'healer_wakeup');
  assert.equal(vanishedRes.healerWoken, true);

  // completed move + outsideModified must not return moved_too_fast
  const outsideMoveRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/target.yaml',
    outsideModified: true,
    previousVersionTimestamp: '2026-12-16T11:50:00Z',
    nowMs,
    runId: 'run_outside_move'
  });
  assert.equal(outsideMoveRes.tier, 'healer_wakeup');
  assert.equal(outsideMoveRes.recommendedAction, 'admin_alert');
  assert.ok(outsideMoveRes.outsideEditReport);

  // priorDataReachable + outsideModified must not return low_priority_flag
  const outsideReachableRes = await diff.evaluateMissingTarget({
    targetAddress: 'vaultr://m_vault/other.yaml',
    priorDataReachable: true,
    outsideModified: true,
    nowMs,
    runId: 'run_outside_reachable'
  });
  assert.equal(outsideReachableRes.tier, 'healer_wakeup');
  assert.ok(outsideReachableRes.outsideEditReport);

  // sr_dispatch forwards adjacentAreas and nowMs
  const srRes = await diff.evaluateMissingTarget({
    targetAddress: path.join(tmpDir, 'missing', 'target.yaml'),
    targetNotFound: true,
    runSearchAndRescue: true,
    adjacentAreas: [adjacentDir],
    nowMs,
    runId: 'run_sr_forward'
  });
  assert.equal(srRes.tier, 'sr_dispatch');
  assert.equal(srRes.healerWoken, true);
  assert.equal(srRes.srReport?.recommendedRecoveryPath, recovered);
  assert.equal(srRes.srReport?.recommendedAction, 'vaultr_move');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('compile12FullPaths normalizes slashes/casing/mounts before deduplication and guards empty/trailing-slash paths', () => {
  const mapping = new MappingManager();
  const compiled = compile12FullPaths('M:\\meow-vault\\note.yaml', mapping, [
    'M:\\meow-vault\\note.yaml',
    'm:/meow-vault/note.yaml/',
    'davjump:meow-vault/note.yaml',
    'DAVJUMP:meow-vault/note.yaml'
  ]);
  assert.equal(compiled.length, 12);
  const normalizedKeys = new Set(
    compiled.map((p) => p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
  );
  assert.equal(normalizedKeys.size, 12);

  const emptyCompiled = compile12FullPaths('', mapping);
  assert.equal(emptyCompiled.length, 12);
  assert.ok(emptyCompiled.some((p) => p.includes('target.yaml')));

  const trailingCompiled = compile12FullPaths('M:\\meow-vault\\', mapping);
  assert.equal(trailingCompiled.length, 12);
  assert.ok(trailingCompiled.every((p) => p.includes('meow-vault') || p.includes('target.yaml') || p.endsWith('meow-vault')));
});

test('BlinkerSquad enforces 12-path count, probeTimeoutMs, and per-probe error isolation in testAll', async () => {
  const squad = new BlinkerSquad(
    async (fullPath) => {
      if (fullPath.includes('cand_0')) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { status: 'found', evidence: 'Too slow', confidence: 0.9 };
      }
      if (fullPath.includes('cand_1')) {
        throw new Error('Mount I/O failure');
      }
      if (fullPath.includes('cand_2')) {
        return { status: 'found', evidence: 'Recovered', confidence: 0.96 };
      }
      return { status: 'not_found', evidence: 'Missing', confidence: 0 };
    },
    { probeTimeoutMs: 25 }
  );

  assert.throws(() => squad.assignCoordinates(['M:\\only\\one.yaml']), /requires exactly 12 full paths/);

  const paths12 = Array.from({ length: 12 }, (_, i) => `M:\\vault\\cand_${i}.yaml`);
  const assignments = squad.assignCoordinates(paths12);
  const results = await squad.testAll(assignments);

  assert.equal(results.length, 12);
  const timedOut = results.find((r) => r.fullPath.includes('cand_0'));
  const errored = results.find((r) => r.fullPath.includes('cand_1'));
  const found = results.find((r) => r.fullPath.includes('cand_2'));

  assert.equal(timedOut?.status, 'not_found');
  assert.match(timedOut?.evidence ?? '', /Probe failed: Probe timed out/);
  assert.equal(errored?.status, 'not_found');
  assert.match(errored?.evidence ?? '', /Probe failed: Mount I\/O failure/);
  assert.equal(found?.status, 'found');
  assert.equal(found?.confidence, 0.96);
});

test('CheesemasterScout scans 1-level sibling subtrees case-insensitively, isolates errors, and sorts leads deterministically', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-cheesemaster-'));
  const areaA = path.join(tmpDir, 'areaA');
  const nested = path.join(areaA, 'sub');
  fs.mkdirSync(nested, { recursive: true });
  const nestedMatch = path.join(nested, 'LOST_NOTE.YAML');
  fs.writeFileSync(nestedMatch, 'title: Nested\n', 'utf8');

  const scout = new CheesemasterScout();
  const report = await scout.sniffAreas(
    [path.join(tmpDir, 'nonexistent_mount'), areaA],
    path.join(tmpDir, 'main', 'lost_note.yaml')
  );

  assert.equal(report.reportedTo, 'mouser');
  assert.equal(report.leads.length, 1);
  assert.equal(report.leads[0].matchedPath, nestedMatch);
  assert.equal(report.leads[0].confidence, 0.85);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MouserScout guards false positives, emits frontmatter_shift/rename_clue, promotes pointer_change, and routes actions cleanly', async () => {
  const anymd = new AnyMDService();
  const nowMs = Date.parse('2026-12-16T12:10:00.000Z');
  const missingTarget = 'M:\\vault\\main\\lost_note.yaml';
  const blinkersMiss = new BlinkerSquad(async () => ({
    status: 'not_found',
    evidence: 'Miss',
    confidence: 0
  }));

  // 1. Routine edits / unrelated pointers / prose substring / stale mtime / oversized file -> admin_alert
  const falsePositiveMouser = new MouserScout(
    anymd,
    new CheesemasterScout(),
    async () => [
      {
        filePath: 'M:\\vault\\main\\unrelated_pointer.yaml',
        content: 'moved_to: archive/other_note.yaml\n',
        mtimeMs: nowMs - 1000
      },
      {
        filePath: 'M:\\vault\\main\\prose_note.md',
        content: 'This prose mentions lost_note.yaml in passing.\n',
        mtimeMs: nowMs - 1000
      },
      {
        filePath: 'M:\\vault\\main\\stale_sig.yaml',
        content: 'anymd_signature: external-tool-v1\n',
        mtimeMs: nowMs - 60 * 60_000
      }
    ],
    { recentEditWindowMs: 5 * 60_000, maxSiblingBytes: 1024 }
  );
  const falsePosCoord = new SearchAndRescueCoordinator(
    new MappingManager(),
    blinkersMiss,
    falsePositiveMouser
  );
  const alertReport = await falsePosCoord.dispatch({ missingTarget, nowMs });
  assert.equal(alertReport.mouserReport.siblingFindings.length, 0);
  assert.equal(alertReport.recommendedAction, 'admin_alert');

  // 2. Explicit rename_clue + frontmatter_shift without recovery path -> healer_fix, sorted deterministically
  const repairMouser = new MouserScout(anymd, new CheesemasterScout(), async () => [
    {
      filePath: 'M:\\vault\\main\\shift.yaml',
      content: 'previous_folder: old/lost_note.yaml\n',
      mtimeMs: nowMs - 1000
    },
    {
      filePath: 'M:\\vault\\main\\renamed.yaml',
      content: 'renamed_from: lost_note.yaml\n',
      mtimeMs: nowMs - 1000
    }
  ]);
  const repairCoord = new SearchAndRescueCoordinator(
    new MappingManager(),
    blinkersMiss,
    repairMouser
  );
  const healerReport = await repairCoord.dispatch({ missingTarget, nowMs });
  assert.equal(healerReport.mouserReport.siblingFindings.length, 2);
  assert.equal(healerReport.mouserReport.siblingFindings[0].reason, 'rename_clue');
  assert.equal(healerReport.mouserReport.siblingFindings[1].reason, 'frontmatter_shift');
  assert.equal(healerReport.recommendedAction, 'healer_fix');

  // 3. Verified pointer_change promotes resolvedTargetPath -> vaultr_move
  const pointerMouser = new MouserScout(anymd, new CheesemasterScout(), async () => [
    {
      filePath: 'M:\\vault\\main\\index.yaml',
      content: 'moved_to: archive/lost_note.yaml\n',
      mtimeMs: nowMs - 1000
    }
  ]);
  const pointerCoord = new SearchAndRescueCoordinator(
    new MappingManager(),
    blinkersMiss,
    pointerMouser
  );
  const moveReport = await pointerCoord.dispatch({ missingTarget, nowMs });
  assert.equal(moveReport.mouserReport.siblingFindings[0].resolvedTargetPath, 'archive/lost_note.yaml');
  assert.equal(moveReport.recommendedRecoveryPath, 'archive/lost_note.yaml');
  assert.equal(moveReport.recommendedAction, 'vaultr_move');
});
