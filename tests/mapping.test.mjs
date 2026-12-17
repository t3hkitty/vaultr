import test from 'node:test';
import assert from 'node:assert/strict';
import { MappingManager } from '../dist/mapping/index.js';

test('MappingManager assigns canonical addresses across C:\\, M:\\, Z:\\kittlib, and davjump:meow-vault', () => {
  const manager = new MappingManager();

  const mRes = manager.resolveCandidates('M:\\blueprints\\vaultr.md');
  assert.equal(mRes.ambiguous, false);
  assert.equal(mRes.recommended?.canonicalAddress, 'vaultr://m_vault/blueprints/vaultr.md');

  const zRes = manager.resolveCandidates('Z:\\kittlib\\books\\test.epub');
  assert.equal(zRes.ambiguous, false);
  assert.equal(zRes.recommended?.canonicalAddress, 'vaultr://z_kittlib/books/test.epub');

  const dRes = manager.resolveCandidates('davjump:meow-vault/notes/2026.md');
  assert.equal(dRes.ambiguous, false);
  assert.equal(dRes.recommended?.canonicalAddress, 'vaultr://davjump_meow/notes/2026.md');
});

test('MappingManager flags ambiguous relative paths without mutating filesystem', () => {
  const manager = new MappingManager();
  const res = manager.resolveCandidates('relative/unknown/file.md');
  assert.equal(res.ambiguous, true);
  assert.equal(res.recommended, undefined);
  assert.ok(res.candidates.length >= 4);
  assert.ok(res.candidates.every((c) => c.ambiguous === true));
});
