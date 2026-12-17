import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AnyMDService } from '../dist/anymd/index.js';

test('AnyMDService performs atomic YAML write/patch, records audit receipts, and gates outside edits', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anymd-test-'));
  const filePath = path.join(tmpDir, 'note.anymd.yaml');
  const anymd = new AnyMDService({ serviceSignature: 'anymd-test/1.0' });

  const w1 = anymd.writeYamlAtomic(
    filePath,
    { title: 'Test Note', field3: 'alpha' },
    { runId: 'run_1', targetAddress: 'vaultr://m_vault/note.anymd.yaml' }
  );
  assert.equal(w1.status, 'ok');
  assert.equal(w1.receipt?.verified, true);
  assert.equal(anymd.getAuditLog().length, 1);

  // Simulate outside edit
  fs.writeFileSync(filePath, 'title: Hacked Outside\nfield3: beta\n', 'utf8');

  const blocked = anymd.patchYamlAtomic(
    filePath,
    { field3: 'gamma' },
    { runId: 'run_2', targetAddress: 'vaultr://m_vault/note.anymd.yaml' }
  );
  assert.equal(blocked.status, 'admin_approval_required');
  assert.equal(blocked.outsideEditDetected, true);

  const approved = anymd.patchYamlAtomic(
    filePath,
    { field3: 'gamma' },
    {
      runId: 'run_3',
      targetAddress: 'vaultr://m_vault/note.anymd.yaml',
      adminApprovalToken: 'ADMIN-OK'
    }
  );
  assert.equal(approved.status, 'ok');
  assert.equal(approved.receipt?.eventType, 'admin_approved');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AnyMDService interpolates YAML fields including field3 with strict/fallback rules and diffs CSVs', () => {
  const anymd = new AnyMDService();
  const out = anymd.interpolateYaml('id=${field3},missing=${nope}', { field3: 'val3' }, {
    strict: false,
    missingValue: 'N/A'
  });
  assert.equal(out, 'id=val3,missing=N/A');

  assert.throws(
    () => anymd.interpolateYaml('id=${missingKey}', {}, { strict: true }),
    /Missing YAML interpolation variable/
  );

  const csvDiff = anymd.diffCsv(
    'id,name\n1,Alice\n2,Bob\n',
    'id,name\n1,Alice2\n3,Charlie\n',
    'id'
  );
  assert.equal(csvDiff.added.length, 1);
  assert.equal(csvDiff.removed.length, 1);
  assert.equal(csvDiff.modified.length, 1);
  assert.deepEqual(csvDiff.modified[0].changedFields, ['name']);
});
