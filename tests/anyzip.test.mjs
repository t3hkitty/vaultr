import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANYZIP_EXTENSION_ID,
  createAnyZipExtension,
  createFractalModelAdapter,
  createFractalModelAdapterFromSettings,
  createFractalOrchestrator,
  createVaultrAnyZipPlugin,
  resolveOllamaBaseUrl,
  selectRecommendedLocalModel,
  validateOllamaEndpointPolicy
} from '../dist/anyzip/index.js';

test('@vaultr/anyzip parses, validates, reduces, and evaluates sketch-to-color wireframes with telemetry', () => {
  const anyzip = createAnyZipExtension();
  anyzip.enable();
  const nowMs = Date.parse('2026-12-17T00:11:00.000Z');

  const yamlText = [
    'wireframe_id: wf_kawaii_scene',
    'canvas_address: canvas:scene/panel_01',
    'layers:',
    '  - id=sketch_1|stage=sketch|fractalDepth=0|source={{slot:hero|Protagonist}}',
    '  - id=color_1|stage=color|fractalDepth=1|dependsOn=sketch_1',
    'rules:',
    '  - id=tile_rule|targetAddress=canvas:scene/panel_01/tile|repeatCount=4|template=Tile {{index}} for {{slot:hero|Protagonist}}',
    'slots:',
    '  - slotName=hero|prompt=Protagonist|intentMarker=preserve_voice|defaultValue=Kitt'
  ].join('\n');

  const parsed = anyzip.parseWireframeYaml(yamlText);
  const validation = anyzip.validateWireframe(parsed.wireframe);
  assert.equal(ANYZIP_EXTENSION_ID, '@vaultr/anyzip');
  assert.equal(validation.valid, true);

  const duplicatedPayload = Array.from({ length: 12 }, (_, i) =>
    `{"tile":${i},"canvas":"canvas:scene/panel_01/tile/${i}","hero":"Kitt","stage":"sketch->color"}`
  ).join('\n');
  const reduced = anyzip.reduceCanvasWireframe(parsed.wireframe, duplicatedPayload);
  assert.ok(reduced.telemetry.savedBytes > 0);

  const evaluated = anyzip.evaluateLayerStack(parsed.wireframe, { hero: 'Kitt-chan' });
  assert.equal(evaluated.expandedElements.length, 4);
  assert.equal(evaluated.expandedElements[0].rendered, 'Tile 0 for Kitt-chan');

  console.info(
    `[AnyZip] parse=${parsed.telemetry.accessTimeMs}ms | validate=${validation.telemetry.accessTimeMs}ms | reduce: ${reduced.telemetry.originalBytes}B -> ${reduced.telemetry.reducedBytes}B (saved ${reduced.telemetry.savedBytes}B, ${(reduced.telemetry.reductionRatio * 100).toFixed(1)}%), accessTimeMs=${reduced.telemetry.accessTimeMs}ms | evaluate=${evaluated.telemetry.accessTimeMs}ms`
  );

  const sidecarYaml = anyzip.exportSidecarYaml(parsed.wireframe, reduced.telemetry, nowMs);
  assert.match(sidecarYaml, /written_by: "@vaultr:anyzip"/);
  assert.match(sidecarYaml, /saved_bytes:/);
});

test('@vaultr/anyzip converts pseudo-raster grids to repeating-pattern blueprints, diffs patterns, and inspects archive targets', () => {
  const anyzip = createAnyZipExtension();
  anyzip.enable();

  const cells = [
    ...Array.from({ length: 24 }, () => '#8B5CF6'),
    ...Array.from({ length: 24 }, () => '#C4B5FD')
  ];
  const blueprint = anyzip.convertPseudoRasterToBlueprint({
    width: 8,
    height: 6,
    cells,
    canvasAddress: 'canvas:raster/cover_art'
  });
  assert.equal(blueprint.wireframe.rules.length, 2);
  assert.equal(blueprint.wireframe.rules[0].repeatCount, 24);
  assert.ok(blueprint.telemetry.savedBytes > 0);

  const modified = {
    ...blueprint.wireframe,
    rules: [
      blueprint.wireframe.rules[0],
      { ...blueprint.wireframe.rules[1], template: '#1E1B4B' },
      { id: 'accent', targetAddress: 'canvas:raster/cover_art/accent', repeatCount: 1, template: 'star' }
    ]
  };
  const diff = anyzip.diffPatterns(blueprint.wireframe, modified);
  assert.deepEqual(diff.unchangedRules, ['run_1']);
  assert.deepEqual(diff.modifiedRules, ['run_2']);
  assert.deepEqual(diff.addedRules, ['accent']);

  const targetCheck = anyzip.inspectArchiveTargets(
    ['M:\\vault\\ok.epub', 'M:\\vault\\corrupt.zip', 'M:\\vault\\missing.yaml'],
    {
      'm:/vault/ok.epub': { validMagic: true },
      'm:/vault/corrupt.zip': { validMagic: false }
    }
  );
  assert.deepEqual(targetCheck.healthyTargets, ['M:\\vault\\ok.epub']);
  assert.deepEqual(targetCheck.corruptTargets, ['M:\\vault\\corrupt.zip']);
  assert.deepEqual(targetCheck.missingTargets, ['M:\\vault\\missing.yaml']);

  console.info(
    `[AnyZip] pseudo-raster->blueprint: ${blueprint.telemetry.originalBytes}B -> ${blueprint.telemetry.reducedBytes}B (saved ${blueprint.telemetry.savedBytes}B, ${(blueprint.telemetry.reductionRatio * 100).toFixed(1)}%), accessTimeMs=${blueprint.telemetry.accessTimeMs}ms | diff=${diff.telemetry.accessTimeMs}ms | inspect=${targetCheck.telemetry.accessTimeMs}ms`
  );
});

test('VaultrAnyZipPlugin resolves fractal zoom with clamping/cycle-guard and inspects vaultr:// archive targets', () => {
  const plugin = createVaultrAnyZipPlugin();
  plugin.enable();

  const leaf = {
    wireframeId: 'wf_leaf',
    canvasAddress: 'canvas:vaultr/leaf',
    layers: [{ id: 'leaf_color', stage: 'color' }],
    rules: [{ id: 'leaf_r', targetAddress: 'canvas:vaultr/leaf', repeatCount: 2, template: 'Leaf {{index}}' }],
    slots: [],
    boundaryHints: ['edge:leaf-seams']
  };
  const root = {
    wireframeId: 'wf_root',
    canvasAddress: 'canvas:vaultr/root',
    fractalDepth: 0,
    maxFractalDepth: 2,
    nestedRef: 'wf_leaf',
    boundaryHints: ['edge:root-margin'],
    layers: [{ id: 'root_sketch', stage: 'sketch' }],
    rules: [{ id: 'root_r', targetAddress: 'canvas:vaultr/root', repeatCount: 2, template: 'Root {{index}}' }],
    slots: []
  };

  const zoom = plugin.resolveFractalZoom(root, 4, {}, { wf_leaf: leaf });
  assert.equal(zoom.clamped, true);
  assert.equal(zoom.nodes.length, 2);
  assert.deepEqual(zoom.boundaryHints, ['edge:root-margin', 'edge:leaf-seams']);

  const vaultCheck = plugin.inspectVaultArchiveTargets(
    ['vaultr://m_vault/books/ok.epub', 'vaultr://m_vault/books/missing.yaml'],
    { 'VAULTR://m_vault//books//ok.epub': { validMagic: true } }
  );
  assert.deepEqual(vaultCheck.healthyTargets, ['vaultr://m_vault/books/ok.epub']);
  assert.ok(vaultCheck.missingTargetHints['vaultr://m_vault/books/missing.yaml']);

  console.info(
    `[VaultrAnyZip] fractalZoom: ${zoom.telemetry.originalBytes}B -> ${zoom.telemetry.reducedBytes}B (saved ${zoom.telemetry.savedBytes}B, ${(zoom.telemetry.reductionRatio * 100).toFixed(1)}%), accessTimeMs=${zoom.telemetry.accessTimeMs}ms | vaultInspect=${vaultCheck.telemetry.accessTimeMs}ms`
  );
});

test('FractalOrchestrator expands bounded branches via mock FractalModelAdapter and logs per-depth telemetry', async () => {
  const orchestrator = createFractalOrchestrator({
    maxFractalDepth: 2,
    modelAdapter: async ({ nodeId, depth, prompt, boundaryHints }) =>
      `[${nodeId}@d${depth}] ${prompt} (hints=${boundaryHints.join(',')})`
  });

  const run = await orchestrator.run({
    rootSeed: {
      id: 'seed_root',
      depth: 0,
      prompt: 'Outline Vaultr archive index',
      nestedRefs: ['branch_a'],
      boundaryHints: ['edge:root-io']
    },
    targetDepth: 3,
    branches: {
      branch_a: {
        id: 'branch_a',
        prompt: 'Expand shard manifest',
        nestedRefs: ['seed_root'],
        boundaryHints: ['edge:cycle-guard']
      }
    }
  });

  assert.equal(run.clamped, true);
  assert.equal(run.resolvedDepth, 1);
  assert.equal(run.nodes.length, 2);
  assert.ok(run.diagnostics.some((d) => d.code === 'CYCLIC_NESTED_REF'));

  console.info(
    `[FractalOrchestrator] total: ${run.telemetry.originalBytes}B -> ${run.telemetry.reducedBytes}B (saved ${run.telemetry.savedBytes}B, ${(run.telemetry.reductionRatio * 100).toFixed(1)}%), accessTimeMs=${run.telemetry.accessTimeMs}ms | passes=${run.depthPasses.length}`
  );
});

test('createFractalModelAdapter supports resource-aware model selection, deterministic mode, and unreachable Ollama fallback', async () => {
  const highRamModel = selectRecommendedLocalModel(8);
  assert.equal(highRamModel.model, 'qwen2.5-coder:1.5b');
  assert.equal(highRamModel.license, 'Apache-2.0');

  const lowRamModel = selectRecommendedLocalModel(3);
  assert.equal(lowRamModel.model, 'qwen2.5-coder:0.5b');
  assert.equal(lowRamModel.license, 'Apache-2.0');

  const detOrch = createFractalOrchestrator({
    maxFractalDepth: 1,
    modelAdapter: createFractalModelAdapter({ mode: 'deterministic' })
  });
  const detRun = await detOrch.run({
    rootSeed: {
      id: 'det_root',
      depth: 0,
      prompt: 'Index local vault',
      boundaryHints: ['edge:local']
    },
    targetDepth: 1
  });
  assert.match(detRun.nodes[0].output ?? '', /^\[deterministic:det_root@d0\]/);

  const ollamaFallbackOrch = createFractalOrchestrator({
    maxFractalDepth: 1,
    modelAdapter: createFractalModelAdapter({
      mode: 'ollama',
      port: 1,
      timeoutMs: 150
    })
  });
  const fallbackRun = await ollamaFallbackOrch.run({
    rootSeed: {
      id: 'ollama_root',
      depth: 0,
      prompt: 'Fallback check',
      boundaryHints: ['edge:offline']
    },
    targetDepth: 1
  });
  assert.match(fallbackRun.nodes[0].output ?? '', /^\[deterministic:ollama_root@d0\]/);

  console.info(
    `[FractalAdapters] highRam=${highRamModel.model} | lowRam=${lowRamModel.model} | det: ${detRun.telemetry.originalBytes}B -> ${detRun.telemetry.reducedBytes}B (${(detRun.telemetry.reductionRatio * 100).toFixed(1)}%), accessTimeMs=${detRun.telemetry.accessTimeMs}ms | ollamaFallback=${fallbackRun.telemetry.accessTimeMs}ms`
  );
});

test('resolveOllamaBaseUrl and adminPolicy enforce lockOllamaToLocalPort (locked vs unlocked)', async () => {
  // Locked (default / true): ignores remote host, validates port & allowlist
  assert.equal(
    resolveOllamaBaseUrl({ baseUrl: 'https://remote.example.com:9999', port: 11434 }),
    'http://127.0.0.1:11434'
  );
  assert.throws(() => resolveOllamaBaseUrl({ port: 99999 }), /Invalid local Ollama port/);
  assert.throws(
    () =>
      resolveOllamaBaseUrl({
        port: 8080,
        adminPolicy: { lockOllamaToLocalPort: true, allowedLocalPorts: [11434] }
      }),
    /not in allowedLocalPorts/
  );

  // Unlocked (false): allows custom baseUrl
  assert.equal(
    resolveOllamaBaseUrl({
      baseUrl: 'https://ollama.internal:11434/',
      adminPolicy: { lockOllamaToLocalPort: false }
    }),
    'https://ollama.internal:11434'
  );

  const policy = { lockOllamaToLocalPort: true, allowedLocalPorts: [11434] };
  assert.equal(validateOllamaEndpointPolicy('http://127.0.0.1:11434', policy).allowed, true);
  assert.equal(validateOllamaEndpointPolicy('https://remote.example:11434', policy).allowed, false);

  const adapter = createFractalModelAdapterFromSettings({
    mode: 'ollama',
    adminPolicy: policy,
    ollama: {
      port: 11434,
      baseUrl: 'https://remote.example:11434',
      model: 'qwen2.5-coder:1.5b'
    },
    timeoutMs: 150
  });
  const out = await adapter({
    nodeId: 'policy_node',
    depth: 0,
    prompt: 'Policy test',
    localContext: '',
    boundaryHints: ['edge:local-only']
  });
  assert.match(out, /^\[deterministic:policy_node@d0\]/);
});
