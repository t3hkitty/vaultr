import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ProjectionRootEntry {
  id: string;
  path: string;
  isRemote?: boolean;
  role: 'downloads' | 'vault' | 'remote' | 'view';
}

export interface ProjectionConfig {
  viewRoot: string;
  downloadsRoot: string;
  roots: ProjectionRootEntry[];
  ignoreIncompleteExtensions: string[];
}

export type ProjectionLinkStrategy = 'junction' | 'symlink' | 'hardlink' | 'url-shortcut';

export interface ProjectionLinkResult {
  linkPath: string;
  targetPath: string;
  strategy: ProjectionLinkStrategy;
  skipped?: boolean;
  created: boolean;
}

export interface ProjectionEntryInput {
  name: string;
  targetPath: string;
  isRemoteTarget?: boolean;
}

export interface ProjectionManifestRecord {
  name: string;
  linkPath: string;
  targetPath: string;
  isRemoteTarget: boolean;
  strategy: ProjectionLinkStrategy;
}

const DEFAULT_INCOMPLETE_EXTS = ['.tmp', '.crdownload', '.part'];
const PROJECTION_MANIFEST_FILE = '.vaultr-projection.yaml';

export function getDefaultProjectionConfig(): ProjectionConfig {
  const home = os.homedir();
  const viewRoot = fs.existsSync('A:\\') ? 'A:\\' : path.join(home, 'VaultrViews');
  return {
    viewRoot,
    downloadsRoot: path.join(home, 'Downloads'),
    roots: [],
    ignoreIncompleteExtensions: [...DEFAULT_INCOMPLETE_EXTS]
  };
}

function isSameVolume(a: string, b: string): boolean {
  const rootA = path.parse(path.resolve(a)).root.toLowerCase();
  const rootB = path.parse(path.resolve(b)).root.toLowerCase();
  return rootA === rootB;
}

function writeUrlShortcut(linkPath: string, targetPath: string): string {
  const shortcutPath = linkPath.toLowerCase().endsWith('.url') ? linkPath : `${linkPath}.url`;
  const normalized = path.resolve(targetPath).replace(/\\/g, '/');
  const fileUri = normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
  const content = `[InternetShortcut]\r\nURL=${fileUri}\r\n`;
  fs.writeFileSync(shortcutPath, content, 'utf8');
  return shortcutPath;
}

export function createProjectionLink(
  targetPath: string,
  linkPath: string,
  options?: { isRemoteTarget?: boolean; ignoreIncomplete?: boolean; ignoreExtensions?: string[] }
): ProjectionLinkResult {
  const ignoreExts = (options?.ignoreExtensions ?? DEFAULT_INCOMPLETE_EXTS).map((e) =>
    e.toLowerCase()
  );
  if (options?.ignoreIncomplete !== false) {
    const lowerTarget = targetPath.toLowerCase();
    if (ignoreExts.some((ext) => lowerTarget.endsWith(ext))) {
      return { linkPath, targetPath, strategy: 'symlink', skipped: true, created: false };
    }
  }

  if (!fs.existsSync(targetPath)) {
    return { linkPath, targetPath, strategy: 'symlink', skipped: true, created: false };
  }

  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (fs.existsSync(linkPath)) {
    fs.rmSync(linkPath, { recursive: true, force: true });
  }

  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    try {
      fs.symlinkSync(targetPath, linkPath, 'junction');
      return { linkPath, targetPath, strategy: 'junction', created: true };
    } catch {
      const shortcutPath = writeUrlShortcut(linkPath, targetPath);
      return { linkPath: shortcutPath, targetPath, strategy: 'url-shortcut', created: true };
    }
  }

  try {
    fs.symlinkSync(targetPath, linkPath, 'file');
    return { linkPath, targetPath, strategy: 'symlink', created: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      (code === 'EPERM' || code === 'EACCES') &&
      options?.isRemoteTarget !== true &&
      isSameVolume(targetPath, linkPath)
    ) {
      try {
        fs.linkSync(targetPath, linkPath);
        return { linkPath, targetPath, strategy: 'hardlink', created: true };
      } catch {
        // Fall through to .url shortcut
      }
    }
    const shortcutPath = writeUrlShortcut(linkPath, targetPath);
    return { linkPath: shortcutPath, targetPath, strategy: 'url-shortcut', created: true };
  }
}

function parseProjectionManifest(manifestPath: string): ProjectionManifestRecord[] {
  if (!fs.existsSync(manifestPath)) return [];
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const records: ProjectionManifestRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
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
    if (parts.name && parts.linkPath && parts.targetPath) {
      records.push({
        name: parts.name,
        linkPath: parts.linkPath,
        targetPath: parts.targetPath,
        isRemoteTarget: parts.isRemoteTarget === 'true',
        strategy: (parts.strategy as ProjectionLinkStrategy) || 'symlink'
      });
    }
  }
  return records;
}

function writeProjectionManifest(manifestPath: string, records: ProjectionManifestRecord[]): void {
  const lines = [
    '# Vaultr Projection Manifest (managed links only)',
    'entries:',
    ...records.map(
      (r) =>
        `  - name=${r.name}|linkPath=${r.linkPath}|targetPath=${r.targetPath}|isRemoteTarget=${r.isRemoteTarget}|strategy=${r.strategy}`
    ),
    ''
  ];
  fs.writeFileSync(manifestPath, lines.join('\n'), 'utf8');
}

export function syncProjectionView(
  viewDir: string,
  entries: ProjectionEntryInput[]
): { projected: ProjectionManifestRecord[]; pruned: string[]; skipped: string[] } {
  fs.mkdirSync(viewDir, { recursive: true });
  const manifestPath = path.join(viewDir, PROJECTION_MANIFEST_FILE);
  const previous = parseProjectionManifest(manifestPath);

  const projected: ProjectionManifestRecord[] = [];
  const skipped: string[] = [];
  const activeLinkPaths = new Set<string>();

  for (const entry of entries) {
    const desiredLink = path.join(viewDir, entry.name);
    const res = createProjectionLink(entry.targetPath, desiredLink, {
      isRemoteTarget: entry.isRemoteTarget
    });
    if (res.skipped || !res.created) {
      skipped.push(entry.name);
      continue;
    }
    activeLinkPaths.add(res.linkPath);
    projected.push({
      name: entry.name,
      linkPath: res.linkPath,
      targetPath: res.targetPath,
      isRemoteTarget: Boolean(entry.isRemoteTarget),
      strategy: res.strategy
    });
  }

  const pruned: string[] = [];
  for (const prev of previous) {
    if (!activeLinkPaths.has(prev.linkPath) && fs.existsSync(prev.linkPath)) {
      fs.rmSync(prev.linkPath, { recursive: true, force: true });
      pruned.push(prev.name);
    }
  }

  writeProjectionManifest(manifestPath, projected);
  return { projected, pruned, skipped };
}

export function repointMovedEntry(
  viewDir: string,
  entryName: string,
  newTargetPath: string,
  isRemoteTarget?: boolean
): ProjectionLinkResult {
  const manifestPath = path.join(viewDir, PROJECTION_MANIFEST_FILE);
  const previous = parseProjectionManifest(manifestPath);
  const oldRecord = previous.find((r) => r.name === entryName);
  if (oldRecord && fs.existsSync(oldRecord.linkPath)) {
    fs.rmSync(oldRecord.linkPath, { recursive: true, force: true });
  }

  const desiredLink = path.join(viewDir, entryName);
  const res = createProjectionLink(newTargetPath, desiredLink, { isRemoteTarget });
  const updated = previous.filter((r) => r.name !== entryName);
  if (res.created) {
    updated.push({
      name: entryName,
      linkPath: res.linkPath,
      targetPath: res.targetPath,
      isRemoteTarget: Boolean(isRemoteTarget),
      strategy: res.strategy
    });
  }
  writeProjectionManifest(manifestPath, updated);
  return res;
}

export function generateRcloneStartupSnippet(
  remoteName: string,
  mountLetter = 'A:'
): { command: string; notes: string } {
  const cleanRemote = remoteName.replace(/:+$/, '');
  const command = `rclone mount ${cleanRemote}: ${mountLetter} --vfs-cache-mode writes --rc-addr 127.0.0.1:5572 --dir-cache-time 30s`;
  const notes = `Mounts "${cleanRemote}:" on ${mountLetter} with VFS write-caching and loopback-only RC (127.0.0.1:5572).`;
  return { command, notes };
}
