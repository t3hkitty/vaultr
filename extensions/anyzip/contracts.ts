/**
 * @vaultr/anyzip Plugin Contracts
 * Pseudo-raster-to-vector blueprints, repeating patterns, sketch-to-color layer stacks,
 * cross-media pattern diffing, archive target inspection, and size-reduction telemetry.
 */

export interface AnyZipTelemetry {
  originalBytes: number;
  reducedBytes: number;
  savedBytes: number;
  reductionRatio: number;
  accessTimeMs: number;
}

export type AnyZipLayerStage = 'sketch' | 'ink' | 'flat' | 'shade' | 'color';

export interface AnyZipLayer {
  id: string;
  stage: AnyZipLayerStage;
  source?: string;
  dependsOn?: string[];
  fractalDepth?: number;
}

export interface AnyZipPatternRule {
  id: string;
  targetAddress: string;
  repeatCount: number;
  template: string;
  dependsOn?: string[];
  nestedRef?: string;
  boundaryHints?: string[];
}

export interface AnyZipSlotBinding {
  slotName: string;
  prompt: string;
  intentMarker?: string;
  defaultValue?: string;
}

export interface AnyZipWireframe {
  wireframeId: string;
  canvasAddress: string;
  layers: AnyZipLayer[];
  rules: AnyZipPatternRule[];
  slots: AnyZipSlotBinding[];
  fractalDepth?: number;
  maxFractalDepth?: number;
  nestedRef?: string;
  boundaryHints?: string[];
}

export interface AnyZipDiagnostic {
  code: 'INVALID_ADDRESS' | 'MISSING_LAYER' | 'CYCLIC_RULE' | 'MISSING_TARGET' | 'CYCLIC_NESTED_REF';
  message: string;
  path: string;
}

export interface AnyZipFractalZoomNode {
  depth: number;
  wireframeId: string;
  canvasAddress: string;
  renderedElements: Array<{ ruleId: string; address: string; index: number; rendered: string }>;
  boundaryHints: string[];
}

export interface AnyZipFractalZoomResult {
  wireframeId: string;
  requestedDepth: number;
  resolvedDepth: number;
  maxFractalDepth: number;
  clamped: boolean;
  boundaryHints: string[];
  nodes: AnyZipFractalZoomNode[];
  diagnostics: AnyZipDiagnostic[];
  telemetry: AnyZipTelemetry;
}

export interface AnyZipValidationResult {
  valid: boolean;
  diagnostics: AnyZipDiagnostic[];
  telemetry: AnyZipTelemetry;
}

export interface AnyZipPseudoRasterGrid {
  width: number;
  height: number;
  cells: string[];
  canvasAddress: string;
}

export interface AnyZipBlueprintResult {
  wireframe: AnyZipWireframe;
  compactYaml: string;
  telemetry: AnyZipTelemetry;
}

export interface AnyZipLayerEvaluationResult {
  wireframeId: string;
  canvasAddress: string;
  resolvedLayers: Array<{
    id: string;
    stage: AnyZipLayerStage;
    fractalDepth: number;
    resolvedSource?: string;
  }>;
  expandedElements: Array<{
    ruleId: string;
    address: string;
    index: number;
    rendered: string;
  }>;
  telemetry: AnyZipTelemetry;
}

export interface AnyZipPatternDiffResult {
  addedRules: string[];
  removedRules: string[];
  modifiedRules: string[];
  unchangedRules: string[];
  addedLayers: string[];
  removedLayers: string[];
  addedBoundaryHints: string[];
  removedBoundaryHints: string[];
  telemetry: AnyZipTelemetry;
}

export interface AnyZipArchiveTargetCheck {
  checkedPaths: string[];
  missingTargets: string[];
  missingTargetHints: Record<string, string>;
  corruptTargets: string[];
  healthyTargets: string[];
  telemetry: AnyZipTelemetry;
}

export interface AnyZipSidecarPatch {
  writerId: '@vaultr:anyzip';
  lastUpdatedPt: string;
  pluginMeta: {
    anyzip: {
      wireframe_id: string;
      canvas_address: string;
      original_bytes: number;
      reduced_bytes: number;
      saved_bytes: number;
      reduction_ratio: number;
      created_at: string;
    };
  };
}

export interface AnyZipExtensionState {
  initialized: boolean;
  enabled: boolean;
  parsedCount: number;
  evaluatedCount: number;
}
