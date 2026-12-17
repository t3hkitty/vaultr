import type { ProjectionLinkStrategy, ProjectionManifestRecord } from './projection-links.js';

const DEFAULT_INCOMPLETE_EXTS = ['.tmp', '.crdownload', '.part'];

export function generateAndroidWebDavSnippet(
  remoteName: string,
  port = 8080
): { command: string; notes: string } {
  const cleanRemote = remoteName.replace(/:+$/, '');
  const command = `rclone serve webdav ${cleanRemote}: --addr 127.0.0.1:${port} --vfs-cache-mode writes`;
  const notes = `Loopback-only WebDAV server for non-root Android (Termux / Round Sync) on 127.0.0.1:${port}.`;
  return { command, notes };
}

export function generateMagiskMountSnippet(
  remoteName: string,
  mountPoint: string
): { script: string; notes: string } {
  const cleanRemote = remoteName.replace(/:+$/, '');
  const script = [
    '#!/system/bin/sh',
    `MOUNT_POINT="${mountPoint}"`,
    'mkdir -p "$MOUNT_POINT"',
    `rclone mount ${cleanRemote}: "$MOUNT_POINT" --vfs-cache-mode writes --rc-addr 127.0.0.1:5572 --daemon`,
    ''
  ].join('\n');
  const notes = `Magisk service.d boot mount for "${cleanRemote}:" into app-private ext4/f2fs path "${mountPoint}".`;
  return { script, notes };
}

export function parseProjectionYamlForAndroid(
  yamlContent: string,
  ignoreIncompleteExtensions: string[] = DEFAULT_INCOMPLETE_EXTS
): { entries: ProjectionManifestRecord[]; skippedIncomplete: string[] } {
  const ignoreExts = ignoreIncompleteExtensions.map((e) => e.toLowerCase());
  const entries: ProjectionManifestRecord[] = [];
  const skippedIncomplete: string[] = [];

  for (const rawLine of yamlContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('- ')) continue;
    const parts = Object.fromEntries(
      trimmed
        .slice(2)
        .split('|')
        .map((kv) => {
          const idx = kv.indexOf('=');
          return idx === -1
            ? [kv.trim(), '']
            : [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
        })
    );
    if (!parts.name || !parts.linkPath || !parts.targetPath) continue;

    const lowerTarget = parts.targetPath.toLowerCase();
    const lowerName = parts.name.toLowerCase();
    if (ignoreExts.some((ext) => lowerTarget.endsWith(ext) || lowerName.endsWith(ext))) {
      skippedIncomplete.push(parts.name);
      continue;
    }

    entries.push({
      name: parts.name,
      linkPath: parts.linkPath,
      targetPath: parts.targetPath,
      isRemoteTarget: parts.isRemoteTarget === 'true',
      strategy: (parts.strategy as ProjectionLinkStrategy) || 'symlink'
    });
  }

  return { entries, skippedIncomplete };
}
