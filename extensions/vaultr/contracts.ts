/**
 * Shared JSON/YAML Contracts for Vaultr & AnyMD Modular Architecture
 * Zero runtime dependencies; strict TypeScript interfaces.
 */

export type VolumeKind = 'local' | 'network' | 'remote';

export interface VolumeSpec {
  id: string;
  kind: VolumeKind;
  root: string;
  priority: number;
  aliases?: string[];
  readOnly?: boolean;
}

export interface CanonicalAddress {
  volumeId: string;
  relativePath: string;
  canonical: string;
}

export type JobState =
  | 'pending'
  | 'running'
  | 'queued_resumable'
  | 'paused_for_head'
  | 'done'
  | 'failed';

export interface JobPriorityWeights {
  microextensionImportance: number;
  wranglerPriority: number;
  ageBoostPerSec: number;
  retryPenalty: number;
}

export interface JobCheckpoint {
  step: string;
  cursor?: string | number;
  state: Record<string, unknown>;
  savedAt: string;
}

export interface RunnerJob<TPayload = Record<string, unknown>> {
  id: string;
  kind: string;
  payload: TPayload;
  state: JobState;
  microextension: string;
  microextensionImportance: number;
  wranglerPriority?: number;
  createdAtMs: number;
  updatedAtMs: number;
  retryCount: number;
  maxRetries: number;
  nextRunAtMs: number;
  checkpoint?: JobCheckpoint;
  error?: string;
  pinnedHead?: boolean;
}

export interface ResearchJobSpec {
  jobId: string;
  urls: string[];
  query?: string;
  maxRequests: number;
  maxBytes: number;
  timeoutMs: number;
  aiPrompt?: string;
  useAi?: boolean;
}

export interface ResearchArtifact {
  url: string;
  title?: string;
  extractedText: string;
  bytes: number;
  cached: boolean;
  aiSummary?: string;
}

export interface ResearchResult {
  jobId: string;
  status: 'ok' | 'partial' | 'rate_limited' | 'failed';
  artifacts: ResearchArtifact[];
  metrics: {
    requestsMade: number;
    cacheHits: number;
    totalBytes: number;
    durationMs: number;
    aiFallbackUsed: boolean;
  };
  warnings: string[];
}

export interface PathCandidate {
  canonicalAddress: string;
  volumeId: string;
  relativePath: string;
  confidence: number;
  reasons: string[];
  ambiguous: boolean;
}

export interface MappingResolution {
  inputPath: string;
  candidates: PathCandidate[];
  ambiguous: boolean;
  recommended?: PathCandidate;
}

export type AuditEventType =
  | 'write'
  | 'patch'
  | 'move'
  | 'healed_drift'
  | 'outside_edit_blocked'
  | 'admin_approved';

export interface AuditReceipt {
  receiptId: string;
  runId: string;
  serviceSignature: string;
  targetAddress: string;
  preHash: string | null;
  postHash: string;
  timestamp: string;
  eventType: AuditEventType;
  verified: boolean;
  meta?: Record<string, unknown>;
}

export interface CsvDiffResult {
  added: Record<string, string>[];
  removed: Record<string, string>[];
  modified: Array<{
    key: string;
    before: Record<string, string>;
    after: Record<string, string>;
    changedFields: string[];
  }>;
}

export interface YamlInterpolationOptions {
  strict?: boolean;
  missingValue?: string;
}

export type RootCauseKind =
  | 'field_index_shift'
  | 'path_volume_mismatch'
  | 'stale_snapshot'
  | 'formatter_round_trip'
  | 'patch_bounds';

export interface RootCauseSuspect {
  cause: RootCauseKind;
  score: number;
  evidence: string;
}

export type AdminChoice =
  | 'accept_post_state'
  | 'restore_snapshot'
  | 'apply_proposed_fix'
  | 'abort';

export interface AdminAlert {
  alertId: string;
  targetAddress: string;
  reason: string;
  suspects: RootCauseSuspect[];
  choices: AdminChoice[];
  outsideEditReport?: string;
  createdAt: string;
}

export interface DiffVerificationResult {
  status: 'clean' | 'healed_drift' | 'admin_alert' | 'outside_edit_detected';
  addressDrift: boolean;
  collateralEdits: string[];
  incompletePatch: boolean;
  suspects: RootCauseSuspect[];
  proposedFix?: Record<string, unknown>;
  healedReceipt?: AuditReceipt;
  alert?: AdminAlert;
  outsideEditReport?: string;
}

export interface AnyMDBlameReport {
  targetAddress: string;
  priorRuns: Array<{
    runId: string;
    serviceSignature: string;
    timestamp: string;
    receiptId: string;
    eventType: AuditEventType;
  }>;
  continuityEndsAt: string | null;
  outsideEditDetected: boolean;
  outsideEditReport?: string;
}

export interface MoveRequest {
  source: string;
  destination: string;
  runId: string;
  serviceSignature?: string;
  adminApprovalToken?: string;
  dryRun?: boolean;
}

export interface MoveResult {
  status: 'moved' | 'dry_run' | 'admin_approval_required' | 'failed';
  sourceCanonical: string;
  destinationCanonical: string;
  mode: 'local_rename' | 'rclone_moveto';
  rcloneCommand?: string[];
  blame: AnyMDBlameReport;
  diffVerification?: DiffVerificationResult;
  receipt?: AuditReceipt;
  error?: string;
}

export interface RecentsQueueOptions {
  maxEntries?: number;
  ttlMs?: number;
  clockSkewToleranceMs?: number;
}

export interface BlinkerSquadOptions {
  probeTimeoutMs?: number;
}

export interface CheesemasterOptions {
  scanTimeoutMs?: number;
  maxEntriesPerArea?: number;
  resolveVolumeId?: (areaPath: string) => string;
}

export interface MouserOptions {
  recentEditWindowMs?: number;
  maxSiblingBytes?: number;
  clockSkewToleranceMs?: number;
  probeTimeoutMs?: number;
}

export interface RecentsQueueEntry {
  jobId: string;
  targetAddress: string;
  newAddress?: string;
  action: 'move' | 'write' | 'patch';
  state: 'in_flight' | 'completed';
  timestamp: string;
}

export type EscalationTier =
  | 'moved_too_fast'
  | 'low_priority_flag'
  | 'healer_wakeup'
  | 'sr_dispatch';

export type BlinkerId =
  | 'blinker-1'
  | 'blinker-2'
  | 'blinker-3'
  | 'blinker-4'
  | 'blinker-5'
  | 'blinker-6';

export interface BlinkerAssignment {
  blinkerId: BlinkerId;
  coordinates: [string, string];
}

export interface BlinkerCoordinateResult {
  blinkerId: BlinkerId;
  fullPath: string;
  status: 'found' | 'not_found' | 'mismatch';
  evidence: string;
  confidence: number;
  testedAt: string;
}

export interface MouserSiblingFinding {
  filePath: string;
  reason: 'recent_yaml_edit' | 'frontmatter_shift' | 'rename_clue' | 'pointer_change';
  evidence: string;
  confidence: number;
  resolvedTargetPath?: string;
}

export interface CheesemasterAreaLead {
  areaPath: string;
  volumeId: string;
  matchedPath?: string;
  reason: string;
  confidence: number;
}

export interface CheesemasterReport {
  reportedTo: 'mouser';
  scannedAreas: string[];
  leads: CheesemasterAreaLead[];
}

export interface MouserReport {
  checkedFullPaths: Array<{ path: string; exists: boolean }>;
  siblingFindings: MouserSiblingFinding[];
  cheesemasterReport?: CheesemasterReport;
}

export interface SearchAndRescueReport {
  candidatePaths: string[];
  truncatedCandidateCount?: number;
  blinkerAssignments: BlinkerAssignment[];
  blinkerResults: BlinkerCoordinateResult[];
  mouserReport: MouserReport;
  recommendedRecoveryPath?: string;
  recommendedAction: 'healer_fix' | 'vaultr_move' | 'admin_alert';
}

export interface MissingTargetCheckInput {
  targetAddress: string;
  priorDataReachable?: boolean;
  targetNotFound?: boolean;
  vaultVanished?: boolean;
  outsideModified?: boolean;
  previousVersionTimestamp?: string;
  impactSummary?: string;
  extraCandidates?: string[];
  adjacentAreas?: string[];
  runSearchAndRescue?: boolean;
  nowMs?: number;
  runId: string;
}

export interface MissingTargetCheckResult {
  tier: EscalationTier;
  healerWoken: boolean;
  resolvedAddress?: string;
  lowPriorityFlagReason?: string;
  outsideEditReport?: string;
  srReport?: SearchAndRescueReport;
  warnings?: string[];
  recommendedAction?: 'none' | 'low_priority_review' | 'healer_fix' | 'vaultr_move' | 'admin_alert';
}
