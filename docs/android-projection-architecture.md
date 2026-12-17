# Dual-Mode Android Projection Architecture (`Vaultr` / `AnyMD`)

## 1. Shared `.vaultr-projection.yaml` Contract
Both Android modes share `.vaultr-projection.yaml` with `C:\Scripts\vaultr\extensions\anyzip\projection-links.ts`:
- `name`: Projected entry filename.
- `linkPath`: Target link/virtual path inside the view.
- `targetPath`: Canonical source path (local or remote).
- `isRemoteTarget`: Boolean (`true` for `rclone` / WebDAV mounts; never hardlinked).
- `strategy`: `'junction' | 'symlink' | 'hardlink' | 'url-shortcut'` (or `'virtual-webdav'` in Option A).
- `ignoreIncompleteExtensions`: `[".tmp", ".crdownload", ".part"]` (skipped during projection).

---

## 2. Option A — Non-Root Path (Default for All Users)
- **Mechanism:** Run a local loopback WebDAV server via Termux or Round Sync:
  ```sh
  rclone serve webdav myremote: --addr 127.0.0.1:8080 --vfs-cache-mode writes
  ```
- **In-App Virtual Folder Rendering:** `AnyMD` / `Vaultr` reads `.vaultr-projection.yaml` and renders virtual folders directly in-app, routing reads/writes over `http://127.0.0.1:8080` or Android Storage Access Framework (`SAF` / `DocumentsProvider`).
- **Zero OS Symlink Requirement:** Works on stock, unrooted Android devices without modifying filesystem permissions.

---

## 3. Option B — Rooted + Magisk + LSPosed/Xposed Module Path
- **Target Device Class:** Rooted Android (e.g., OnePlus 11 5G running LineageOS + Magisk + LSPosed, no microG).
- **Why App-Private `ext4`/`f2fs` (Not `/sdcard/`):** `/sdcard/` uses FUSE/sdcardfs which strips or blocks POSIX symlinks (`ln -s`). Real symlinks must live inside an app-private `ext4`/`f2fs` directory (e.g., `/data/user/0/<pkg>/files/vaultr_views` or `/data/local/tmp/vaultr_views`).
- **Narrow LSPosed Hook Scope:** Target **only** the `AnyMD` / `Vaultr` companion package and explicitly registered projection URI/path prefixes. Never hook `system_server` globally.
- **Magisk `service.d` Boot Mount Template:**
  ```sh
  #!/system/bin/sh
  MOUNT_POINT="/data/local/tmp/vaultr_views"
  mkdir -p "$MOUNT_POINT"
  rclone mount myremote: "$MOUNT_POINT" --vfs-cache-mode writes --rc-addr 127.0.0.1:5572 --daemon
  ```
