# Optional: Mount `A:` as Your Dynamic View Drive (`rclone`)

Resurrecting `A:` gives `AnyMD` / `Vaultr` dynamic folders and staged `.clantz` views a dedicated drive letter that rarely collides with physical disks or USB drives.

## 1. Prerequisites
* `rclone` installed and available on `PATH` (or supply the full path to `rclone.exe`).
* WinFsp installed (required by `rclone mount` on Windows).
* A configured `rclone` remote (replace `myremote:` below with your remote name, or point at a local folder/WebDAV share).

## 2. Create `mount-a-drive.ps1` (Run Once in PowerShell)
Run this in PowerShell to create the script in `%LOCALAPPDATA%\Vaultr\` and add a launcher to your Windows Startup folder:

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'Vaultr'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$script = Join-Path $dir 'mount-a-drive.ps1'

@'
param(
  [string]$Remote = 'myremote:',
  [string]$Drive = 'A:'
)
if (Test-Path "$Drive\") { exit 0 }
Start-Process -FilePath 'rclone' -ArgumentList 'mount', $Remote, $Drive, '--vfs-cache-mode', 'writes', '--vfs-cache-max-age', '24h', '--volname', 'VaultrViews' -WindowStyle Hidden
'@ | Set-Content -Path $script -Encoding UTF8

$startup = [Environment]::GetFolderPath('Startup')
$cmd = Join-Path $startup 'mount-a-drive.cmd'
"powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`"" | Set-Content -Path $cmd -Encoding ASCII
```
