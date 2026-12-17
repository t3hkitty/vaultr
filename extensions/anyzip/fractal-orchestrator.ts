import type { AnyZipDiagnostic, AnyZipTelemetry } from './contracts.js';

export interface FractalNode {
  id: string;
  depth: number;
  prompt: string;
  nestedRefs?: string[];
  boundaryHints?: string[];
  output?: string;
}

export type FractalModelAdapter = (params: {
  nodeId: string;
  depth: number;
  prompt: string;
  localContext: string;
  boundaryHints: string[];
}) => Promise<string>;

export interface FractalOrchestratorConfig {
  modelAdapter: FractalModelAdapter;
  maxFractalDepth?: number;
}

export interface FractalDepthPass {
  depth: number;
  expandedNodeIds: string[];
  boundaryHints: string[];
  telemetry: AnyZipTelemetry;
}

export interface FractalRunResult {
  rootId: string;
  requestedDepth: number;
  resolvedDepth: number;
  maxFractalDepth: number;
  clamped: boolean;
  nodes: FractalNode[];
  depthPasses: FractalDepthPass[];
  diagnostics: AnyZipDiagnostic[];
  telemetry: AnyZipTelemetry;
}

function buildTelemetry(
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

/**
 * Model-agnostic Fractal Orchestrator:
 * Wraps any local or remote LLM endpoint (e.g. Ollama qwen2.5-coder:1.5b/3b)
 * using AnyZip's bounded recursive expansion loop (Depth 0 -> 1..N) with cycle guards.
 */
export class FractalOrchestrator {
  private readonly modelAdapter: FractalModelAdapter;
  private readonly defaultMaxDepth: number;

  constructor(config: FractalOrchestratorConfig) {
    this.modelAdapter = config.modelAdapter;
    this.defaultMaxDepth = Math.max(0, config.maxFractalDepth ?? 3);
  }

  public async run(params: {
    rootSeed: FractalNode;
    targetDepth: number;
    maxFractalDepth?: number;
    branches?: Record<string, Omit<FractalNode, 'depth'>>;
  }): Promise<FractalRunResult> {
    const startMs = performance.now();
    const maxFractalDepth = Math.max(0, params.maxFractalDepth ?? this.defaultMaxDepth);
    const clamped = params.targetDepth > maxFractalDepth;
    const effectiveDepth = Math.min(Math.max(0, params.targetDepth), maxFractalDepth);

    const nodes: FractalNode[] = [];
    const depthPasses: FractalDepthPass[] = [];
    const diagnostics: AnyZipDiagnostic[] = [];
    const activeRefs = new Set<string>([params.rootSeed.id]);
    const enc = new TextEncoder();
    const rootBytes = enc.encode(JSON.stringify(params.rootSeed)).length;
    let resolvedDepth = 0;

    let frontier: Array<{ node: FractalNode; localContext: string }> = [
      { node: { ...params.rootSeed, depth: 0 }, localContext: params.rootSeed.prompt }
    ];

    for (let depth = 0; depth <= effectiveDepth && frontier.length > 0; depth++) {
      const passStart = performance.now();
      resolvedDepth = depth;
      const expandedNodeIds: string[] = [];
      const passHints = new Set<string>();
      const nextFrontier: Array<{ node: FractalNode; localContext: string }> = [];
      let passOutputBytes = 0;

      for (const item of frontier) {
        const hints = [...(item.node.boundaryHints ?? [])];
        for (const h of hints) passHints.add(h);

        const output = await this.modelAdapter({
          nodeId: item.node.id,
          depth,
          prompt: item.node.prompt,
          localContext: item.localContext,
          boundaryHints: hints
        });

        const completedNode: FractalNode = { ...item.node, depth, output };
        nodes.push(completedNode);
        expandedNodeIds.push(item.node.id);
        passOutputBytes += enc.encode(output).length;

        if (depth < effectiveDepth) {
          for (const refId of item.node.nestedRefs ?? []) {
            if (activeRefs.has(refId)) {
              diagnostics.push({
                code: 'CYCLIC_NESTED_REF',
                message: `Cyclic nestedRef "${refId}" detected at depth ${depth}.`,
                path: `fractal.${item.node.id}.nestedRefs`
              });
              continue;
            }
            const branch = params.branches?.[refId];
            if (!branch) continue;
            activeRefs.add(refId);
            nextFrontier.push({
              node: { ...branch, depth: depth + 1 },
              localContext: output
            });
          }
        }
      }

      depthPasses.push({
        depth,
        expandedNodeIds,
        boundaryHints: [...passHints],
        telemetry: buildTelemetry(passOutputBytes, rootBytes, passStart)
      });

      frontier = nextFrontier;
    }

    const flattenedBytes = enc.encode(JSON.stringify(nodes)).length;
    return {
      rootId: params.rootSeed.id,
      requestedDepth: params.targetDepth,
      resolvedDepth,
      maxFractalDepth,
      clamped,
      nodes,
      depthPasses,
      diagnostics,
      telemetry: buildTelemetry(flattenedBytes, rootBytes, startMs)
    };
  }
}

export function createFractalOrchestrator(
  config: FractalOrchestratorConfig
): FractalOrchestrator {
  return new FractalOrchestrator(config);
}
