import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AnyMDService } from '../dist/anymd/index.js';
import { MappingManager } from '../dist/mapping/index.js';
import { DiffMicroextension } from '../dist/diff/index.js';
import { VaultrMoveTool } from '../dist/move/index.js';

test('VaultrMoveTool performs move-over-copy with full AnyMD blame and gates outside edits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultr-move-'));
  const srcPath = path.join(tmpDir, 'source.yaml');
  const dstPath = path.join(tmpDir, 'moved', 'dest.yaml');

  const anymd = new AnyMDService();
  const mapping = new MappingManager({
    volumes: [
      { id: 'tmp_vol', kind: 'local', root: tmpDir, priority: 95 }
    ]
  });
  const diff = new DiffMicroextension(anymd);
  const moveTool = new VaultrMoveTool(anymd, mapping, diff);

  const srcCanonical = mapping.resolveCandidates(srcPath).recommended.canonicalAddress;
  anymd.writeYamlAtomic(
    srcPath,
    { title: 'Movable' },
    { runId: 'run_init', targetAddress: srcCanonical }
  );

  // Outside edit blocks move until admin approval
  fs.writeFileSync(srcPath, 'title: OutsideModified\n', 'utf8');
  const blocked = await moveTool.move({
    source: srcPath,
    destination: dstPath,
    runId: 'run_move_1'
  });
  assert.equal(blocked.status, 'admin_approval_required');
  assert.equal(blocked.blame.outsideEditDetected, true);
  assert.equal(blocked.blame.priorRuns.length, 1);

  // Approved move succeeds with move-over-copy semantics
  const moved = await moveTool.move({
    source: srcPath,
    destination: dstPath,
    runId: 'run_move_2',
    adminApprovalToken: 'ADMIN-OK'
  });
  assert.equal(moved.status, 'moved');
  assert.equal(moved.mode, 'local_rename');
  assert.equal(fs.existsSync(srcPath), false);
  assert.equal(fs.existsSync(dstPath), true);
  assert.equal(moved.receipt?.eventType, 'move');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
