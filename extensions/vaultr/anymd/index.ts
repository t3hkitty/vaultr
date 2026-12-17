import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AuditEventType,
  AuditReceipt,
  CsvDiffResult,
  YamlInterpolationOptions
} from '../contracts.js';

export interface AnyMDWriteResult {
  status: 'ok' | 'admin_approval_required';
  receipt?: AuditReceipt;
  reason?: string;
  outsideEditDetected?: boolean;
}

export interface AnyMDServiceConfig {
  serviceSignature?: string;
  nowFn?: () => string;
}

/**
 * Base AnyMD Microservice:
 * - Atomic YAML reads, patches, and writes (temp-file + rename)
 * - CSV diffing
 * - YAML variable interpolation (e.g., field3, items[2]) with strict/fallback rules
 * - Built-in audit log with write receipts, signatures, pre/post hashes, self-verification
 * - Outside-edit gating behind admin approval
 */
export class AnyMDService {
  private readonly serviceSignature: string;
  private readonly nowFn: () => string;
  private readonly auditLog: AuditReceipt[] = [];

  constructor(config: AnyMDServiceConfig = {}) {
    this.serviceSignature = config.serviceSignature ?? 'anymd-core/1.0';
    this.nowFn = config.nowFn ?? (() => new Date().toISOString());
  }

  public getServiceSignature(): string {
    return this.serviceSignature;
  }

  public getAuditLog(): AuditReceipt[] {
    return [...this.auditLog];
  }

  public getLatestReceipt(targetAddress: string): AuditReceipt | undefined {
    for (let i = this.auditLog.length - 1; i >= 0; i--) {
      if (this.auditLog[i].targetAddress === targetAddress) {
        return this.auditLog[i];
      }
    }
    return undefined;
  }

  public getReceiptsForTarget(targetAddress: string): AuditReceipt[] {
    return this.auditLog.filter((r) => r.targetAddress === targetAddress);
  }

  public appendAuditReceipt(receipt: AuditReceipt): void {
    this.auditLog.push(receipt);
  }

  public hashContent(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  }

  public readYaml(filePath: string): Record<string, string> {
    const raw = fs.readFileSync(filePath, 'utf8');
    return this.parseSimpleYaml(raw);
  }

  public parseSimpleYaml(raw: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed === '---') continue;
      const idx = trimmed.indexOf(':');
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      result[key] = val;
    }
    return result;
  }

  public serializeSimpleYaml(data: Record<string, string>): string {
    return (
      Object.entries(data)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n') + '\n'
    );
  }

  /**
   * Atomic write using temp file in same directory + fs.renameSync.
   */
  public writeFileAtomic(filePath: string, content: string): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`
    );
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  /**
   * Checks whether the target file was modified outside AnyMD since the latest receipt.
   */
  public detectOutsideEdit(filePath: string, targetAddress = filePath): boolean {
    if (!fs.existsSync(filePath)) return false;
    const latest = this.getLatestReceipt(targetAddress);
    if (!latest) return false;
    const currentHash = this.hashContent(fs.readFileSync(filePath, 'utf8'));
    if (currentHash !== latest.postHash) {
      return true;
    }
    const parsed = this.parseSimpleYaml(fs.readFileSync(filePath, 'utf8'));
    if (
      parsed.anymd_signature &&
      parsed.anymd_signature !== this.serviceSignature &&
      parsed.anymd_signature !== latest.serviceSignature
    ) {
      return true;
    }
    return false;
  }

  public writeYamlAtomic(
    filePath: string,
    data: Record<string, string>,
    options: {
      runId: string;
      targetAddress?: string;
      eventType?: AuditEventType;
      adminApprovalToken?: string;
    }
  ): AnyMDWriteResult {
    const targetAddress = options.targetAddress ?? filePath;
    const exists = fs.existsSync(filePath);
    const preContent = exists ? fs.readFileSync(filePath, 'utf8') : null;
    const preHash = preContent !== null ? this.hashContent(preContent) : null;

    if (this.detectOutsideEdit(filePath, targetAddress) && !options.adminApprovalToken) {
      const blockedReceipt: AuditReceipt = {
        receiptId: `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        runId: options.runId,
        serviceSignature: this.serviceSignature,
        targetAddress,
        preHash,
        postHash: preHash ?? '',
        timestamp: this.nowFn(),
        eventType: 'outside_edit_blocked',
        verified: false
      };
      this.auditLog.push(blockedReceipt);
      return {
        status: 'admin_approval_required',
        outsideEditDetected: true,
        reason: 'File modified outside AnyMD; admin approval required before overwrite.'
      };
    }

    const stamped: Record<string, string> = {
      ...data,
      anymd_signature: this.serviceSignature
    };
    const serialized = this.serializeSimpleYaml(stamped);
    this.writeFileAtomic(filePath, serialized);

    // Self-verify completed write
    const verifiedContent = fs.readFileSync(filePath, 'utf8');
    const postHash = this.hashContent(verifiedContent);
    const expectedHash = this.hashContent(serialized);
    const verified = postHash === expectedHash;

    const receipt: AuditReceipt = {
      receiptId: `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      runId: options.runId,
      serviceSignature: this.serviceSignature,
      targetAddress,
      preHash,
      postHash,
      timestamp: this.nowFn(),
      eventType: options.adminApprovalToken
        ? 'admin_approved'
        : (options.eventType ?? 'write'),
      verified
    };
    this.auditLog.push(receipt);

    return {
      status: 'ok',
      receipt,
      outsideEditDetected: false
    };
  }

  public patchYamlAtomic(
    filePath: string,
    patch: Record<string, string>,
    options: {
      runId: string;
      targetAddress?: string;
      adminApprovalToken?: string;
    }
  ): AnyMDWriteResult {
    const existing = fs.existsSync(filePath) ? this.readYaml(filePath) : {};
    return this.writeYamlAtomic(
      filePath,
      { ...existing, ...patch },
      { ...options, eventType: 'patch' }
    );
  }

  /**
   * YAML variable interpolation supporting named and indexed fields
   * such as ${field3}, ${items[2]}, or ${meta.author}.
   */
  public interpolateYaml(
    template: string,
    data: Record<string, unknown>,
    options: YamlInterpolationOptions = {}
  ): string {
    const strict = options.strict ?? false;
    const missingValue = options.missingValue ?? '';

    return template.replace(/\$\{([^}]+)\}/g, (_match, expr: string) => {
      const value = this.resolvePathExpr(data, expr.trim());
      if (value === undefined || value === null) {
        if (strict) {
          throw new Error(`Missing YAML interpolation variable: ${expr.trim()}`);
        }
        return missingValue;
      }
      return String(value);
    });
  }

  private resolvePathExpr(data: Record<string, unknown>, expr: string): unknown {
    if (expr in data) return data[expr];
    const parts = expr.replace(/\[(\d+)\]/g, '.$1').split('.');
    let current: unknown = data;
    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  public diffCsv(beforeCsv: string, afterCsv: string, keyColumn: string): CsvDiffResult {
    const beforeRows = this.parseCsv(beforeCsv);
    const afterRows = this.parseCsv(afterCsv);
    const beforeMap = new Map(beforeRows.map((r) => [r[keyColumn] ?? '', r]));
    const afterMap = new Map(afterRows.map((r) => [r[keyColumn] ?? '', r]));

    const added: Record<string, string>[] = [];
    const removed: Record<string, string>[] = [];
    const modified: CsvDiffResult['modified'] = [];

    for (const [key, afterRow] of afterMap.entries()) {
      const beforeRow = beforeMap.get(key);
      if (!beforeRow) {
        added.push(afterRow);
      } else {
        const allKeys = new Set([...Object.keys(beforeRow), ...Object.keys(afterRow)]);
        const changedFields = Array.from(allKeys).filter(
          (k) => beforeRow[k] !== afterRow[k]
        );
        if (changedFields.length > 0) {
          modified.push({ key, before: beforeRow, after: afterRow, changedFields });
        }
      }
    }

    for (const [key, beforeRow] of beforeMap.entries()) {
      if (!afterMap.has(key)) {
        removed.push(beforeRow);
      }
    }

    return { added, removed, modified };
  }

  private parseCsv(csv: string): Record<string, string>[] {
    const lines = csv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return [];
    const headers = lines[0].split(',').map((h) => h.trim());
    return lines.slice(1).map((line) => {
      const cols = line.split(',').map((c) => c.trim());
      const row: Record<string, string> = {};
      headers.forEach((h, i) => {
        row[h] = cols[i] ?? '';
      });
      return row;
    });
  }
}
