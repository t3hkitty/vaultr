param(
  [string]$BindHost = "127.0.0.1",
  [int]$Port = 8766
)

$adb = "C:\Android\Sdk\platform-tools\adb.exe"
if (Test-Path $adb) {
  & $adb -s a6768371 reverse "tcp:$Port" "tcp:$Port" 2>$null
}

Start-Process "http://$BindHost`:$Port/"
python "C:\Scripts\vaultr\vaultr_stream_bridge.py" --host $BindHost --port $Port
