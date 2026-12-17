import type {
  CanonicalAddress,
  MappingResolution,
  PathCandidate,
  VolumeSpec
} from '../contracts.js';

export interface MappingManagerConfig {
  volumes?: VolumeSpec[];
  ambiguityDelta?: number;
  minConfidence?: number;
}

export const DEFAULT_VOLUMES: VolumeSpec[] = [
  { id: 'c_drive', kind: 'local', root: 'C:\\', priority: 90, aliases: ['C:/', 'c:'] },
  { id: 'm_vault', kind: 'local', root: 'M:\\', priority: 95, aliases: ['M:/', 'meow-vault'] },
  {
    id: 'z_kittlib',
    kind: 'network',
    root: 'Z:\\kittlib',
    priority: 85,
    aliases: ['Z:/kittlib', 'kittlib']
  },
  {
    id: 'davjump_meow',
    kind: 'remote',
    root: 'davjump:meow-vault',
    priority: 80,
    aliases: ['davjump:meow-vault/']
  }
];

/**
 * MappingManager: Path Scoring & Canonical Address Assignment.
 * Purely calculates probable update/move paths and assigns canonical addresses
 * across volume/remote parameters without performing direct mutations.
 */
export class MappingManager {
  private readonly volumes: VolumeSpec[];
  private readonly ambiguityDelta: number;
  private readonly minConfidence: number;

  constructor(config: MappingManagerConfig = {}) {
    this.volumes = config.volumes ?? DEFAULT_VOLUMES;
    this.ambiguityDelta = config.ambiguityDelta ?? 0.1;
    this.minConfidence = config.minConfidence ?? 0.6;
  }

  public normalizePath(rawPath: string): string {
    return rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  }

  public assignCanonicalAddress(volumeId: string, relativePath: string): CanonicalAddress {
    const cleanRel = this.normalizePath(relativePath).replace(/^\/+/, '');
    return {
      volumeId,
      relativePath: cleanRel,
      canonical: `vaultr://${volumeId}/${cleanRel}`
    };
  }

  public resolveCandidates(inputPath: string, hintVolumeId?: string): MappingResolution {
    const normInput = this.normalizePath(inputPath);
    const candidates: PathCandidate[] = [];

    for (const vol of this.volumes) {
      const reasons: string[] = [];
      let score = 0;

      const normRoot = this.normalizePath(vol.root);
      let relPath = normInput;

      if (normInput.toLowerCase().startsWith(normRoot.toLowerCase())) {
        score += 0.65;
        reasons.push(`prefix_match:${vol.root}`);
        relPath = normInput.slice(normRoot.length).replace(/^\/+/, '');
      } else if (
        vol.aliases?.some((a) =>
          normInput.toLowerCase().startsWith(this.normalizePath(a).toLowerCase())
        )
      ) {
        const matchedAlias = vol.aliases.find((a) =>
          normInput.toLowerCase().startsWith(this.normalizePath(a).toLowerCase())
        )!;
        score += 0.55;
        reasons.push(`alias_match:${matchedAlias}`);
        relPath = normInput
          .slice(this.normalizePath(matchedAlias).length)
          .replace(/^\/+/, '');
      } else if (normInput.startsWith(`vaultr://${vol.id}/`)) {
        score += 0.75;
        reasons.push(`canonical_match:${vol.id}`);
        relPath = normInput.slice(`vaultr://${vol.id}/`.length);
      } else {
        score += 0.2;
        reasons.push('fallback_relative_candidate');
      }

      if (hintVolumeId && hintVolumeId === vol.id) {
        score += 0.2;
        reasons.push(`hint_volume:${hintVolumeId}`);
      }

      score += (vol.priority / 100) * 0.15;
      reasons.push(`volume_priority:${vol.priority}`);

      const confidence = Math.min(1, Number(score.toFixed(4)));
      const addr = this.assignCanonicalAddress(vol.id, relPath);

      candidates.push({
        canonicalAddress: addr.canonical,
        volumeId: vol.id,
        relativePath: addr.relativePath,
        confidence,
        reasons,
        ambiguous: false
      });
    }

    candidates.sort((a, b) => b.confidence - a.confidence);

    const top = candidates[0];
    const second = candidates[1];
    const isAmbiguous =
      !top ||
      top.confidence < this.minConfidence ||
      (second !== undefined && top.confidence - second.confidence <= this.ambiguityDelta);

    for (const c of candidates) {
      c.ambiguous = isAmbiguous;
    }

    return {
      inputPath,
      candidates,
      ambiguous: isAmbiguous,
      recommended: isAmbiguous ? undefined : top
    };
  }
}
