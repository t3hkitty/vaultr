# Minimal LSPosed / Xposed Module Blueprint (`Vaultr` Projection)

## 1. Package & Namespace Layout
- **Module ID:** `io.t3hkitty.vaultr.projection`
- **Entry Class:** `io.t3hkitty.vaultr.projection.ProjectionHookEntry` (Kotlin + LSPosed modern API / `XposedHelpers`).
- **Scope Rule:** Target **only** opt-in companion packages (`io.t3hkitty.anymd`, `io.t3hkitty.vaultr`). Never hook `android` (`system_server`) globally.

## 2. `META-INF/xposed/scope.list` & `xposed_init`
```text
# assets/xposed_init
io.t3hkitty.vaultr.projection.ProjectionHookEntry

# META-INF/xposed/scope.list
io.t3hkitty.anymd
io.t3hkitty.vaultr
```

## 3. Safe-Mode / Rollback Sentinel Guard
Before installing any hook, `ProjectionHookEntry` checks for `.vaultr-disable-hooks` in the app-private directory:
```kotlin
val sentinel = File(lpparam.appInfo.dataDir, ".vaultr-disable-hooks")
if (sentinel.exists()) {
    XposedBridge.log("VaultrProjection: safe-mode sentinel detected; skipping all hooks.")
    return
}
```
