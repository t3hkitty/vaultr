import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createProjectionLink,
  generateRcloneStartupSnippet,
  repointMovedEntry,
  syncProjectionView
} from '../dist/anyzip/index.js';

test('projection-links skips incomplete downloads, projects local/remote entries without copying, and prunes stale manifest entries', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultr-proj-'));
  const srcDir = path.join(tmpRoot, 'src');
  const viewDir = path.join(tmpRoot, 'view');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(viewDir, { recursive: true });

  const localBook = path.join(srcDir, 'pooh.epub');
  const remoteBook = path.join(srcDir, 'remote_cloud.epub');
  const partialDl = path.join(srcDir, 'downloading.crdownload');
  const unmanagedFile = path.join(viewDir, 'user_note.md');

  fs.writeFileSync(localBook, 'epub-bytes', 'utf8');
  fs.writeFileSync(remoteBook, 'remote-bytes', 'utf8');
  fs.writeFileSync(partialDl, 'partial', 'utf8');
  fs.writeFileSync(unmanagedFile, 'keep-me', 'utf8');

  const sync1 = syncProjectionView(viewDir, [
    { name: 'pooh.epub', targetPath: localBook },
    { name: 'remote_cloud.epub', targetPath: remoteBook, isRemoteTarget: true },
    { name: 'downloading.crdownload', targetPath: partialDl }
  ]);

  assert.equal(sync1.skipped.includes('downloading.crdownload'), true);
  assert.equal(sync1.projected.length, 2);
  const remoteRec = sync1.projected.find((p) => p.name === 'remote_cloud.epub');
  assert.notEqual(remoteRec?.strategy, 'hardlink');
  assert.equal(fs.existsSync(path.join(viewDir, '.vaultr-projection.yaml')), true);

  // Re-sync without remote_cloud.epub -> prunes stale link, leaves unmanagedFile and canonical source untouched
  const sync2 = syncProjectionView(viewDir, [{ name: 'pooh.epub', targetPath: localBook }]);
  assert.deepEqual(sync2.pruned, ['remote_cloud.epub']);
  assert.equal(fs.existsSync(unmanagedFile), true);
  assert.equal(fs.existsSync(remoteBook), true);

  // Repoint moved entry
  const movedBook = path.join(srcDir, 'pooh_moved.epub');
  fs.writeFileSync(movedBook, 'moved-bytes', 'utf8');
  const repointed = repointMovedEntry(viewDir, 'pooh.epub', movedBook, false);
  assert.equal(repointed.created, true);
  assert.equal(repointed.targetPath, movedBook);

  // Verify createProjectionLink skips .part and .tmp
  const tmpSkip = createProjectionLink(partialDl, path.join(viewDir, 'x.crdownload'));
  assert.equal(tmpSkip.skipped, true);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('generateRcloneStartupSnippet returns single-line A:\\ mount command', () => {
  const snippet = generateRcloneStartupSnippet('myremote', 'A:');
  assert.match(snippet.command, /^rclone mount myremote: A: --vfs-cache-mode writes/);
  assert.match(snippet.command, /127\.0\.0\.1:5572/);
});
