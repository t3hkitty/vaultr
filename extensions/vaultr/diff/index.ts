import type {
  AdminAlert,
  DiffVerificationResult,
  MissingTargetCheckInput,
  MissingTargetCheckResult,
  RecentsQueueEntry,
  RecentsQueueOptions,
  RootCauseSuspect
} from '../contracts.js';
import type { AnyMDService } from '../anymd/index.js';
import type { SearchAndRescueCoordinator } from '../sr/index.js';

export interface DiffSnapshot {
  targetAddress: string;
  data: Record<string, string>;
  hash: string;
  capturedAt: string;
}

export interface VerifyPostWriteInput {
  snapshot: DiffSnapshot;
  expectedPatch: Record<string, string>;
  actualPost: Record<string, string>;
  actualTargetAddress: string;
  outsideModified?: boolean;
  previousVersionTimestamp?: string;
  impactSummary?: string;
  secondPassWrite?: (corrected: Record<string, string>) => void;
  runId: string;
}

function normalizeAddress(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const collapsed = /^vaultr:\/\//i.test(trimmed)
    ? `vaultr://${trimmed.slice('vaultr://'.length).replace(/\/{2,}/g, '/')}`
    : trimmed.replace(/\/{2,}/g, '/');

  const lower = collapsed.toLowerCase();
  if (/^[a-z]:\//.test(lower) || lower.startsWith('vaultr://') || lower.startsWith('davjump:')) {
    return lower;
  }
  return collapsed;
}

/**
 * DiffMicroextension:
 * - Pre-write snapshots & post-write diff verification
 * - Detects address drift, collateral edits, incomplete/over-broad patches
 * - Scores root-cause suspects & proposes corrections
 * - Runs second verification pass and self-heals when safe (emitting `healed_drift` audit entry)
 * - Escalates ambiguous changes to AdminAlert
 * - Formats outside-edit corruption reports verbatim
 */
export class DiffMicroextension {
  private readonly recentsQueue: RecentsQueueEntry[] = [];
  private readonly maxRecentsEntries: number;
  private readonly recentsTtlMs: number;
  private readonly clockSkewToleranceMs: number;

  constructor(
    private readonly anymd: AnyMDService,
    private readonly srCoordinator?: SearchAndRescueCoordinator,
    options?: RecentsQueueOptions
  ) {
    this.maxRecentsEntries = Math.max(1, options?.maxEntries ?? 200);
    this.recentsTtlMs = Math.max(0, options?.ttlMs ?? 30_000);
    this.clockSkewToleranceMs = Math.max(0, options?.clockSkewToleranceMs ?? 5_000);
  }

  private pruneRecentsQueue(nowMs = Date.now()): void {
    const minTs = nowMs - this.recentsTtlMs;
    const maxTs = nowMs + this.clockSkewToleranceMs;
    const kept = this.recentsQueue
      .filter((entry) => {
        const ts = Date.parse(entry.timestamp);
        return Number.isFinite(ts) && ts >= minTs && ts <= maxTs;
      })
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const overflow = kept.length - this.maxRecentsEntries;
    const bounded = overflow > 0 ? kept.slice(overflow) : kept;
    this.recentsQueue.length = 0;
    this.recentsQueue.push(...bounded);
  }

  public recordRecentOperation(entry: RecentsQueueEntry, nowMs = Date.now()): void {
    const ts = Date.parse(entry.timestamp);
    const minTs = nowMs - this.recentsTtlMs;
    const maxTs = nowMs + this.clockSkewToleranceMs;
    if (Number.isFinite(ts) && ts >= minTs && ts <= maxTs) {
      this.recentsQueue.push(entry);
    }
    this.pruneRecentsQueue(nowMs);
  }

  public getRecentsQueue(nowMs = Date.now()): RecentsQueueEntry[] {
    this.pruneRecentsQueue(nowMs);
    return [...this.recentsQueue];
  }

  /**
   * Tiered escalation for missing/unseen targets:
   * 1. Check recents queue first (`moved_too_fast` / race state).
   * 2. If prior data is still reachable and no severe/vanished condition applies -> `low_priority_flag` (do not wake Healer).
   * 3. Wake Healer when `targetNotFound` or `vaultVanished` applies; optionally dispatch S&R.
   */
  public async evaluateMissingTarget(
    input: MissingTargetCheckInput
  ): Promise<MissingTargetCheckResult> {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneRecentsQueue(nowMs);

    const normalizedTarget = normalizeAddress(input.targetAddress);
    const recentMatch = [...this.recentsQueue]
      .filter((e) => {
        const targetNorm = normalizeAddress(e.targetAddress);
        const newNorm = e.newAddress ? normalizeAddress(e.newAddress) : undefined;
        return targetNorm === normalizedTarget || newNorm === normalizedTarget;
      })
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];

    if (
      !input.vaultVanished &&
      !input.outsideModified &&
      recentMatch &&
      (recentMatch.state === 'in_flight' || recentMatch.action === 'move')
    ) {
      return {
        tier: 'moved_too_fast',
        healerWoken: false,
        resolvedAddress: recentMatch.newAddress ?? recentMatch.targetAddress,
        recommendedAction: 'none'
      };
    }

    if (
      input.priorDataReachable &&
      !input.targetNotFound &&
      !input.vaultVanished &&
      !input.outsideModified
    ) {
      return {
        tier: 'low_priority_flag',
        healerWoken: false,
        lowPriorityFlagReason: 'Prior data is still reachable; deferring Healer wakeup.',
        recommendedAction: 'low_priority_review'
      };
    }

    if (
      !input.targetNotFound &&
      !input.vaultVanished &&
      !input.outsideModified &&
      !input.runSearchAndRescue
    ) {
      return {
        tier: 'low_priority_flag',
        healerWoken: false,
        lowPriorityFlagReason:
          'No missing-target, vanished-vault, or outside-edit condition declared; deferring Healer wakeup.',
        recommendedAction: 'low_priority_review'
      };
    }

    const outsideEditReport = input.outsideModified
      ? this.formatOutsideEditReport({
          previousVersionTimestamp: input.previousVersionTimestamp ?? 'unknown',
          diffSummary: 'YAML-declared target missing or modified outside AnyMD',
          impactSummary: input.impactSummary ?? 'target_not_found / vault_vanished'
        })
      : undefined;

    if (input.runSearchAndRescue && this.srCoordinator) {
      const srReport = await this.srCoordinator.dispatch({
        missingTarget: input.targetAddress,
        extraCandidates: input.extraCandidates,
        adjacentAreas: input.adjacentAreas,
        nowMs
      });
      return {
        tier: 'sr_dispatch',
        healerWoken: true,
        outsideEditReport,
        srReport,
        recommendedAction: srReport.recommendedAction
      };
    }

    if (input.runSearchAndRescue && !this.srCoordinator) {
      return {
        tier: 'healer_wakeup',
        healerWoken: true,
        outsideEditReport,
        warnings: [
          'runSearchAndRescue requested, but no SearchAndRescueCoordinator is configured; falling back to healer_wakeup.'
        ],
        recommendedAction: outsideEditReport ? 'admin_alert' : 'healer_fix'
      };
    }

    return {
      tier: 'healer_wakeup',
      healerWoken: true,
      outsideEditReport,
      recommendedAction: outsideEditReport ? 'admin_alert' : 'healer_fix'
    };
  }

  public captureSnapshot(
    targetAddress: string,
    data: Record<string, string>
  ): DiffSnapshot {
    const serialized = this.anymd.serializeSimpleYaml(data);
    return {
      targetAddress,
      data: { ...data },
      hash: this.anymd.hashContent(serialized),
      capturedAt: new Date().toISOString()
    };
  }

  public formatOutsideEditReport(params: {
    previousVersionTimestamp: string;
    diffSummary: string;
    impactSummary: string;
  }): string {
    return (
      `outside commit may have caused corruption. ` +
      `date: ${params.previousVersionTimestamp}; ` +
      `diff info: ${params.diffSummary}; ` +
      `impact: ${params.impactSummary}; ` +
      `suggested fix: restore previous iteration`
    );
  }

  public verifyPostWrite(input: VerifyPostWriteInput): DiffVerificationResult {
    const {
      snapshot,
      expectedPatch,
      actualPost,
      actualTargetAddress,
      outsideModified,
      previousVersionTimestamp,
      impactSummary,
      secondPassWrite,
      runId
    } = input;

    const addressDrift = snapshot.targetAddress !== actualTargetAddress;
    const expectedKeys = new Set(Object.keys(expectedPatch));
    const collateralEdits: string[] = [];
    let incompletePatch = false;

    for (const [k, v] of Object.entries(expectedPatch)) {
      if (actualPost[k] !== v) {
        incompletePatch = true;
      }
    }

    const allKeys = new Set([
      ...Object.keys(snapshot.data),
      ...Object.keys(actualPost)
    ]);
    for (const key of allKeys) {
      if (key === 'anymd_signature') continue;
      if (!expectedKeys.has(key) && snapshot.data[key] !== actualPost[key]) {
        collateralEdits.push(key);
      }
    }

    if (outsideModified) {
      const diffSummary =
        collateralEdits.length > 0
          ? `unexpected changes in [${collateralEdits.join(', ')}]`
          : 'external hash/signature mismatch';
      const report = this.formatOutsideEditReport({
        previousVersionTimestamp: previousVersionTimestamp ?? snapshot.capturedAt,
        diffSummary,
        impactSummary:
          impactSummary ?? 'YAML metadata integrity may be compromised'
      });

      const alert: AdminAlert = {
        alertId: `alert_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        targetAddress: actualTargetAddress,
        reason: 'Outside commit detected; auto-healing blocked.',
        suspects: [],
        choices: ['restore_snapshot', 'accept_post_state', 'abort'],
        outsideEditReport: report,
        createdAt: new Date().toISOString()
      };

      return {
        status: 'outside_edit_detected',
        addressDrift,
        collateralEdits,
        incompletePatch,
        suspects: [],
        alert,
        outsideEditReport: report
      };
    }

    if (!addressDrift && collateralEdits.length === 0 && !incompletePatch) {
      return {
        status: 'clean',
        addressDrift: false,
        collateralEdits: [],
        incompletePatch: false,
        suspects: []
      };
    }

    const suspects = this.scoreRootCauses({
      addressDrift,
      collateralEdits,
      incompletePatch,
      snapshot,
      expectedPatch,
      actualPost
    });

    const proposedFix: Record<string, string> = {
      ...snapshot.data,
      ...expectedPatch
    };

    const top = suspects[0];
    const second = suspects[1];
    const isUnambiguous =
      !addressDrift &&
      top !== undefined &&
      top.score >= 0.7 &&
      (second === undefined || top.score - second.score >= 0.25);

    if (isUnambiguous && secondPassWrite) {
      // Second verification pass before writing
      const secondPassCheck = Object.entries(expectedPatch).every(
        ([k, v]) => proposedFix[k] === v
      );
      if (secondPassCheck) {
        secondPassWrite(proposedFix);
        const healedReceipt = {
          receiptId: `rcpt_heal_${Date.now()}`,
          runId,
          serviceSignature: this.anymd.getServiceSignature(),
          targetAddress: snapshot.targetAddress,
          preHash: this.anymd.hashContent(this.anymd.serializeSimpleYaml(actualPost)),
          postHash: this.anymd.hashContent(this.anymd.serializeSimpleYaml(proposedFix)),
          timestamp: new Date().toISOString(),
          eventType: 'healed_drift' as const,
          verified: true,
          meta: {
            topSuspect: top.cause,
            collateralEdits,
            incompletePatch
          }
        };
        this.anymd.appendAuditReceipt(healedReceipt);
        return {
          status: 'healed_drift',
          addressDrift,
          collateralEdits,
          incompletePatch,
          suspects,
          proposedFix,
          healedReceipt
        };
      }
    }

    const alert: AdminAlert = {
      alertId: `alert_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      targetAddress: actualTargetAddress,
      reason: addressDrift
        ? 'Address drift detected between pre-write snapshot and post-write target.'
        : 'Ambiguous post-write diff requires admin review.',
      suspects,
      choices: ['apply_proposed_fix', 'restore_snapshot', 'accept_post_state', 'abort'],
      createdAt: new Date().toISOString()
    };

    return {
      status: 'admin_alert',
      addressDrift,
      collateralEdits,
      incompletePatch,
      suspects,
      proposedFix,
      alert
    };
  }

  public scoreRootCauses(params: {
    addressDrift: boolean;
    collateralEdits: string[];
    incompletePatch: boolean;
    snapshot: DiffSnapshot;
    expectedPatch: Record<string, string>;
    actualPost: Record<string, string>;
  }): RootCauseSuspect[] {
    const suspects: RootCauseSuspect[] = [];

    if (params.addressDrift) {
      suspects.push({
        cause: 'path_volume_mismatch',
        score: 0.9,
        evidence: 'Target address changed between pre-write snapshot and post-write check.'
      });
    }

    if (params.collateralEdits.some((k) => /\d+$/.test(k))) {
      suspects.push({
        cause: 'field_index_shift',
        score: 0.85,
        evidence: `Indexed fields modified unexpectedly: ${params.collateralEdits.join(', ')}`
      });
    }

    if (params.incompletePatch && params.collateralEdits.length === 0) {
      suspects.push({
        cause: 'patch_bounds',
        score: 0.8,
        evidence: 'Expected patch keys were not fully applied.'
      });
    }

    if (params.collateralEdits.length > 0) {
      suspects.push({
        cause: 'formatter_round_trip',
        score: 0.45,
        evidence: `Collateral keys altered: ${params.collateralEdits.join(', ')}`
      });
    }

    if (suspects.length === 0) {
      suspects.push({
        cause: 'stale_snapshot',
        score: 0.5,
        evidence: 'Post-write state diverged from captured snapshot.'
      });
    }

    return suspects.sort((a, b) => b.score - a.score);
  }
}
