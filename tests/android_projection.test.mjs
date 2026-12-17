import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateAndroidWebDavSnippet,
  generateMagiskMountSnippet,
  parseProjectionYamlForAndroid
} from '../dist/anyzip/index.js';

test('generateAndroidWebDavSnippet outputs loopback-only 127.0.0.1:8080 command', () => {
  const res = generateAndroidWebDavSnippet('myremote', 8080);
  assert.match(res.command, /rclone serve webdav myremote: --addr 127\.0\.0\.1:8080/);
  assert.match(res.command, /--vfs-cache-mode writes/);
});

test('generateMagiskMountSnippet outputs valid sh script with --vfs-cache-mode writes', () => {
  const res = generateMagiskMountSnippet('myremote', '/data/local/tmp/vaultr_views');
  assert.match(res.script, /^#!\/system\/bin\/sh/);
  assert.match(res.script, /MOUNT_POINT="\/data\/local\/tmp\/vaultr_views"/);
  assert.match(res.script, /--vfs-cache-mode writes/);
});

test('parseProjectionYamlForAndroid parses managed entries and skips .tmp/.crdownload/.part', () => {
  const yaml = [
    '# Vaultr Projection Manifest',
    'entries:',
    '  - name=pooh.epub|linkPath=/data/local/tmp/view/pooh.epub|targetPath=/data/local/tmp/src/pooh.epub|isRemoteTarget=false|strategy=symlink',
    '  - name=dl.crdownload|linkPath=/data/local/tmp/view/dl.crdownload|targetPath=/data/local/tmp/src/dl.crdownload|isRemoteTarget=false|strategy=symlink',
    '  - name=chunk.part|linkPath=/data/local/tmp/view/chunk.part|targetPath=/data/local/tmp/src/chunk.part|isRemoteTarget=false|strategy=symlink',
    '  - name=temp.tmp|linkPath=/data/local/tmp/view/temp.tmp|targetPath=/data/local/tmp/src/temp.tmp|isRemoteTarget=false|strategy=symlink'
  ].join('\n');

  const parsed = parseProjectionYamlForAndroid(yaml);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].name, 'pooh.epub');
  assert.deepEqual(parsed.skippedIncomplete, ['dl.crdownload', 'chunk.part', 'temp.tmp']);
});
