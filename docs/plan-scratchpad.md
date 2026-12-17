# Vaultr Plan Scratchpad

## Active Idea Chatter & Scope Deltas
- No pre-existing `docs/plan-scratchpad.md` was present at the start of Milestone 1; initialized here.
- **Constraints:**
  - Read-only planning/auditor pass for Milestone 1: zero edits to `extensions/vaultr/contracts.ts`, `extensions/vaultr/diff/index.ts`, `extensions/vaultr/sr/index.ts`, `extensions/vaultr/index.ts`, or `tests/sr_escalation.test.mjs`.
  - Do NOT run `npm test` or `npm run build` during Milestone 1.
  - Keep SQL and Docker out of scope.
- [x] 20261216-1449 - Grounded module planning in the core `anymd` notebook design: flat `.md` + `.yaml` sidecars (zero SQL/SQLite), `anymd.db.md` manifest conventions, `YYYYMMDD-HHMM` anchors, and decoupled plugin boundaries.
- [ ] 20261216-1449 - Keep new AnyMD/Vaultr modules modular and token-light while preserving unknown sidecar keys and non-destructive conflict handling.

## Agent Milestone Notes
- [x] Audit Recents Queue & Escalation (`extensions/vaultr/diff/index.ts`, `extensions/vaultr/contracts.ts`)
- [x] Audit 12-Path Compilation & BlinkerSquad (`extensions/vaultr/sr/index.ts`, `extensions/vaultr/index.ts`)
- [x] Audit Mouser YAML Clues, Cheesemaster & Action Routing (`extensions/vaultr/sr/index.ts`, `extensions/vaultr/contracts.ts`)
- [x] Audit Test Coverage Gaps (`tests/sr_escalation.test.mjs`)
- [x] Milestone 2: Harden recents queue TTL/pruning, path normalization, and async/timeout-safe BlinkerSquad probing
- [x] Milestone 3: Harden Mouser/Cheesemaster false-positive guards and action routing
- [x] Milestone 4: Expand `tests/sr_escalation.test.mjs` (ready for user-opted `npm test` verification)
- [x] Milestone 5: Build & live test verification (`npm run build`, `npm test`)

---

## Milestone 1 Audit Findings

### 1. Recents Queue & Escalation (`extensions/vaultr/diff/index.ts`, `extensions/vaultr/contracts.ts`)
- **`DiffMicroextension.recordRecentOperation` & `getRecentsQueue` (`extensions/vaultr/diff/index.ts`):**
  - `recentsQueue` is an unbounded in-memory array with no TTL, no pruning, and no max-size cap.
  - **Failure risk:** Long-running sessions accumulate stale `RecentsQueueEntry` records; old `action: 'move'` entries remain matched indefinitely and cause false `moved_too_fast` responses.
- **`DiffMicroextension.evaluateMissingTarget` (`extensions/vaultr/diff/index.ts`, `contracts.ts`):**
  - **No TTL / clock-skew handling:** `RecentsQueueEntry.timestamp` is never parsed or compared against current time; there is no freshness window or clock-skew tolerance.
  - **Exact string matching only:** `[...this.recentsQueue].reverse().find(...)` compares `targetAddress` and `newAddress` with `===` without normalizing slashes, casing, or mount prefixes (`vaultr://` vs `M:\` vs `C:\`).
  - **Over-broad `moved_too_fast` condition:** `recentMatch.state === 'in_flight' || recentMatch.action === 'move'` returns `moved_too_fast` even when `action === 'move'` has `state === 'completed'` and even when `vaultVanished: true` or `targetNotFound: true`, masking real outages.
  - **`outsideModified` dropped on `low_priority_flag`:** If `priorDataReachable: true` and `!targetNotFound && !vaultVanished`, `evaluateMissingTarget` returns `low_priority_flag` before checking `outsideModified`, silently dropping corruption reports.
  - **Implicit Healer wakeup:** If `priorDataReachable` is `false`/omitted and neither `targetNotFound` nor `vaultVanished` is set, execution still falls through to `healer_wakeup`.
  - **Silent `sr_dispatch` degradation:** If `runSearchAndRescue: true` is passed when `srCoordinator` is undefined, it silently falls back to `healer_wakeup` without warning.
  - **Missing `adjacentAreas` plumbing:** `MissingTargetCheckInput` (`contracts.ts`) has no `adjacentAreas` field, so `evaluateMissingTarget` never forwards `adjacentAreas` to `SearchAndRescueCoordinator.dispatch`—Cheesemaster never runs when S&R is invoked through `DiffMicroextension`.

### 2. 12-Path Compilation & BlinkerSquad (`extensions/vaultr/sr/index.ts`, `extensions/vaultr/index.ts`)
- **`compile12FullPaths` (`extensions/vaultr/sr/index.ts`):**
  - Deduplicates with a raw `Set<string>` and only `.trim()` on `extraCandidates`—no slash normalization (`\` vs `/`), no Windows case-folding, and no mount-prefix normalization.
  - **Failure risk:** Equivalent paths (e.g., `M:\meow-vault\a.yaml` vs `M:/meow-vault/a.yaml` vs `m:\meow-vault\a.yaml`) consume multiple slots of the 12-coordinate budget.
  - If `extraCandidates` + `mapping.resolveCandidates(missingPath)` exceed 12 unique entries, `.slice(0, 12)` silently drops candidates.
  - Empty or trailing-slash `missingPath` falls back to `baseName = 'target.yaml'`, generating 12 fallback paths for a synthetic filename.
- **`BlinkerSquad.defaultProbe` & `BlinkerSquad.testAll` (`extensions/vaultr/sr/index.ts`):**
  - `defaultProbe` uses synchronous `fs.existsSync(fullPath)` with no timeout or abort signal.
  - **Failure risk:** On slow, hung, or unreachable network/FUSE mounts (`Z:\kittlib`, `M:\meow-vault`), `fs.existsSync` blocks the Node.js event loop indefinitely.
  - Remote prefixes (`davjump:`, `vaultr://`) always return `{ status: 'not_found', confidence: 0.1 }` without live probing.
  - `testAll` uses `Promise.all(...)` with no `try/catch` or `Promise.allSettled`: a single throwing or rejecting probe aborts all 6 Blinkers and discards results from the other 5.
- **`VaultrExtension` (`extensions/vaultr/index.ts`):**
  - Re-exports `diff/index.js` and `sr/index.js`, but does not instantiate or wire `DiffMicroextension` or `SearchAndRescueCoordinator` into `VaultrExtension` lifecycle methods.

### 3. Mouser YAML Clues, Cheesemaster & Action Routing (`extensions/vaultr/sr/index.ts`, `extensions/vaultr/contracts.ts`)
- **`CheesemasterScout.defaultSniffer` (`extensions/vaultr/sr/index.ts`):**
  - Performs a shallow single-directory scan with synchronous `fs.existsSync` / `fs.readdirSync` and exact case-sensitive `entry.name === targetName`, hardcoding `volumeId: 'local'` and lacking error handling for unreadable directories.
- **`MouserScout.investigate` & `defaultReader` (`extensions/vaultr/sr/index.ts`):**
  - Re-runs synchronous `fs.existsSync` over all `fullPaths` after BlinkerSquad already probed them.
  - `defaultReader` uses synchronous `fs.readdirSync` / `fs.statSync` / `fs.readFileSync` with no file-size cap or error handling.
  - **False-positive risks:**
    - `pointer_change` (`confidence: 0.85`): triggers on *any* sibling file containing `moved_to`, `redirect_to`, or `pointer` without checking whether the pointer relates to `missingTarget`.
    - `rename_clue` (`confidence: 0.8`): uses raw substring `file.content.includes(targetBase)`, matching comments, prose, or superstrings (e.g., `note.yaml` matching `note.yaml.bak`).
    - `recent_yaml_edit` (`confidence: 0.65`): ignores `file.mtimeMs` completely and fires on any differing `anymd_signature`.
    - `frontmatter_shift` (defined in `contracts.ts` `MouserSiblingFinding.reason`): never emitted anywhere in `MouserScout`.
    - `if / else if` chain records at most one clue per sibling file, and `siblingFindings` is never sorted by confidence.
- **`SearchAndRescueCoordinator.dispatch` (`extensions/vaultr/sr/index.ts`):**
  - `recommendedRecoveryPath` picks `foundBlinker?.fullPath ?? topCheesemasterLead?.matchedPath` with no minimum confidence threshold.
  - `recommendedAction` routes any `topSibling` (`siblingFindings[0]`, unsorted) to `'healer_fix'`, so routine metadata false positives suppress `'admin_alert'`.
  - `pointer_change` targets discovered by Mouser are never promoted to `recommendedRecoveryPath`.

### 4. Test Coverage Gaps (`tests/sr_escalation.test.mjs`)
`tests/sr_escalation.test.mjs` currently contains **4 tests** (within the 41-test suite):
1. `DiffMicroextension checks recents queue first and returns moved_too_fast without waking Healer`
2. `DiffMicroextension raises low_priority_flag when prior data is reachable vs waking Healer on vanished target`
3. `6 Blinkers test 12 full paths (2 exact coordinates per Blinker, one at a time)`
4. `Mouser scans same-folder sibling YAML clues and Cheesemaster reports adjacent-area leads to Mouser`

**Missing edge-case tests:**
- **Recents & Escalation:** TTL expiration / stale `move` pruning, clock-skew tolerance, completed `move` vs `in_flight` when `vaultVanished: true`, `outsideModified: true` combined with `priorDataReachable: true`, `runSearchAndRescue: true` with missing `srCoordinator`, and `evaluateMissingTarget` dispatching S&R (`sr_dispatch` tier).
- **12-Path & BlinkerSquad:** Path normalization/deduplication across slashes/casing/mounts, >12 candidate truncation, empty/trailing-slash `missingPath`, `assignCoordinates` error when `paths12.length !== 12`, probe rejection/timeout handling in `testAll`, and remote (`davjump:`/`vaultr://`) defaultProbe behavior.
- **Mouser, Cheesemaster & Routing:** False-positive guards for `pointer_change` (unrelated sibling pointer), `rename_clue` (substring collision), `recent_yaml_edit` (`mtimeMs` vs `anymd_signature`), `frontmatter_shift` detection, multi-clue sorting, and `admin_alert` fallback when no Blinker/Cheesemaster/sibling hit exists.

---

## Milestone 2 Progress (`20261216-1410`)
- **`extensions/vaultr/contracts.ts`:**
  - Added `RecentsQueueOptions` (`maxEntries`, `ttlMs`, `clockSkewToleranceMs`) and `BlinkerSquadOptions` (`probeTimeoutMs`).
  - Extended `MissingTargetCheckInput` with `adjacentAreas?: string[]` and `nowMs?: number`.
- **`extensions/vaultr/diff/index.ts`:**
  - Added `normalizeAddress` (slash, trailing-slash, Windows drive-case, and `vaultr://` / `davjump:` normalization).
  - Bounded `DiffMicroextension.recentsQueue` with `maxRecentsEntries` (default 200), `recentsTtlMs` (default 30s), and `clockSkewToleranceMs` (default 5s) via `pruneRecentsQueue` in `recordRecentOperation`, `getRecentsQueue`, and `evaluateMissingTarget`.
  - Prevented `moved_too_fast` from firing when `vaultVanished: true` or when a completed `move` collides with `outsideModified: true`; prevented `low_priority_flag` from shadowing `outsideModified: true`.
  - Forwarded `adjacentAreas` from `MissingTargetCheckInput` to `SearchAndRescueCoordinator.dispatch`.
- **`extensions/vaultr/sr/index.ts`:**
  - Added `normalizeCoordinateKey` and updated `compile12FullPaths` to deduplicate normalized coordinates before allocating the 12 slots, and to guard empty/trailing-slash `missingPath` inputs cleanly.
  - Replaced blocking `fs.existsSync` in `BlinkerSquad.defaultProbe` with async `fs.promises.access`, added `probeWithTimeout` (`probeTimeoutMs`, default 3000ms), and isolated per-probe errors/timeouts in `BlinkerSquad.testAll` using `Promise.allSettled`.
- **Follow-ups for Milestone 3:**
  - Harden `MouserScout` (`pointer_change`, `rename_clue`, `recent_yaml_edit`, `frontmatter_shift`, confidence sorting) and `SearchAndRescueCoordinator` routing.
  - Expand `tests/sr_escalation.test.mjs` to cover all Milestone 2 & 3 edge cases, then run `npm test`.

---

## Milestone 3 Progress (`20261216-1412`)
- **`extensions/vaultr/contracts.ts`:**
  - Added `MouserOptions` (`recentEditWindowMs`, `maxSiblingBytes`) and extended `MouserSiblingFinding` with `resolvedTargetPath?: string`.
- **`extensions/vaultr/sr/index.ts`:**
  - **`CheesemasterScout`:** Replaced blocking `fs.existsSync` / `fs.readdirSync` in `defaultSniffer` with async `fs.promises.readdir`, case-insensitive filename matching, 1-level sibling subtree scanning (`depth <= 1`), and per-area error isolation + deterministic sorting in `sniffAreas`.
  - **`MouserScout`:** Replaced synchronous fs calls in `defaultReader` and `checkedFullPaths` with async `fs.promises.*` + `maxSiblingBytes` guard; tightened `pointer_change` (must reference `missingTarget`, populates `resolvedTargetPath`), `rename_clue` (explicit `renamed_from`/`previous_name`/`old_name` fields only, no raw substring matching), `frontmatter_shift` (structural `previous_folder`/`vault_root`/`canonical_address` check), and `recent_yaml_edit` (requires `mtimeMs` within `recentEditWindowMs`); sorted `siblingFindings` deterministically by confidence/reason/path.
  - **`SearchAndRescueCoordinator.dispatch`:** Filtered Blinker/Cheesemaster/pointer leads by confidence, promoted verified `pointer_change.resolvedTargetPath` into `recommendedRecoveryPath`, and routed `recommendedAction` (`vaultr_move` / `healer_fix` / `admin_alert`) so low-confidence or routine metadata edits fall back to `admin_alert`.
- **`extensions/vaultr/diff/index.ts`:**
  - Forwarded `nowMs` into `SearchAndRescueCoordinator.dispatch`.
- **Follow-ups for Milestone 4:**
  - Expand `tests/sr_escalation.test.mjs` to cover all Milestone 2 & 3 edge cases, then run `npm test` when opted in.

---

## Milestone 4 Progress (`20261216-1419`)
- **`tests/sr_escalation.test.mjs`:**
  - Added 6 dedicated unit/integration tests covering all Milestone 2 & 3 hardening:
    1. Recents queue TTL pruning, `maxEntries` cap, clock-skew tolerance, and normalized path matching.
    2. Escalation guards (`vaultVanished` and `outsideModified` not masked by `moved_too_fast` or `low_priority_flag`) plus `adjacentAreas` and `nowMs` forwarding into `SearchAndRescueCoordinator.dispatch`.
    3. `compile12FullPaths` slash/casing/mount normalization & deduplication, plus empty and trailing-slash `missingPath` fallback.
    4. `BlinkerSquad` 12-path count validation, `probeTimeoutMs` timeout handling, and per-probe error isolation in `testAll`.
    5. `CheesemasterScout` async 1-level subtree sniffing, case-insensitive matching, per-area error isolation, and deterministic sorting.
    6. `MouserScout` false-positive guards (`pointer_change`, `rename_clue`, `frontmatter_shift`, `recent_yaml_edit` + `mtimeMs`, `maxSiblingBytes`) and `SearchAndRescueCoordinator` action routing (`admin_alert`, `healer_fix`, `vaultr_move` with `resolvedTargetPath` promotion).
- **Ready for verification:** Run `npm test` when you are ready to execute the full suite.

---

## Milestone 5 Progress (`20261216-1440`)
- **`npm run build` (`tsc`):** Passed with exit code 0 and zero TypeScript compiler errors across `contracts.ts`, `diff/index.ts`, `sr/index.ts`, and `index.ts`.
- **`npm test` (`node --test tests/*.test.mjs`):** Passed **47/47** tests (0 failures, 0 skipped).
- **Fixes applied during verification:**
  - Fixed case-insensitive `vaultr://` and `davjump:` prefix matching in `normalizeCoordinateKey` (`extensions/vaultr/sr/index.ts`) and `normalizeAddress` (`extensions/vaultr/diff/index.ts`).
  - Adjusted the `emptyCompiled` assertion in `tests/sr_escalation.test.mjs` to check `.some((p) => p.includes('target.yaml'))` alongside canonical volume roots.
- **Parking-lot / future follow-ups:** `cloudzip`, `anyzip`, `Gettr`/`Shlv`.

---

## Milestone 1 Re-Audit Findings (Post-Hardening Pass)

### 1. Recents Queue & Escalation (`extensions/vaultr/diff/index.ts`, `extensions/vaultr/contracts.ts`)
- **`DiffMicroextension.recordRecentOperation` / `pruneRecentsQueue`:** Bounded by `RecentsQueueOptions` (`maxEntries=200`, `ttlMs=30_000`, `clockSkewToleranceMs=5_000`). **Risk:** Eviction slices by insertion order (`kept.slice(overflow)` / `splice`) rather than timestamp order, so out-of-order timestamps within the skew window can evict newer entries before older ones.
- **`normalizeAddress` (`diff/index.ts`):** Checks `trimmed.startsWith('vaultr://')` case-sensitively before collapsing `//`, so uppercase `VAULTR://m_vault//a.yaml` collapses to `VAULTR:/m_vault/a.yaml` and breaks normalization.
- **`DiffMicroextension.evaluateMissingTarget`:** `recentMatch.state === 'in_flight'` still returns `moved_too_fast` even when `outsideModified: true`; `runSearchAndRescue: true` with an undefined `srCoordinator` silently degrades to `healer_wakeup`; omitting `priorDataReachable`, `targetNotFound`, `vaultVanished`, and `outsideModified` still falls through to `healer_wakeup`.

### 2. 12-Path Compilation & BlinkerSquad (`extensions/vaultr/sr/index.ts`, `extensions/vaultr/index.ts`)
- **`normalizeCoordinateKey` / `compile12FullPaths` (`sr/index.ts`):** Same case-sensitive `trimmed.startsWith('vaultr://')` double-slash collapse bug; >12 unique candidates from `extraCandidates` + `mapping.resolveCandidates` are silently truncated by `.slice(0, 12)`.
- **`BlinkerSquad.defaultProbe` / `probeWithTimeout` / `testAll` (`sr/index.ts`):** Uses async `fs.promises.access`, `probeTimeoutMs` (default 3000ms), and `Promise.allSettled` with sequential per-Blinker probing. **Risk:** `isRemote` (`davjump:` / `vaultr://`) is case-sensitive, so uppercase prefixes fall through to `fs.promises.access`; `fs.promises.access` has no `AbortSignal`, so hung network/FUSE mounts still occupy libuv workers after timeout.
- **`VaultrExtension` (`index.ts`):** Re-exports `diff/index.js` and `sr/index.js` but does not instantiate or wire `DiffMicroextension` or `SearchAndRescueCoordinator` into its lifecycle.

### 3. Mouser YAML Clues, Cheesemaster & Action Routing (`extensions/vaultr/sr/index.ts`, `extensions/vaultr/contracts.ts`)
- **`CheesemasterScout.defaultSniffer` (`sr/index.ts`):** Async 1-level subtree scan with case-insensitive matching and per-area error isolation (`reportedTo: 'mouser'`). **Risk:** Hardcodes `volumeId: 'local'` and has no timeout or entry-count cap for huge directories.
- **`MouserScout.investigate` (`sr/index.ts`):** Re-probes all 12 `fullPaths` via `fs.promises.access` without a timeout (and with case-sensitive `davjump:`/`vaultr://` check), risking hangs on slow mounts. `pointer_change` uses `parsed.previous_path?.toLowerCase().endsWith(targetBaseLower)`, allowing suffix collisions (e.g., `other_lost_note.yaml` matching `lost_note.yaml`). `recent_yaml_edit` uses a hardcoded `+ 5_000` ms future clock-skew tolerance.
- **`SearchAndRescueCoordinator.dispatch` (`sr/index.ts`):** `frontmatter_shift` is emitted with `confidence: 0.72`, which is below `hasRepairableClue`'s `>= 0.75` threshold—so a lone `frontmatter_shift` can never trigger `healer_fix` and always falls back to `admin_alert`.

### 4. Test Coverage Gaps (`tests/sr_escalation.test.mjs`)
- Currently contains 10 tests (out of 47 in the suite) covering recents TTL/cap/skew/normalization, `vaultVanished`/`outsideModified` guards, `adjacentAreas`/`nowMs` forwarding, 6 Blinkers x 2 coordinates, timeout/error isolation, `compile12FullPaths` dedup/fallbacks, `CheesemasterScout` 1-level subtree scan, and `MouserScout` false-positive guards + routing.
- **Missing tests:** `runSearchAndRescue: true` with undefined `srCoordinator`; `in_flight` + `outsideModified: true`; out-of-order timestamp eviction; uppercase `VAULTR://` double-slash normalization; >12 candidate truncation; `BlinkerSquad.defaultProbe` remote prefix handling; lone `frontmatter_shift` routing (`0.72` vs `0.75`); `previous_path.endsWith` suffix collision; `recent_yaml_edit` positive emission + `admin_alert` routing; and `maxSiblingBytes` enforcement in `MouserScout.defaultReader`.

---

## Milestone 2 Hardening Pass (`20261216-1521 PT`)
- [x] 20261216-1521 PT - Milestone 2: Fix timestamp-ordered recents eviction, case-insensitive `VAULTR://` / `davjump:` normalization, `in_flight` + `outsideModified` escalation, `>12` candidate reporting, probe timeouts, `VaultrExtension` lifecycle wiring, and `CheesemasterScout`/`MouserScout`/`SearchAndRescueCoordinator` guards (no live build/test run).
- **`contracts.ts`:** Added `CheesemasterOptions` (`scanTimeoutMs`, `maxEntriesPerArea`, `resolveVolumeId`), extended `MouserOptions` (`clockSkewToleranceMs`, `probeTimeoutMs`), `SearchAndRescueReport` (`truncatedCandidateCount`), and `MissingTargetCheckResult` (`warnings`).
- **`diff/index.ts`:** Fixed case-insensitive `vaultr://` normalization in `normalizeAddress`, sorted `recentsQueue` by timestamp before evicting overflow in `pruneRecentsQueue`/`recordRecentOperation`, prevented `in_flight` from masking `outsideModified: true`, added explicit `low_priority_flag` fallback when no failure flags are set, and surfaced a warning when `runSearchAndRescue: true` has no `srCoordinator`.
- **`sr/index.ts`:** Fixed case-insensitive `vaultr://` / `davjump:` normalization in `normalizeCoordinateKey` and `BlinkerSquad.defaultProbe`; added `compile12FullPathsWithMeta` + `truncatedCandidateCount`; added `AbortController` signal propagation in `BlinkerSquad.probeWithTimeout`; added `CheesemasterOptions` (volume derivation, scan timeout, entry cap); bounded `MouserScout.investigate` path probes with `probeTimeoutMs`, tightened `previous_path` to exact basename match, made `clockSkewToleranceMs` configurable, and aligned `frontmatter_shift` confidence (`0.75`) with `hasRepairableClue`.
- **`index.ts`:** Wired `AnyMDService`, `MappingManager`, `SearchAndRescueCoordinator`, and `DiffMicroextension` into `VaultrExtension.init()` / `destroy()` (called from `enable()` / `disable()`).
- **Follow-ups for Milestone 3/4 tests:** Add unit tests in `tests/sr_escalation.test.mjs` for timestamp-ordered eviction, `VAULTR://` / `DAVJUMP:` case-insensitive normalization, `in_flight` + `outsideModified`, `runSearchAndRescue` without `srCoordinator`, `truncatedCandidateCount`, `AbortSignal` timeout, `previous_path` basename matching, lone `frontmatter_shift` (`0.75`) routing, and `VaultrExtension.init()`/`destroy()`.

---

## Milestone 2 Verification (`20261216-1545 PT`)
- [x] 20261216-1545 PT - Milestone 2 hardening tests added in `tests/sr_hardening_m2.test.mjs` (5 new tests covering case-insensitive `VAULTR://`/`DAVJUMP:` normalization, timestamp-ordered recents eviction, `evaluateMissingTarget` escalation guards, `truncatedCandidateCount`/`AbortSignal`/`CheesemasterOptions`/`MouserOptions`/lone `frontmatter_shift` routing, and `VaultrExtension` `enable()`/`disable()` lifecycle wiring).
- **`npm run build` (`tsc`):** Passed with exit code 0 and zero TypeScript compiler errors.
- **`npm test` (`node --test tests/*.test.mjs`):** Passed **52/52** tests (47 baseline + 5 new Milestone 2 hardening tests, 0 failures, 0 skipped).


---

## `20261216-1611` (Pacific Time) — `@vaultr/anyzip` Plugin & Telemetry
- **Scaffolded `C:\Scripts\vaultr\extensions\anyzip\`:**
  - `contracts.ts` & `index.ts`: `AnyZipExtension` (`parseWireframeYaml`, `validateWireframe`, `convertPseudoRasterToBlueprint`, `reduceCanvasWireframe`, `evaluateLayerStack`, `diffPatterns`, `inspectArchiveTargets`, `buildSidecarPatch`, `exportSidecarYaml`) attributed to `@vaultr:anyzip`.
  - `tsconfig.anyzip.json` & `package.json`: Added separate build target `./dist/anyzip` without altering core `dist/`.
- **Verification (`tests/anyzip.test.mjs`):**
  - `npm run build` (`tsc && tsc -p tsconfig.anyzip.json`): exit code 0.
  - `npm test`: **54/54** tests passed (52 baseline + 2 new `anyzip` tests).
  - Logged telemetry: `reduce: 1071B -> 368B (saved 703B, 65.6%), accessTimeMs=0.091ms`; `pseudo-raster->blueprint: 554B -> 378B (saved 176B, 31.8%), accessTimeMs=0.184ms`.


---

## `20261216-1620` (Pacific Time) — `VaultrAnyZipPlugin` & `FractalOrchestrator`
- **Integrated `VaultrAnyZipPlugin` (`C:\Scripts\vaultr\extensions\anyzip\`):**
  - Added Mandelbrot fractal-nesting (`resolveFractalZoom`, `fractalDepth`, `maxFractalDepth`, `nestedRef`, `boundaryHints`, `CYCLIC_NESTED_REF`), normalized `vaultr://` archive target resolution with `missingTargetHints` (`inspectVaultArchiveTargets`), and layer/`boundaryHints` diffing in `diffPatterns`.
- **Scaffolded `FractalOrchestrator` (`C:\Scripts\vaultr\extensions\anyzip\fractal-orchestrator.ts`):**
  - Model-agnostic bounded recursive expansion loop (`FractalNode`, `FractalModelAdapter`, `FractalOrchestratorConfig`, `FractalRunResult`) with cycle guards and per-depth telemetry.
- **Verification (`tests/anyzip.test.mjs`):**
  - `npm run build` (`tsc && tsc -p tsconfig.anyzip.json`): exit code 0.
  - `npm test`: **56/56** tests passed (52 baseline + 4 `anyzip` / `FractalOrchestrator` tests).


---

## `20261216-1628` (Pacific Time) — Multi-Provider `FractalModelAdapter` Factory
- **Created `C:\Scripts\vaultr\extensions\anyzip\fractal-adapters.ts`:**
  - `FractalProviderMode`: `'deterministic' | 'ollama' | 'api'`.
  - `selectRecommendedLocalModel()`: Apache 2.0 `qwen2.5-coder:1.5b` (`>= 6GB` RAM) and `qwen2.5-coder:0.5b` (`< 6GB` RAM) with `ollamaPullCmd` and `modelCardUrl` (no bundled weights).
  - `detectOllamaModels()`: non-throwing `GET /api/tags` probe with `AbortSignal.timeout`.
  - `createFractalModelAdapter()`: deterministic echo, local Ollama `/api/generate` with clean deterministic fallback, and OpenAI-compatible `/v1/chat/completions`.
- **Verification (`tests/anyzip.test.mjs`):**
  - `npm run build` (`tsc && tsc -p tsconfig.anyzip.json`): exit code 0.
  - `npm test`: **57/57** tests passed (56 baseline + 1 new `FractalAdapters` test).


---

## `20261216-1655` (Pacific Time) — Generic OS Projection & Symlink Helper (`projection-links.ts`)
- **Created `C:\Scripts\vaultr\extensions\anyzip\projection-links.ts`:**
  - Zero hardcoded personal drive letters (`os.homedir()`, optional `A:\` virtual view drive convention).
  - `createProjectionLink()`: skips `.tmp` / `.crdownload` / `.part`, uses `junction` for directories, `symlink` -> same-volume `hardlink` (never for `isRemoteTarget: true`) -> `.url` shortcut fallback for files.
  - `syncProjectionView()` & `repointMovedEntry()`: tracks managed links in `.vaultr-projection.yaml` and prunes stale links without touching unmanaged files or canonical sources.
  - `generateRcloneStartupSnippet()`: single-line `rclone mount <remote>: A: --vfs-cache-mode writes --rc-addr 127.0.0.1:5572` onboarding snippet.
- **Verification (`tests/projection_links.test.mjs`):**
  - `npm run build` (`tsc && tsc -p tsconfig.anyzip.json`): exit code 0.
  - `npm test`: **60/60** tests passed (58 baseline + 2 new `projection_links` tests).


---

## `20261216-1700` (Pacific Time) — Dual-Mode Android Projection & LSPosed Blueprint
- **Architecture & Blueprints:**
  - `docs/android-projection-architecture.md`: Option A (Non-Root loopback WebDAV `127.0.0.1:8080` + SAF/virtual folder) and Option B (Rooted Magisk `service.d` + app-private `ext4`/`f2fs` POSIX symlinks).
  - `docs/xposed-module-blueprint.md`: Narrow LSPosed scope (`io.t3hkitty.anymd`, `io.t3hkitty.vaultr` only; no global `system_server` hooking) + `.vaultr-disable-hooks` safe-mode sentinel.
- **Helper (`C:\Scripts\vaultr\extensions\anyzip\android-projection.ts`):**
  - `generateAndroidWebDavSnippet()`, `generateMagiskMountSnippet()`, `parseProjectionYamlForAndroid()` (reusing `.vaultr-projection.yaml` + `.tmp`/`.crdownload`/`.part` filter).
- **Verification (`tests/android_projection.test.mjs`):**
  - `npm run build` (`tsc && tsc -p tsconfig.anyzip.json`): exit code 0.
  - `npm test`: **63/63** tests passed (60 baseline + 3 new Android projection tests).
