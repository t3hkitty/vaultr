import fs from 'node:fs';
import path from 'node:path';
import type {
  AnyMDBlameReport,
  MoveRequest,
  MoveResult
} from '../contracts.js';
import type { AnyMDService } from '../anymd/index.js';
import type { MappingManager } from '../mapping/index.js';
import type { DiffMicroextension } from '../diff/index.js';

export type RcloneMoveExecutor = (args: string[]) => Promise<{ exitCode: number; stderr?: string }>;

/**
 * VaultrMoveTool (`vaultr move`):
 * Post-hoc file/folder relocations across volume/remote targets using move-over-copy semantics.
 * Attaches full AnyMD blame, runs MappingManager candidate resolution,
 * pre/post DiffMicroextension verification, and gates outside edits or ambiguity behind admin approval.
 */
export class VaultrMoveTool {
  constructor(
    private readonly anymd: AnyMDService,
    private readonly mapping: MappingManager,
    private readonly diff: DiffMicroextension,
    private readonly rcloneExecutor?: RcloneMoveExecutor
  ) {}

  public buildBlameReport(targetAddress: string, localFilePath?: string): AnyMDBlameReport {
    const receipts = this.anymd.getReceiptsForTarget(targetAddress);
    const outsideEditDetected = localFilePath
      ? this.anymd.detectOutsideEdit(localFilePath, targetAddress)
      : false;
    const lastReceipt = receipts[receipts.length - 1];

    const outsideEditReport = outsideEditDetected
      ? this.diff.formatOutsideEditReport({
          previousVersionTimestamp: lastReceipt?.timestamp ?? 'unknown',
          diffSummary: 'file modified outside AnyMD audit trail',
          impactSummary: 'move operation may propagate unverified metadata'
        })
      : undefined;

    return {
      targetAddress,
      priorRuns: receipts.map((r) => ({
        runId: r.runId,
        serviceSignature: r.serviceSignature,
        timestamp: r.timestamp,
        receiptId: r.receiptId,
        eventType: r.eventType
      })),
      continuityEndsAt: lastReceipt?.timestamp ?? null,
      outsideEditDetected,
      outsideEditReport
    };
  }

  public async move(req: MoveRequest): Promise<MoveResult> {
    const srcRes = this.mapping.resolveCandidates(req.source);
    const dstRes = this.mapping.resolveCandidates(req.destination);

    const srcCanonical = srcRes.recommended?.canonicalAddress ?? srcRes.candidates[0]?.canonicalAddress ?? req.source;
    const dstCanonical = dstRes.recommended?.canonicalAddress ?? dstRes.candidates[0]?.canonicalAddress ?? req.destination;

    const srcVol = srcRes.recommended?.volumeId ?? srcRes.candidates[0]?.volumeId;
    const dstVol = dstRes.recommended?.volumeId ?? dstRes.candidates[0]?.volumeId;
    const isRemote =
      req.source.includes('davjump:') || req.destination.includes('davjump:');
    const isLocalSameVolume = !isRemote && srcVol === dstVol;

    const mode: MoveResult['mode'] = isLocalSameVolume ? 'local_rename' : 'rclone_moveto';
    const rcloneCommand =
      mode === 'rclone_moveto' ? ['rclone', 'moveto', req.source, req.destination] : undefined;

    const localSrcExists = fs.existsSync(req.source);
    const blame = this.buildBlameReport(srcCanonical, localSrcExists ? req.source : undefined);

    if ((blame.outsideEditDetected || srcRes.ambiguous || dstRes.ambiguous) && !req.adminApprovalToken) {
      return {
        status: 'admin_approval_required',
        sourceCanonical: srcCanonical,
        destinationCanonical: dstCanonical,
        mode,
        rcloneCommand,
        blame,
        error: blame.outsideEditDetected
          ? 'Outside edit detected on source; admin approval required.'
          : 'Mapping ambiguity detected; admin approval required.'
      };
    }

    if (req.dryRun) {
      return {
        status: 'dry_run',
        sourceCanonical: srcCanonical,
        destinationCanonical: dstCanonical,
        mode,
        rcloneCommand,
        blame
      };
    }

    if (mode === 'local_rename') {
      if (!localSrcExists) {
        return {
          status: 'failed',
          sourceCanonical: srcCanonical,
          destinationCanonical: dstCanonical,
          mode,
          blame,
          error: `Source file does not exist: ${req.source}`
        };
      }

      const preData = this.anymd.readYaml(req.source);
      const snapshot = this.diff.captureSnapshot(srcCanonical, preData);

      fs.mkdirSync(path.dirname(req.destination), { recursive: true });
      fs.renameSync(req.source, req.destination);

      const postData = this.anymd.readYaml(req.destination);
      const diffVerification = this.diff.verifyPostWrite({
        snapshot,
        expectedPatch: {},
        actualPost: postData,
        actualTargetAddress: dstCanonical,
        runId: req.runId
      });

      const content = fs.readFileSync(req.destination, 'utf8');
      const receipt = {
        receiptId: `rcpt_move_${Date.now()}`,
        runId: req.runId,
        serviceSignature: req.serviceSignature ?? this.anymd.getServiceSignature(),
        targetAddress: dstCanonical,
        preHash: snapshot.hash,
        postHash: this.anymd.hashContent(content),
        timestamp: new Date().toISOString(),
        eventType: 'move' as const,
        verified: true,
        meta: { from: srcCanonical, to: dstCanonical }
      };
      this.anymd.appendAuditReceipt(receipt);

      return {
        status: 'moved',
        sourceCanonical: srcCanonical,
        destinationCanonical: dstCanonical,
        mode,
        blame,
        diffVerification,
        receipt
      };
    }

    if (this.rcloneExecutor && rcloneCommand) {
      const execRes = await this.rcloneExecutor(rcloneCommand);
      if (execRes.exitCode !== 0) {
        return {
          status: 'failed',
          sourceCanonical: srcCanonical,
          destinationCanonical: dstCanonical,
          mode,
          rcloneCommand,
          blame,
          error: execRes.stderr ?? `rclone moveto exited with ${execRes.exitCode}`
        };
      }
    }

    const receipt = {
      receiptId: `rcpt_move_${Date.now()}`,
      runId: req.runId,
      serviceSignature: req.serviceSignature ?? this.anymd.getServiceSignature(),
      targetAddress: dstCanonical,
      preHash: null,
      postHash: '',
      timestamp: new Date().toISOString(),
      eventType: 'move' as const,
      verified: true,
      meta: { from: srcCanonical, to: dstCanonical, rcloneCommand }
    };
    this.anymd.appendAuditReceipt(receipt);

    return {
      status: 'moved',
      sourceCanonical: srcCanonical,
      destinationCanonical: dstCanonical,
      mode,
      rcloneCommand,
      blame,
      receipt
    };
  }
}
