import fs from 'node:fs';
import path from 'node:path';
import type {
  BlinkerAssignment,
  BlinkerCoordinateResult,
  BlinkerId,
  BlinkerSquadOptions,
  CheesemasterAreaLead,
  CheesemasterOptions,
  CheesemasterReport,
  MouserOptions,
  MouserReport,
  MouserSiblingFinding,
  SearchAndRescueReport
} from '../contracts.js';
import type { AnyMDService } from '../anymd/index.js';
import type { MappingManager } from '../mapping/index.js';

export const BLINKER_IDS: readonly BlinkerId[] = [
  'blinker-1',
  'blinker-2',
  'blinker-3',
  'blinker-4',
  'blinker-5',
  'blinker-6'
];

export type CoordinateProbe = (
  fullPath: string,
  blinkerId: BlinkerId,
  signal?: AbortSignal
) => Promise<{ status: 'found' | 'not_found' | 'mismatch'; evidence: string; confidence: number }>;

export type AreaSniffer = (
  areaPath: string,
  missingTarget: string
) => Promise<CheesemasterAreaLead[]>;

export interface FolderEntry {
  filePath: string;
  content: string;
  mtimeMs?: number;
}

export type SiblingFolderReader = (folderPath: string) => Promise<FolderEntry[]>;

function normalizeCoordinateKey(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const collapsed = /^vaultr:\/\//i.test(trimmed)
    ? `vaultr://${trimmed.slice('vaultr://'.length).replace(/\/{2,}/g, '/')}`
    : trimmed.replace(/\/{2,}/g, '/');

  const lower = collapsed.toLowerCase();
  if (/^[a-z]:\//.test(lower) || lower.startsWith('vaultr://') || lower.startsWith('davjump:')) {
    return lower;
  }
  return collapsed;
}

export function compile12FullPathsWithMeta(
  missingPath: string,
  mapping: MappingManager,
  extraCandidates: string[] = []
): { paths: string[]; truncatedCount: number; totalUniqueCount: number } {
  const seenKeys = new Set<string>();
  const ordered: string[] = [];

  const addCandidate = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = normalizeCoordinateKey(trimmed);
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    ordered.push(trimmed);
  };

  for (const c of extraCandidates) {
    addCandidate(c);
  }

  const res = mapping.resolveCandidates(missingPath);
  for (const c of res.candidates) {
    addCandidate(c.canonicalAddress);
  }

  const cleanedMissing = missingPath.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
  const rawBase = cleanedMissing ? path.posix.basename(cleanedMissing) : '';
  const baseName = !rawBase || rawBase === '.' || rawBase === '/' ? 'target.yaml' : rawBase;
  const fallbackTemplates = [
    `C:\\Scripts\\vaultr\\${baseName}`,
    `M:\\meow-vault\\${baseName}`,
    `M:\\meow-vault\\archive\\${baseName}`,
    `Z:\\kittlib\\${baseName}`,
    `Z:\\kittlib\\quarantine\\${baseName}`,
    `davjump:meow-vault/${baseName}`,
    `davjump:meow-vault/archive/${baseName}`,
    `C:\\temp_convert\\${baseName}`,
    `M:\\meow-vault\\blueprints\\${baseName}`,
    `Z:\\kittlib\\staging\\${baseName}`,
    `davjump:meow-vault/staging/${baseName}`,
    `C:\\Scripts\\anymd\\${baseName}`
  ];

  for (const tpl of fallbackTemplates) {
    if (ordered.length >= 12) break;
    addCandidate(tpl);
  }

  const totalUniqueCount = ordered.length;
  return {
    paths: ordered.slice(0, 12),
    truncatedCount: Math.max(0, totalUniqueCount - 12),
    totalUniqueCount
  };
}

/**
 * Compiles 12 unique full candidate paths across local and remote/mount targets.
 */
export function compile12FullPaths(
  missingPath: string,
  mapping: MappingManager,
  extraCandidates: string[] = []
): string[] {
  return compile12FullPathsWithMeta(missingPath, mapping, extraCandidates).paths;
}

/**
 * BlinkerSquad:
 * Assigns 2 exact full coordinates to each of the 6 Blinkers (blinker-1..blinker-6).
 * Each Blinker tests its assigned full coordinates one at a time (no segmented path-walking).
 */
export class BlinkerSquad {
  private readonly probe: CoordinateProbe;
  private readonly probeTimeoutMs: number;

  constructor(probe?: CoordinateProbe, options?: BlinkerSquadOptions) {
    this.probe = probe ?? BlinkerSquad.defaultProbe;
    this.probeTimeoutMs = Math.max(1, options?.probeTimeoutMs ?? 3_000);
  }

  private static async defaultProbe(
    fullPath: string,
    _blinkerId?: BlinkerId,
    signal?: AbortSignal
  ): Promise<{ status: 'found' | 'not_found' | 'mismatch'; evidence: string; confidence: number }> {
    if (signal?.aborted) {
      return { status: 'not_found', evidence: 'Probe aborted before execution', confidence: 0 };
    }
    const isRemote = /^(davjump:|vaultr:\/\/)/i.test(fullPath);
    if (isRemote) {
      return {
        status: 'not_found',
        evidence: 'Remote/canonical coordinate requires live rclone or volume mount probe',
        confidence: 0.1
      };
    }
    try {
      await fs.promises.access(fullPath);
      if (signal?.aborted) {
        return { status: 'not_found', evidence: 'Probe aborted after access', confidence: 0 };
      }
      return { status: 'found', evidence: `Exact local coordinate exists: ${fullPath}`, confidence: 0.95 };
    } catch {
      return { status: 'not_found', evidence: `Coordinate not found: ${fullPath}`, confidence: 0.0 };
    }
  }

  private async probeWithTimeout(
    fullPath: string,
    blinkerId: BlinkerId
  ): Promise<{ status: 'found' | 'not_found' | 'mismatch'; evidence: string; confidence: number }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      return await Promise.race([
        this.probe(fullPath, blinkerId, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Probe timed out after ${this.probeTimeoutMs}ms`));
          }, this.probeTimeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  public assignCoordinates(paths12: string[]): BlinkerAssignment[] {
    if (paths12.length !== 12) {
      throw new Error(`BlinkerSquad requires exactly 12 full paths, got ${paths12.length}`);
    }
    return BLINKER_IDS.map((blinkerId, idx) => ({
      blinkerId,
      coordinates: [paths12[idx * 2], paths12[idx * 2 + 1]]
    }));
  }

  public async testAll(assignments: BlinkerAssignment[]): Promise<BlinkerCoordinateResult[]> {
    const settled = await Promise.allSettled(
      assignments.map(async (assignment) => {
        const results: BlinkerCoordinateResult[] = [];
        // Each Blinker tests its 2 assigned full coordinates one at a time
        for (const fullPath of assignment.coordinates) {
          try {
            const outcome = await this.probeWithTimeout(fullPath, assignment.blinkerId);
            results.push({
              blinkerId: assignment.blinkerId,
              fullPath,
              status: outcome.status,
              evidence: outcome.evidence,
              confidence: outcome.confidence,
              testedAt: new Date().toISOString()
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            results.push({
              blinkerId: assignment.blinkerId,
              fullPath,
              status: 'not_found',
              evidence: `Probe failed: ${message}`,
              confidence: 0,
              testedAt: new Date().toISOString()
            });
          }
        }
        return results;
      })
    );

    const flat: BlinkerCoordinateResult[] = [];
    for (const entry of settled) {
      if (entry.status === 'fulfilled') {
        flat.push(...entry.value);
      }
    }
    return flat;
  }
}

function defaultResolveVolumeId(areaPath: string): string {
  const norm = areaPath.trim().replace(/\\/g, '/').toLowerCase();
  if (norm.startsWith('m:/') || norm === 'm:') return 'm_vault';
  if (norm.startsWith('z:/kittlib')) return 'z_kittlib';
  if (norm.startsWith('c:/') || norm === 'c:') return 'c_drive';
  if (norm.startsWith('davjump:')) return 'davjump_meow';
  return 'local';
}

/**
 * CheesemasterScout:
 * Sniffs adjacent folders, sibling subtrees, and secondary volumes/remotes,
 * reporting directly to Mouser.
 */
export class CheesemasterScout {
  private readonly sniffer: AreaSniffer;
  private readonly scanTimeoutMs: number;
  private readonly maxEntriesPerArea: number;
  private readonly resolveVolumeId: (areaPath: string) => string;

  constructor(sniffer?: AreaSniffer, options?: CheesemasterOptions) {
    this.scanTimeoutMs = Math.max(1, options?.scanTimeoutMs ?? 3_000);
    this.maxEntriesPerArea = Math.max(1, options?.maxEntriesPerArea ?? 500);
    this.resolveVolumeId = options?.resolveVolumeId ?? defaultResolveVolumeId;
    this.sniffer =
      sniffer ??
      ((areaPath, missingTarget) =>
        CheesemasterScout.defaultSniffer(areaPath, missingTarget, {
          scanTimeoutMs: this.scanTimeoutMs,
          maxEntriesPerArea: this.maxEntriesPerArea,
          resolveVolumeId: this.resolveVolumeId
        }));
  }

  private static async defaultSniffer(
    areaPath: string,
    missingTarget: string,
    options?: {
      scanTimeoutMs: number;
      maxEntriesPerArea: number;
      resolveVolumeId: (areaPath: string) => string;
    }
  ): Promise<CheesemasterAreaLead[]> {
    const targetName = path.basename(missingTarget.replace(/\\/g, '/')).toLowerCase();
    if (!targetName) return [];
    const leads: CheesemasterAreaLead[] = [];
    const deadlineMs = Date.now() + (options?.scanTimeoutMs ?? 3_000);
    const maxEntries = options?.maxEntriesPerArea ?? 500;
    const volumeId = (options?.resolveVolumeId ?? defaultResolveVolumeId)(areaPath);
    let scannedEntries = 0;

    const scanDir = async (dirPath: string, depth: number): Promise<void> => {
      if (Date.now() > deadlineMs || scannedEntries >= maxEntries) return;
      try {
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (Date.now() > deadlineMs || scannedEntries >= maxEntries) break;
          scannedEntries += 1;
          if (entry.isFile() && entry.name.toLowerCase() === targetName) {
            leads.push({
              areaPath,
              volumeId,
              matchedPath: path.join(dirPath, entry.name),
              reason: `Exact filename match found in adjacent area ${dirPath}`,
              confidence: depth === 0 ? 0.9 : 0.85
            });
          } else if (entry.isDirectory() && depth < 1) {
            await scanDir(path.join(dirPath, entry.name), depth + 1);
          }
        }
      } catch {
        // Ignore unreadable/unmounted adjacent directories
      }
    };

    await scanDir(areaPath, 0);
    return leads;
  }

  public async sniffAreas(
    areas: string[],
    missingTarget: string
  ): Promise<CheesemasterReport> {
    const leads: CheesemasterAreaLead[] = [];
    for (const area of areas) {
      try {
        const found = await this.sniffer(area, missingTarget);
        leads.push(...found);
      } catch {
        // Isolate per-area sniffer errors so other areas still report
      }
    }
    leads.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return (a.matchedPath ?? a.areaPath).localeCompare(b.matchedPath ?? b.areaPath);
    });
    return {
      reportedTo: 'mouser',
      scannedAreas: areas,
      leads
    };
  }
}

/**
 * MouserScout:
 * Checks full candidate path existence, scans sibling files in the same folder
 * for recent YAML edits / frontmatter shifts / renames / pointer changes,
 * and receives Cheesemaster's adjacent/other-area report.
 */
export class MouserScout {
  private readonly reader: SiblingFolderReader;
  private readonly recentEditWindowMs: number;
  private readonly maxSiblingBytes: number;
  private readonly clockSkewToleranceMs: number;
  private readonly probeTimeoutMs: number;

  constructor(
    private readonly anymd: AnyMDService,
    private readonly cheesemaster: CheesemasterScout,
    reader?: SiblingFolderReader,
    options?: MouserOptions
  ) {
    this.recentEditWindowMs = Math.max(0, options?.recentEditWindowMs ?? 15 * 60_000);
    this.maxSiblingBytes = Math.max(1024, options?.maxSiblingBytes ?? 256 * 1024);
    this.clockSkewToleranceMs = Math.max(0, options?.clockSkewToleranceMs ?? 5_000);
    this.probeTimeoutMs = Math.max(1, options?.probeTimeoutMs ?? 3_000);
    this.reader = reader ?? ((folderPath) => MouserScout.defaultReader(folderPath, this.maxSiblingBytes));
  }

  private static async defaultReader(
    folderPath: string,
    maxSiblingBytes = 256 * 1024
  ): Promise<FolderEntry[]> {
    try {
      const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
      const out: FolderEntry[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/\.(ya?ml|md|anymd)$/i.test(entry.name)) continue;
        const full = path.join(folderPath, entry.name);
        try {
          const stat = await fs.promises.stat(full);
          if (stat.size > maxSiblingBytes) continue;
          const content = await fs.promises.readFile(full, 'utf8');
          out.push({
            filePath: full,
            content,
            mtimeMs: stat.mtimeMs
          });
        } catch {
          // Skip unreadable sibling file
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  public async investigate(params: {
    missingTarget: string;
    fullPaths: string[];
    adjacentAreas?: string[];
    nowMs?: number;
  }): Promise<MouserReport> {
    const nowMs = params.nowMs ?? Date.now();
    const checkedFullPaths = await Promise.all(
      params.fullPaths.map(async (p) => {
        if (/^(davjump:|vaultr:\/\/)/i.test(p)) {
          return { path: p, exists: false };
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            fs.promises.access(p),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error(`Mouser path check timed out after ${this.probeTimeoutMs}ms`));
              }, this.probeTimeoutMs);
            })
          ]);
          return { path: p, exists: true };
        } catch {
          return { path: p, exists: false };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      })
    );

    const folderPath = path.dirname(params.missingTarget);
    const siblingFiles = await this.reader(folderPath);
    const targetBase = path.basename(params.missingTarget.replace(/\\/g, '/'));
    const targetBaseLower = targetBase.toLowerCase();
    const siblingFindings: MouserSiblingFinding[] = [];

    for (const file of siblingFiles) {
      const parsed = this.anymd.parseSimpleYaml(file.content);

      const pointerVal = (parsed.moved_to ?? parsed.redirect_to ?? parsed.pointer)?.trim();
      const pointerBaseLower = pointerVal
        ? path.posix.basename(pointerVal.replace(/\\/g, '/')).toLowerCase()
        : '';
      const pointerRefersToTarget =
        Boolean(pointerVal) &&
        (pointerBaseLower === targetBaseLower ||
          parsed.target?.toLowerCase() === targetBaseLower ||
          parsed.renamed_from?.toLowerCase() === targetBaseLower ||
          Boolean(
            parsed.previous_path &&
              path.posix.basename(parsed.previous_path.replace(/\\/g, '/')).toLowerCase() ===
                targetBaseLower
          ));

      if (pointerRefersToTarget && pointerVal) {
        siblingFindings.push({
          filePath: file.filePath,
          reason: 'pointer_change',
          evidence: `Sibling YAML declares pointer: ${pointerVal}`,
          confidence: 0.85,
          resolvedTargetPath: pointerVal
        });
      }

      const explicitRename = (
        parsed.renamed_from ??
        parsed.previous_name ??
        parsed.old_name
      )?.trim();
      if (explicitRename && explicitRename.toLowerCase() === targetBaseLower) {
        siblingFindings.push({
          filePath: file.filePath,
          reason: 'rename_clue',
          evidence: `Sibling YAML declares rename from ${explicitRename}`,
          confidence: 0.8
        });
      }

      const shiftRef = (
        parsed.previous_folder ??
        parsed.vault_root ??
        parsed.canonical_address
      )?.trim();
      if (
        shiftRef &&
        path.posix.basename(shiftRef.replace(/\\/g, '/')).toLowerCase() === targetBaseLower
      ) {
        siblingFindings.push({
          filePath: file.filePath,
          reason: 'frontmatter_shift',
          evidence: `Sibling frontmatter structure references ${shiftRef}`,
          confidence: 0.75
        });
      }

      const isRecentEdit =
        file.mtimeMs !== undefined &&
        nowMs - file.mtimeMs <= this.recentEditWindowMs &&
        file.mtimeMs <= nowMs + this.clockSkewToleranceMs;
      if (
        isRecentEdit &&
        parsed.anymd_signature &&
        parsed.anymd_signature !== this.anymd.getServiceSignature()
      ) {
        siblingFindings.push({
          filePath: file.filePath,
          reason: 'recent_yaml_edit',
          evidence: `Recent sibling edit with external signature: ${parsed.anymd_signature}`,
          confidence: 0.65
        });
      }
    }

    siblingFindings.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      if (a.reason !== b.reason) return a.reason.localeCompare(b.reason);
      return a.filePath.localeCompare(b.filePath);
    });

    const cheesemasterReport =
      params.adjacentAreas && params.adjacentAreas.length > 0
        ? await this.cheesemaster.sniffAreas(params.adjacentAreas, params.missingTarget)
        : undefined;

    return {
      checkedFullPaths,
      siblingFindings,
      cheesemasterReport
    };
  }
}

/**
 * SearchAndRescueCoordinator:
 * Compiles 12 full paths -> dispatches 6 Blinkers (2 exact coordinates each, 1 at a time)
 * -> runs Mouser + Cheesemaster -> aggregates into SearchAndRescueReport.
 */
export class SearchAndRescueCoordinator {
  constructor(
    private readonly mapping: MappingManager,
    private readonly blinkers: BlinkerSquad,
    private readonly mouser: MouserScout
  ) {}

  public async dispatch(params: {
    missingTarget: string;
    extraCandidates?: string[];
    adjacentAreas?: string[];
    nowMs?: number;
  }): Promise<SearchAndRescueReport> {
    const compiled = compile12FullPathsWithMeta(
      params.missingTarget,
      this.mapping,
      params.extraCandidates
    );
    const candidatePaths = compiled.paths;
    const blinkerAssignments = this.blinkers.assignCoordinates(candidatePaths);
    const blinkerResults = await this.blinkers.testAll(blinkerAssignments);
    const mouserReport = await this.mouser.investigate({
      missingTarget: params.missingTarget,
      fullPaths: candidatePaths,
      adjacentAreas: params.adjacentAreas,
      nowMs: params.nowMs
    });

    const foundBlinker = blinkerResults
      .filter((r) => r.status === 'found' && r.confidence >= 0.5)
      .sort((a, b) => b.confidence - a.confidence)[0];
    const topCheesemasterLead = mouserReport.cheesemasterReport?.leads.find(
      (lead) => Boolean(lead.matchedPath) && lead.confidence >= 0.5
    );
    const topPointerSibling = mouserReport.siblingFindings.find(
      (f) => f.reason === 'pointer_change' && Boolean(f.resolvedTargetPath) && f.confidence >= 0.75
    );
    const topSibling = mouserReport.siblingFindings[0];

    const recommendedRecoveryPath =
      foundBlinker?.fullPath ??
      topCheesemasterLead?.matchedPath ??
      topPointerSibling?.resolvedTargetPath;

    const hasRepairableClue =
      topSibling !== undefined &&
      topSibling.confidence >= 0.75 &&
      (topSibling.reason === 'pointer_change' ||
        topSibling.reason === 'rename_clue' ||
        topSibling.reason === 'frontmatter_shift');

    const recommendedAction: SearchAndRescueReport['recommendedAction'] =
      recommendedRecoveryPath
        ? 'vaultr_move'
        : hasRepairableClue
          ? 'healer_fix'
          : 'admin_alert';

    return {
      candidatePaths,
      truncatedCandidateCount: compiled.truncatedCount > 0 ? compiled.truncatedCount : undefined,
      blinkerAssignments,
      blinkerResults,
      mouserReport,
      recommendedRecoveryPath,
      recommendedAction
    };
  }
}
