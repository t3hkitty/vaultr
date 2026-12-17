import test from 'node:test';
import assert from 'node:assert/strict';
import { AnyMDService } from '../dist/anymd/index.js';
import { DiffMicroextension } from '../dist/diff/index.js';

test('DiffMicroextension self-heals unambiguous drift and emits healed_drift audit entry', () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd);

  const snapshot = diff.captureSnapshot('vaultr://m_vault/item.yaml', {
    title: 'Original',
    field3: 'v1'
  });

  let healedData = null;
  const res = diff.verifyPostWrite({
    snapshot,
    expectedPatch: { title: 'Updated' },
    actualPost: { title: 'Updated', field3: 'shifted_val' },
    actualTargetAddress: 'vaultr://m_vault/item.yaml',
    runId: 'run_heal_1',
    secondPassWrite: (corrected) => {
      healedData = corrected;
    }
  });

  assert.equal(res.status, 'healed_drift');
  assert.equal(res.healedReceipt?.eventType, 'healed_drift');
  assert.equal(healedData?.field3, 'v1');
  assert.equal(healedData?.title, 'Updated');
  assert.equal(anymd.getAuditLog().some((r) => r.eventType === 'healed_drift'), true);
});

test('DiffMicroextension escalates address drift to AdminAlert and formats outside-edit report verbatim', () => {
  const anymd = new AnyMDService();
  const diff = new DiffMicroextension(anymd);

  const snapshot = diff.captureSnapshot('vaultr://m_vault/a.yaml', { title: 'A' });
  const alertRes = diff.verifyPostWrite({
    snapshot,
    expectedPatch: { title: 'B' },
    actualPost: { title: 'B' },
    actualTargetAddress: 'vaultr://c_drive/a.yaml',
    runId: 'run_drift'
  });
  assert.equal(alertRes.status, 'admin_alert');
  assert.ok(alertRes.alert?.choices.includes('restore_snapshot'));

  const outsideRes = diff.verifyPostWrite({
    snapshot,
    expectedPatch: { title: 'B' },
    actualPost: { title: 'X' },
    actualTargetAddress: 'vaultr://m_vault/a.yaml',
    outsideModified: true,
    previousVersionTimestamp: '2026-12-16T10:00:00Z',
    impactSummary: 'title overwritten',
    runId: 'run_outside'
  });

  assert.equal(outsideRes.status, 'outside_edit_detected');
  assert.match(
    outsideRes.outsideEditReport ?? '',
    /^outside commit may have caused corruption\. date: 2026-12-16T10:00:00Z; diff info: .+; impact: title overwritten; suggested fix: restore previous iteration$/
  );
});
