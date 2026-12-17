import type {
  AnyZipArchiveTargetCheck,
  AnyZipBlueprintResult,
  AnyZipDiagnostic,
  AnyZipExtensionState,
  AnyZipFractalZoomNode,
  AnyZipFractalZoomResult,
  AnyZipLayer,
  AnyZipLayerEvaluationResult,
  AnyZipLayerStage,
  AnyZipPatternDiffResult,
  AnyZipPatternRule,
  AnyZipPseudoRasterGrid,
  AnyZipSidecarPatch,
  AnyZipSlotBinding,
  AnyZipTelemetry,
  AnyZipValidationResult,
  AnyZipWireframe
} from './contracts.js';

export const ANYZIP_EXTENSION_ID = '@vaultr/anyzip' as const;
export const ANYZIP_WRITER_ID = '@vaultr:anyzip' as const;

export function formatPacificZettelTimestamp(nowMs = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(nowMs));
  const get = (t: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === t)?.value ?? '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}${get('month')}${get('day')}-${hour}${get('minute')}`;
}

export function normalizeVaultrPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const collapsed = /^vaultr:\/\//i.test(trimmed)
    ? `vaultr://${trimmed.slice('vaultr://'.length).replace(/\/{2,}/g, '/')}`
    : trimmed.replace(/\/{2,}/g, '/');
  return collapsed.toLowerCase();
}

function measureTelemetry(
  originalBytes: number,
  reducedBytes: number,
  startMs: number
): AnyZipTelemetry {
  const savedBytes = Math.max(0, originalBytes - reducedBytes);
  const reductionRatio = originalBytes > 0 ? savedBytes / originalBytes : 0;
  return {
    originalBytes,
    reducedBytes,
    savedBytes,
    reductionRatio,
    accessTimeMs: Math.max(0, Number((performance.now() - startMs).toFixed(3)))
  };
}

export class AnyZipExtension {
  private initialized = false;
  private enabled = false;
  private parsedCount = 0;
  private evaluatedCount = 0;

  public init(): void {
    this.initialized = true;
  }

  public enable(): void {
    if (!this.initialized) this.init();
    this.enabled = true;
  }

  public disable(): void {
    this.enabled = false;
  }

  public destroy(): void {
    this.enabled = false;
    this.initialized = false;
    this.parsedCount = 0;
    this.evaluatedCount = 0;
  }

  public getState(): Readonly<AnyZipExtensionState> {
    return {
      initialized: this.initialized,
      enabled: this.enabled,
      parsedCount: this.parsedCount,
      evaluatedCount: this.evaluatedCount
    };
  }

  public parseWireframeYaml(yamlText: string): {
    wireframe: AnyZipWireframe;
    telemetry: AnyZipTelemetry;
  } {
    const startMs = performance.now();
    this.parsedCount += 1;

    let wireframeId = 'wf_default';
    let canvasAddress = '';
    const layers: AnyZipLayer[] = [];
    const rules: AnyZipPatternRule[] = [];
    const slots: AnyZipSlotBinding[] = [];

    let section: 'none' | 'layers' | 'rules' | 'slots' = 'none';
    for (const rawLine of yamlText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line === '---') continue;
      if (line.startsWith('wireframe_id:')) {
        wireframeId = line.slice('wireframe_id:'.length).trim().replace(/^["']|["']$/g, '');
      } else if (line.startsWith('canvas_address:')) {
        canvasAddress = line.slice('canvas_address:'.length).trim().replace(/^["']|["']$/g, '');
      } else if (line === 'layers:') {
        section = 'layers';
      } else if (line === 'rules:') {
        section = 'rules';
      } else if (line === 'slots:') {
        section = 'slots';
      } else if (line.startsWith('- ')) {
        const item = line.slice(2).trim();
        const parts = Object.fromEntries(
          item.split(/\|(?![^{]*\}\})/).map((kv) => {
            const idx = kv.indexOf('=');
            return idx === -1
              ? [kv.trim(), '']
              : [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
          })
        );
        if (section === 'layers') {
          layers.push({
            id: parts.id ?? `layer_${layers.length + 1}`,
            stage: (parts.stage as AnyZipLayerStage) ?? 'sketch',
            source: parts.source,
            dependsOn: parts.dependsOn ? parts.dependsOn.split(',').filter(Boolean) : undefined,
            fractalDepth: parts.fractalDepth ? Number(parts.fractalDepth) : 0
          });
        } else if (section === 'rules') {
          rules.push({
            id: parts.id ?? `rule_${rules.length + 1}`,
            targetAddress: parts.targetAddress ?? canvasAddress,
            repeatCount: Math.max(1, Number(parts.repeatCount ?? 1)),
            template: parts.template ?? '',
            dependsOn: parts.dependsOn ? parts.dependsOn.split(',').filter(Boolean) : undefined
          });
        } else if (section === 'slots') {
          slots.push({
            slotName: parts.slotName ?? `slot_${slots.length + 1}`,
            prompt: parts.prompt ?? '',
            intentMarker: parts.intentMarker,
            defaultValue: parts.defaultValue
          });
        }
      }
    }

    const wireframe: AnyZipWireframe = { wireframeId, canvasAddress, layers, rules, slots };
    const origBytes = new TextEncoder().encode(yamlText).length;
    return {
      wireframe,
      telemetry: measureTelemetry(origBytes, origBytes, startMs)
    };
  }

  public validateWireframe(wireframe: AnyZipWireframe): AnyZipValidationResult {
    const startMs = performance.now();
    const diagnostics: AnyZipDiagnostic[] = [];

    if (!wireframe.canvasAddress.startsWith('canvas:')) {
      diagnostics.push({
        code: 'INVALID_ADDRESS',
        message: `Invalid canvasAddress "${wireframe.canvasAddress}"; must start with "canvas:".`,
        path: 'canvasAddress'
      });
    }

    const layerIds = new Set(wireframe.layers.map((l) => l.id));
    for (const layer of wireframe.layers) {
      for (const dep of layer.dependsOn ?? []) {
        if (!layerIds.has(dep)) {
          diagnostics.push({
            code: 'MISSING_LAYER',
            message: `Layer "${layer.id}" depends on missing layer "${dep}".`,
            path: `layers.${layer.id}.dependsOn`
          });
        }
      }
    }

    const ruleMap = new Map(wireframe.rules.map((r) => [r.id, r]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      const rule = ruleMap.get(id);
      for (const dep of rule?.dependsOn ?? []) {
        if (hasCycle(dep)) return true;
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };

    for (const rule of wireframe.rules) {
      if (!rule.targetAddress.startsWith('canvas:')) {
        diagnostics.push({
          code: 'INVALID_ADDRESS',
          message: `Rule "${rule.id}" has invalid targetAddress "${rule.targetAddress}".`,
          path: `rules.${rule.id}.targetAddress`
        });
      }
      if (hasCycle(rule.id)) {
        diagnostics.push({
          code: 'CYCLIC_RULE',
          message: `Cyclic dependency detected involving rule "${rule.id}".`,
          path: `rules.${rule.id}.dependsOn`
        });
      }
    }

    const bytes = new TextEncoder().encode(JSON.stringify(wireframe)).length;
    return {
      valid: diagnostics.length === 0,
      diagnostics,
      telemetry: measureTelemetry(bytes, bytes, startMs)
    };
  }

  public convertPseudoRasterToBlueprint(
    grid: AnyZipPseudoRasterGrid,
    wireframeId = 'wf_raster_blueprint'
  ): AnyZipBlueprintResult {
    const startMs = performance.now();
    const rawRasterJson = JSON.stringify(grid);

    // Run-length / repeating-pattern compression of pseudo-raster cells
    const runs: Array<{ token: string; count: number }> = [];
    for (const cell of grid.cells) {
      const last = runs[runs.length - 1];
      if (last && last.token === cell) {
        last.count += 1;
      } else {
        runs.push({ token: cell, count: 1 });
      }
    }

    const rules: AnyZipPatternRule[] = runs.map((r, idx) => ({
      id: `run_${idx + 1}`,
      targetAddress: `${grid.canvasAddress}/run_${idx + 1}`,
      repeatCount: r.count,
      template: r.token
    }));

    const wireframe: AnyZipWireframe = {
      wireframeId,
      canvasAddress: grid.canvasAddress,
      layers: [
        { id: 'sketch_base', stage: 'sketch', fractalDepth: 0 },
        { id: 'color_final', stage: 'color', dependsOn: ['sketch_base'], fractalDepth: 1 }
      ],
      rules,
      slots: []
    };

    const reduced = this.reduceCanvasWireframe(wireframe, rawRasterJson);
    return {
      wireframe,
      compactYaml: reduced.compactYaml,
      telemetry: {
        ...reduced.telemetry,
        accessTimeMs: Math.max(0, Number((performance.now() - startMs).toFixed(3)))
      }
    };
  }

  public reduceCanvasWireframe(
    wireframe: AnyZipWireframe,
    duplicatedPayloadText: string
  ): AnyZipBlueprintResult {
    const startMs = performance.now();
    const compactYaml = [
      '---',
      `wireframe_id: "${wireframe.wireframeId}"`,
      `canvas_address: "${wireframe.canvasAddress}"`,
      'layers:',
      ...wireframe.layers.map(
        (l) => `  - id=${l.id}|stage=${l.stage}|fractalDepth=${l.fractalDepth ?? 0}`
      ),
      'rules:',
      ...wireframe.rules.map(
        (r) =>
          `  - id=${r.id}|targetAddress=${r.targetAddress}|repeatCount=${r.repeatCount}|template=${r.template}`
      ),
      'slots:',
      ...wireframe.slots.map(
        (s) =>
          `  - slotName=${s.slotName}|prompt=${s.prompt}|defaultValue=${s.defaultValue ?? ''}`
      ),
      '---'
    ].join('\n');

    const enc = new TextEncoder();
    const originalBytes = enc.encode(duplicatedPayloadText).length;
    const reducedBytes = enc.encode(compactYaml).length;

    return {
      wireframe,
      compactYaml,
      telemetry: measureTelemetry(originalBytes, reducedBytes, startMs)
    };
  }

  public evaluateLayerStack(
    wireframe: AnyZipWireframe,
    slotValues: Record<string, string> = {}
  ): AnyZipLayerEvaluationResult {
    const startMs = performance.now();
    this.evaluatedCount += 1;

    const slotDefaults = new Map(
      wireframe.slots.map((s) => [s.slotName, s.defaultValue ?? `[${s.prompt}]`])
    );
    const resolveTemplate = (tpl: string, index: number): string =>
      tpl
        .replace(/\{\{index\}\}/g, String(index))
        .replace(/\{\{slot:([^|}]+)(?:\|([^}]+))?\}\}/g, (_m, name: string, prompt?: string) => {
          return slotValues[name] ?? slotDefaults.get(name) ?? `[${prompt ?? name}]`;
        });

    const resolvedLayers = wireframe.layers.map((l) => ({
      id: l.id,
      stage: l.stage,
      fractalDepth: l.fractalDepth ?? 0,
      resolvedSource: l.source ? resolveTemplate(l.source, 0) : undefined
    }));

    const expandedElements: AnyZipLayerEvaluationResult['expandedElements'] = [];
    for (const rule of wireframe.rules) {
      for (let i = 0; i < rule.repeatCount; i++) {
        expandedElements.push({
          ruleId: rule.id,
          address: `${rule.targetAddress}/${i}`,
          index: i,
          rendered: resolveTemplate(rule.template, i)
        });
      }
    }

    const enc = new TextEncoder();
    const compactBytes = enc.encode(JSON.stringify(wireframe)).length;
    const expandedBytes = enc.encode(JSON.stringify({ resolvedLayers, expandedElements })).length;

    return {
      wireframeId: wireframe.wireframeId,
      canvasAddress: wireframe.canvasAddress,
      resolvedLayers,
      expandedElements,
      telemetry: measureTelemetry(expandedBytes, compactBytes, startMs)
    };
  }

  public diffPatterns(
    before: AnyZipWireframe,
    after: AnyZipWireframe
  ): AnyZipPatternDiffResult {
    const startMs = performance.now();
    const beforeMap = new Map(before.rules.map((r) => [r.id, r]));
    const afterMap = new Map(after.rules.map((r) => [r.id, r]));

    const addedRules: string[] = [];
    const removedRules: string[] = [];
    const modifiedRules: string[] = [];
    const unchangedRules: string[] = [];

    for (const [id, rule] of afterMap) {
      const prev = beforeMap.get(id);
      if (!prev) {
        addedRules.push(id);
      } else if (
        prev.template !== rule.template ||
        prev.repeatCount !== rule.repeatCount ||
        prev.targetAddress !== rule.targetAddress
      ) {
        modifiedRules.push(id);
      } else {
        unchangedRules.push(id);
      }
    }
    for (const id of beforeMap.keys()) {
      if (!afterMap.has(id)) removedRules.push(id);
    }

    const beforeLayerIds = new Set(before.layers.map((l) => l.id));
    const afterLayerIds = new Set(after.layers.map((l) => l.id));
    const addedLayers = [...afterLayerIds].filter((id) => !beforeLayerIds.has(id));
    const removedLayers = [...beforeLayerIds].filter((id) => !afterLayerIds.has(id));

    const beforeHints = new Set(before.boundaryHints ?? []);
    const afterHints = new Set(after.boundaryHints ?? []);
    const addedBoundaryHints = [...afterHints].filter((h) => !beforeHints.has(h));
    const removedBoundaryHints = [...beforeHints].filter((h) => !afterHints.has(h));

    const bytes = new TextEncoder().encode(JSON.stringify({ before, after })).length;
    return {
      addedRules,
      removedRules,
      modifiedRules,
      unchangedRules,
      addedLayers,
      removedLayers,
      addedBoundaryHints,
      removedBoundaryHints,
      telemetry: measureTelemetry(bytes, bytes, startMs)
    };
  }

  public resolveFractalZoom(
    wireframe: AnyZipWireframe,
    targetDepth: number,
    slotValues: Record<string, string> = {},
    subBlueprints: Record<string, AnyZipWireframe> = {}
  ): AnyZipFractalZoomResult {
    const startMs = performance.now();
    const maxFractalDepth = Math.max(0, wireframe.maxFractalDepth ?? 3);
    const clamped = targetDepth > maxFractalDepth;
    const effectiveDepth = Math.min(Math.max(0, targetDepth), maxFractalDepth);

    const nodes: AnyZipFractalZoomNode[] = [];
    const diagnostics: AnyZipDiagnostic[] = [];
    const allBoundaryHints = new Set<string>(wireframe.boundaryHints ?? []);
    const activeRefs = new Set<string>([wireframe.wireframeId]);
    let resolvedDepth = 0;

    const visit = (current: AnyZipWireframe, depth: number): void => {
      resolvedDepth = Math.max(resolvedDepth, depth);
      const evalRes = this.evaluateLayerStack(current, slotValues);
      const hints = [...(current.boundaryHints ?? [])];
      for (const h of hints) allBoundaryHints.add(h);

      nodes.push({
        depth,
        wireframeId: current.wireframeId,
        canvasAddress: current.canvasAddress,
        renderedElements: evalRes.expandedElements,
        boundaryHints: hints
      });

      if (depth >= effectiveDepth) return;

      const childRefs: string[] = [];
      if (current.nestedRef) childRefs.push(current.nestedRef);
      for (const r of current.rules) {
        if (r.nestedRef) childRefs.push(r.nestedRef);
        for (const h of r.boundaryHints ?? []) allBoundaryHints.add(h);
      }

      for (const refId of childRefs) {
        if (activeRefs.has(refId)) {
          diagnostics.push({
            code: 'CYCLIC_NESTED_REF',
            message: `Cyclic nestedRef detected: "${refId}" at depth ${depth}.`,
            path: `fractal.${current.wireframeId}.nestedRef`
          });
          continue;
        }
        const sub = subBlueprints[refId];
        if (!sub) continue;
        activeRefs.add(refId);
        visit(sub, depth + 1);
        activeRefs.delete(refId);
      }
    };

    visit(wireframe, wireframe.fractalDepth ?? 0);

    const enc = new TextEncoder();
    const originalBytes = enc.encode(JSON.stringify(nodes)).length;
    const reducedBytes = enc.encode(JSON.stringify(wireframe)).length;

    return {
      wireframeId: wireframe.wireframeId,
      requestedDepth: targetDepth,
      resolvedDepth,
      maxFractalDepth,
      clamped,
      boundaryHints: [...allBoundaryHints],
      nodes,
      diagnostics,
      telemetry: measureTelemetry(originalBytes, reducedBytes, startMs)
    };
  }

  public inspectVaultArchiveTargets(
    declaredTargets: string[],
    availableEntries: Record<string, { validMagic: boolean }>
  ): AnyZipArchiveTargetCheck {
    return this.inspectArchiveTargets(declaredTargets, availableEntries);
  }

  public inspectArchiveTargets(
    declaredTargets: string[],
    availableEntries: Record<string, { validMagic: boolean }>
  ): AnyZipArchiveTargetCheck {
    const startMs = performance.now();
    const normalizedAvailable = new Map<string, { validMagic: boolean }>();
    for (const [k, v] of Object.entries(availableEntries)) {
      normalizedAvailable.set(normalizeVaultrPath(k), v);
    }

    const missingTargets: string[] = [];
    const missingTargetHints: Record<string, string> = {};
    const corruptTargets: string[] = [];
    const healthyTargets: string[] = [];

    for (const target of declaredTargets) {
      const norm = normalizeVaultrPath(target);
      const entry = normalizedAvailable.get(norm);
      if (!entry) {
        missingTargets.push(target);
        missingTargetHints[target] = `Normalized key "${norm}" not found in archive index; dispatch S&R or verify mount.`;
      } else if (!entry.validMagic) {
        corruptTargets.push(target);
      } else {
        healthyTargets.push(target);
      }
    }

    const bytes = new TextEncoder().encode(JSON.stringify(declaredTargets)).length;
    return {
      checkedPaths: declaredTargets,
      missingTargets,
      missingTargetHints,
      corruptTargets,
      healthyTargets,
      telemetry: measureTelemetry(bytes, bytes, startMs)
    };
  }

  public buildSidecarPatch(
    wireframe: AnyZipWireframe,
    telemetry: AnyZipTelemetry,
    nowMs = Date.now()
  ): AnyZipSidecarPatch {
    const lastUpdatedPt = formatPacificZettelTimestamp(nowMs);
    return {
      writerId: ANYZIP_WRITER_ID,
      lastUpdatedPt,
      pluginMeta: {
        anyzip: {
          wireframe_id: wireframe.wireframeId,
          canvas_address: wireframe.canvasAddress,
          original_bytes: telemetry.originalBytes,
          reduced_bytes: telemetry.reducedBytes,
          saved_bytes: telemetry.savedBytes,
          reduction_ratio: Number(telemetry.reductionRatio.toFixed(4)),
          created_at: lastUpdatedPt
        }
      }
    };
  }

  public exportSidecarYaml(
    wireframe: AnyZipWireframe,
    telemetry: AnyZipTelemetry,
    nowMs = Date.now()
  ): string {
    const patch = this.buildSidecarPatch(wireframe, telemetry, nowMs);
    const az = patch.pluginMeta.anyzip;
    return [
      '---',
      `last_updated_pt: "${patch.lastUpdatedPt}"`,
      `written_by: "${patch.writerId}"`,
      'plugin_meta:',
      '  anyzip:',
      `    wireframe_id: "${az.wireframe_id}"`,
      `    canvas_address: "${az.canvas_address}"`,
      `    original_bytes: ${az.original_bytes}`,
      `    reduced_bytes: ${az.reduced_bytes}`,
      `    saved_bytes: ${az.saved_bytes}`,
      `    reduction_ratio: ${az.reduction_ratio}`,
      `    created_at: "${az.created_at}"`,
      '---',
      ''
    ].join('\n');
  }
}

export { AnyZipExtension as VaultrAnyZipPlugin };

export function createAnyZipExtension(): AnyZipExtension {
  return new AnyZipExtension();
}

export function createVaultrAnyZipPlugin(): AnyZipExtension {
  return new AnyZipExtension();
}

export type * from './contracts.js';
export * from './fractal-orchestrator.js';
export * from './fractal-adapters.js';
export * from './projection-links.js';
export * from './android-projection.js';
