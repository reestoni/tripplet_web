# TrippleT Web - stellt auf dem PC den Setup-Ordner fuer die Erstinstallation auf der VM zusammen (2026-11-29).
#
#   C:\python\tripplet_web\deploy\make_setup.ps1              # baut zuerst ein Release (Tests + Frontend), dann den Ordner
#   C:\python\tripplet_web\deploy\make_setup.ps1 -Zip <pfad>  # nimmt ein schon gebautes Release
#
# Ergebnis: C:\python\tripplet_releases\TrippleT-Setup\ mit Setup.cmd, setup/install/update/run_server.ps1 (aus dem Release),
# der Release-ZIP, den zwei Schluesseln db_secrets.enc + secrets.enc und - falls in C:\python\tripplet_releases\tools
# abgelegt - nssm.exe und caddy.exe. Das Zertifikat der IT (.crt + .key) legt der Nutzer dazu; es bleibt beim
# Neu-Erstellen erhalten. NIE db_secrets.json (Klartext). Den Ordner nur direkt auf die VM kopieren, nicht auf Freigaben.
param(
  [string]$Zip = "",
  [string]$Out = "C:\python\tripplet_releases\TrippleT-Setup",
  [string]$Tools = "C:\python\tripplet_releases\tools",
  [string]$CorePath = "C:\python\tripplet_project",
  [switch]$SkipTests
)
$ErrorActionPreference = "Stop"

if (-not $Zip) {
  & "$PSScriptRoot\build_release.ps1" -CorePath $CorePath -SkipTests:$SkipTests
  $Zip = (Get-ChildItem "C:\python\tripplet_releases" -Filter "tripplet-web_*.zip" -File | Sort-Object LastWriteTime | Select-Object -Last 1).FullName
}
if (-not $Zip -or -not (Test-Path $Zip)) { throw "Release-ZIP nicht gefunden: $Zip" }
foreach ($f in "db_secrets.enc", "secrets.enc") {
  if (-not (Test-Path "$CorePath\$f")) { throw "$CorePath\$f fehlt." }
}

# Ordner leeren, aber das Zertifikat der IT behalten
New-Item -ItemType Directory -Force $Out | Out-Null
Get-ChildItem $Out -File | Where-Object { $_.Extension -notin ".crt", ".cer", ".pem", ".key", ".pfx" } | Remove-Item -Force

Copy-Item $Zip $Out
Copy-Item "$CorePath\db_secrets.enc", "$CorePath\secrets.enc" $Out

# die Skripte genau aus diesem Release (Compress-Archive unter PS 5.1 schreibt "\" in die Namen)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead($Zip)
try {
  foreach ($e in $z.Entries) {
    $n = $e.FullName -replace "\\", "/"
    if ($n -like "web/deploy/server/*.ps1") { [IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $Out $e.Name), $true) }
  }
} finally { $z.Dispose() }
if (-not (Test-Path "$Out\setup.ps1")) { throw "setup.ps1 ist nicht im Release - ist alles committet?" }

$cmd = "@echo off`r`n" +
  "net session >nul 2>&1 || (powershell -NoProfile -Command `"Start-Process -FilePath '%~f0' -Verb RunAs`" & exit /b)`r`n" +
  "powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0setup.ps1`"`r`n" +
  "pause`r`n"
Set-Content -Encoding ascii "$Out\Setup.cmd" $cmd

$missing = @()
foreach ($t in "nssm.exe", "caddy.exe") {
  if (Test-Path "$Tools\$t") { Copy-Item "$Tools\$t" $Out } else { $missing += $t }
}
$haveCert = @(Get-ChildItem $Out -File | Where-Object { $_.Extension -in ".crt", ".cer" }).Count -gt 0 -and
            @(Get-ChildItem $Out -Filter "*.key" -File).Count -gt 0

@"
TrippleT Web - Setup-Ordner ($(Split-Path $Zip -Leaf))

1. Diesen ganzen Ordner per Remotedesktop auf die VM kopieren (z. B. nach C:\TrippleT-Setup).
2. Auf der VM Doppelklick auf Setup.cmd (fragt nach Administrator-Rechten).
3. Adresse und Dienstkonto eingeben, im Windows-Fenster das Passwort des Dienstkontos.

Das Setup prueft zuerst alles und sagt genau, was fehlt. Es darf beliebig oft neu gestartet werden.
Nach dem Setup liegen die Schluessel (.enc) nicht mehr hier - den Ordner auf der VM danach loeschen.
"@ | Set-Content -Encoding utf8 "$Out\LIESMICH.txt"

Write-Host ""
Write-Host "Setup-Ordner fertig: $Out" -ForegroundColor Green
if ($missing.Count) {
  Write-Host "Noch dazulegen (einmalig, dann holt make_setup.ps1 sie jedes Mal selbst aus $Tools):" -ForegroundColor Yellow
  foreach ($t in $missing) {
    $src = if ($t -eq "nssm.exe") { "nssm.cc -> ZIP 'nssm 2.24' -> win64\nssm.exe" } else { "caddyserver.com/download -> Windows amd64 -> umbenennen in caddy.exe" }
    Write-Host "   - $t   ($src)" -ForegroundColor Yellow
  }
}
if (-not $haveCert) { Write-Host "Noch dazulegen: das Zertifikat der IT (.crt + .key) in $Out" -ForegroundColor Yellow }
Write-Host "Dann den Ordner auf die VM kopieren und dort Setup.cmd doppelklicken."
