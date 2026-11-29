# TrippleT Web - Erstinstallation auf der Server-VM in EINEM Durchgang (Instanz prod, Nutzerentscheid 2026-11-29).
#
# Start: im Setup-Ordner (von deploy\make_setup.ps1 auf dem PC zusammengestellt) Doppelklick auf Setup.cmd.
# Der Ordner enthaelt: tripplet-web_*.zip, db_secrets.enc, secrets.enc, nssm.exe, caddy.exe, install/update/run_server.ps1,
# dazu legt der Nutzer das Zertifikat der IT (*.crt + *.key, PEM).
#
# Fragt nur: Adresse (DNS-Name), Dienstkonto, dessen Passwort (Windows-Fenster). Prueft zuerst ALLES und nennt alles,
# was fehlt, auf einmal. Darf beliebig oft wieder gestartet werden (bestehende web.env / Dienste bleiben).
# Schritte: Pruefen -> Fragen -> Werkzeuge + Zertifikat -> Schluessel (verschoben, nicht kopiert) -> install.ps1 prod ->
# Caddy (HTTPS) -> Firewall -> Schlusstest + Update.cmd / Rollback.cmd.
param(
  [string]$HostName = "",
  [string]$ServiceUser = "",
  [string]$Root = "C:\TrippleTWeb",
  [int]$Port = 8000,
  [switch]$CheckOnly     # nur Schritt 1 (pruefen), aendert nichts, braucht keine Admin-Rechte
)
$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$secrets = "C:\ProgramData\TrippleT"
$total = 8

function Step([int]$n, [string]$t) { Write-Host ""; Write-Host "[$n/$total] $t" -ForegroundColor Cyan }
function Ok([string]$t) { Write-Host "   OK  $t" -ForegroundColor Green }
function Info([string]$t) { Write-Host "       $t" }
function Native([scriptblock]$cmd) {
  $old = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  $out = & $cmd 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE; $ErrorActionPreference = $old
  return @{ code = $code; out = ($out -join "`n") }
}
function Lock-Folder([string]$path, [string[]]$extra) {
  # nur Administratoren (S-1-5-32-544) + SYSTEM (S-1-5-18) voll, weitere Konten nur lesen
  $a = @($path, "/inheritance:r", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F")
  foreach ($e in $extra) { $a += "${e}:(OI)(CI)RX" }
  $r = Native { icacls @a }
  if ($r.code -ne 0) { throw "Rechte auf $path konnten nicht gesetzt werden:`n$($r.out)" }
}

try {
  Write-Host "TrippleT Web - Installation auf diesem Server" -ForegroundColor White
  Write-Host "=============================================="

  # ---------------------------------------------------------------- 1) pruefen
  Step 1 "Pruefen, ob alles da ist"
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin -and -not $CheckOnly) { throw "Bitte ueber Setup.cmd starten (fragt nach Administrator-Rechten)." }

  $missing = @()
  $zip = Get-ChildItem $here -Filter "tripplet-web_*.zip" -File | Sort-Object Name | Select-Object -Last 1
  if (-not $zip) { $missing += "Release-ZIP (tripplet-web_....zip) im Setup-Ordner" }
  foreach ($f in "install.ps1", "update.ps1", "run_server.ps1") {
    if (-not (Test-Path "$here\$f")) { $missing += "$f im Setup-Ordner (Setup-Ordner neu mit make_setup.ps1 erstellen)" }
  }
  foreach ($f in "db_secrets.enc", "secrets.enc") {
    if (-not (Test-Path "$here\$f") -and -not (Test-Path "$secrets\$f")) { $missing += "$f (vom PC: C:\python\tripplet_project\$f)" }
  }
  foreach ($t in "nssm.exe", "caddy.exe") {
    if (-not (Test-Path "$here\$t") -and -not (Test-Path "$Root\tools\$t")) {
      $src = if ($t -eq "nssm.exe") { "nssm.cc, ZIP 'nssm 2.24', Datei win64\nssm.exe" } else { "caddyserver.com/download, Windows amd64, umbenennen in caddy.exe" }
      $missing += "$t im Setup-Ordner ($src)"
    }
  }
  $crt = @(Get-ChildItem $here -File | Where-Object { $_.Extension -in ".crt", ".cer", ".pem" -and $_.Name -notmatch "key" })
  $key = @(Get-ChildItem $here -Filter "*.key" -File)
  $haveCert = (Test-Path "$Root\certs\tripplet.crt") -and (Test-Path "$Root\certs\tripplet.key")
  if (-not $haveCert) {
    if ($crt.Count -ne 1 -or $key.Count -ne 1) {
      $pfx = @(Get-ChildItem $here -Filter "*.pfx" -File)
      if ($pfx.Count) { $missing += "Zertifikat als PEM: von der IT bitte .crt + .key statt .pfx" }
      elseif ($crt.Count -gt 1 -or $key.Count -gt 1) { $missing += "genau EIN Zertifikat (.crt) und EIN Schluessel (.key) im Setup-Ordner, gefunden $($crt.Count) / $($key.Count)" }
      else { $missing += "Zertifikat der IT im Setup-Ordner: eine .crt- und eine .key-Datei" }
    }
  }
  $python = ""
  $r = Native { py -3.12 -c "import sys; print(sys.executable)" }
  if ($r.code -eq 0 -and $r.out.Trim()) { $python = ($r.out.Trim() -split "`n")[-1].Trim() }
  elseif (Test-Path "C:\Program Files\Python312\python.exe") { $python = "C:\Program Files\Python312\python.exe" }
  if (-not $python) { $missing += "Python 3.12 (python.org, 64 bit, beim Installieren 'Install for all users' anhaken)" }
  elseif ($python -like "C:\Users\*") { $missing += "Python 3.12 ist nur fuer dich installiert ($python). Neu installieren mit 'Install Python 3.12 for all users'." }

  if ($missing.Count) {
    Write-Host ""
    Write-Host "Es fehlt noch:" -ForegroundColor Yellow
    $missing | ForEach-Object { Write-Host "   - $_" -ForegroundColor Yellow }
    throw "Bitte die fehlenden Teile in den Setup-Ordner legen ($here) und Setup.cmd nochmals starten."
  }
  Ok "Release $($zip.BaseName)"
  Ok "Python $python"
  Ok "Schluessel, Werkzeuge und Zertifikat vorhanden"
  if ($CheckOnly) { Write-Host ""; Write-Host "Pruefung fertig - alles da. Fuer die Installation Setup.cmd starten." -ForegroundColor Green; exit 0 }

  # ---------------------------------------------------------------- 2) fragen
  Step 2 "Zwei Angaben (von der IT)"
  $saved = @{}
  if (Test-Path "$Root\setup.json") { (Get-Content "$Root\setup.json" -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $saved[$_.Name] = $_.Value } }
  while ($true) {
    if (-not $HostName) {
      $def = $saved["host"]
      $hint = if ($def) { " [Enter = $def]" } else { " (z. B. tripplet.heberlein.local)" }
      $HostName = (Read-Host "   Adresse des Servers$hint").Trim()
      if (-not $HostName -and $def) { $HostName = $def }
    }
    $HostName = $HostName -replace "^https?://", "" -replace "/.*$", ""
    if ($HostName -match "^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$") { break }
    Write-Host "   Das sieht nicht wie eine Adresse aus (Beispiel: tripplet.heberlein.local)." -ForegroundColor Yellow
    $HostName = ""
  }
  while ($true) {
    if (-not $ServiceUser) {
      $def = $saved["service_user"]
      $hint = if ($def) { " [Enter = $def]" } else { " (z. B. HEB\svc-tripplet)" }
      $ServiceUser = (Read-Host "   Dienstkonto$hint").Trim()
      if (-not $ServiceUser -and $def) { $ServiceUser = $def }
    }
    try { [void](New-Object Security.Principal.NTAccount($ServiceUser)).Translate([Security.Principal.SecurityIdentifier]); break }
    catch { Write-Host "   Konto '$ServiceUser' ist in der Domaene nicht bekannt. Bitte genau wie von der IT (DOMAENE\name)." -ForegroundColor Yellow; $ServiceUser = "" }
  }
  New-Item -ItemType Directory -Force $Root | Out-Null
  @{ host = $HostName; service_user = $ServiceUser } | ConvertTo-Json | Set-Content -Encoding utf8 "$Root\setup.json"
  Ok "https://$HostName - Dienst laeuft als $ServiceUser"

  # ---------------------------------------------------------------- 3) Werkzeuge + Zertifikat
  Step 3 "Werkzeuge und Zertifikat nach $Root"
  New-Item -ItemType Directory -Force "$Root\tools", "$Root\certs", "$Root\drop", "$Root\logs" | Out-Null
  foreach ($t in "nssm.exe", "caddy.exe") { if (Test-Path "$here\$t") { Copy-Item "$here\$t" "$Root\tools\$t" -Force } }
  if ($crt.Count -eq 1 -and $key.Count -eq 1) {
    Copy-Item $crt[0].FullName "$Root\certs\tripplet.crt" -Force
    Copy-Item $key[0].FullName "$Root\certs\tripplet.key" -Force
  }
  Lock-Folder "$Root\certs" @()
  $dropZip = Join-Path "$Root\drop" $zip.Name
  if (-not (Test-Path $dropZip)) { Copy-Item $zip.FullName $dropZip }
  Ok "tools\nssm.exe, tools\caddy.exe, certs\tripplet.crt/.key (nur Admins), drop\$($zip.Name)"

  # ---------------------------------------------------------------- 4) Schluessel
  Step 4 "Datenbank-Schluessel nach $secrets"
  New-Item -ItemType Directory -Force $secrets | Out-Null
  foreach ($f in "db_secrets.enc", "secrets.enc") { if (Test-Path "$here\$f") { Move-Item "$here\$f" "$secrets\$f" -Force } }
  if ((Get-Item "$secrets\secrets.enc").Length -lt 40) { throw "$secrets\secrets.enc ist zu klein - bitte nochmals vom PC kopieren." }
  Lock-Folder $secrets @($ServiceUser)
  Ok "verschoben (liegen nicht mehr im Setup-Ordner), lesen duerfen nur Admins, SYSTEM und $ServiceUser"

  # ---------------------------------------------------------------- 5) TrippleT installieren
  Step 5 "TrippleT installieren (Python-Pakete laden dauert ein paar Minuten)"
  if (-not (Get-Service "TrippleTWeb-prod" -ErrorAction SilentlyContinue)) {
    Info "Gleich oeffnet sich ein Windows-Fenster: dort das PASSWORT des Dienstkontos eingeben."
  }
  & "$here\install.ps1" -Instance prod -Port $Port -Zip $dropZip -ServiceUser $ServiceUser -Root $Root -Python $python -Nssm "$Root\tools\nssm.exe"
  $health = $null
  for ($i = 0; $i -lt 15 -and -not $health; $i++) {
    try { $health = Invoke-RestMethod "http://127.0.0.1:$Port/api/health" -TimeoutSec 5 } catch { Start-Sleep -Seconds 2 }
  }
  if (-not $health -or -not $health.ok) {
    $log = "$Root\instances\prod\logs\service.log"
    Write-Host ""
    Write-Host "Letzte Zeilen aus $log :" -ForegroundColor Yellow
    if (Test-Path $log) { Get-Content $log -Tail 25 | ForEach-Object { Write-Host "   $_" } }
    throw "TrippleT antwortet nicht. Die Meldung oben nennt meist die Ursache (Tabelle 'Wenn etwas nicht geht' in der Anleitung)."
  }
  Ok "TrippleT laeuft: Datenbank $($health.db), Version $($health.release)"

  # ---------------------------------------------------------------- 6) Caddy (HTTPS)
  Step 6 "HTTPS einrichten (Caddy)"
  $caddy = "$Root\tools\caddy.exe"; $nssm = "$Root\tools\nssm.exe"; $cfg = "$Root\Caddyfile"
  if (Test-Path $cfg) { Copy-Item $cfg "$cfg.bak" -Force }
  $caddyText = @"
# von setup.ps1 geschrieben - Aenderungen: danach "caddy.exe validate --config $cfg" und Restart-Service Caddy
$HostName {
	tls $Root\certs\tripplet.crt $Root\certs\tripplet.key
	request_body {
		max_size 1100MB
	}
	reverse_proxy 127.0.0.1:$Port {
		transport http {
			read_timeout 15m
		}
	}
}
"@
  Set-Content -Encoding ascii $cfg $caddyText
  $r = Native { & $caddy validate --config $cfg --adapter caddyfile }
  if ($r.code -ne 0) { throw "Caddy kann die Einstellungen nicht lesen (oft: Zertifikat und Schluessel passen nicht zusammen):`n$($r.out)" }
  if (-not (Get-Service "Caddy" -ErrorAction SilentlyContinue)) {
    [void](Native { & $nssm install Caddy $caddy run --config $cfg --adapter caddyfile })
    [void](Native { & $nssm set Caddy DisplayName "Caddy (HTTPS fuer TrippleT Web)" })
    [void](Native { & $nssm set Caddy Start SERVICE_AUTO_START })
    [void](Native { & $nssm set Caddy AppStdout "$Root\logs\caddy.log" })
    [void](Native { & $nssm set Caddy AppStderr "$Root\logs\caddy.log" })
    [void](Native { & $nssm set Caddy AppRotateFiles 1 })
    [void](Native { & $nssm set Caddy AppRotateBytes 10485760 })
  }
  Restart-Service Caddy -Force -ErrorAction SilentlyContinue
  if ((Get-Service Caddy).Status -ne "Running") { Start-Service Caddy }
  Start-Sleep -Seconds 3
  if ((Get-Service Caddy).Status -ne "Running") {
    $tail = if (Test-Path "$Root\logs\caddy.log") { (Get-Content "$Root\logs\caddy.log" -Tail 15) -join "`n" } else { "" }
    throw "Caddy startet nicht (oft: Port 443 oder 80 schon belegt, z. B. durch IIS):`n$tail"
  }
  Ok "Caddy laeuft als Dienst, https://$HostName -> 127.0.0.1:$Port"

  # ---------------------------------------------------------------- 7) Firewall
  Step 7 "Windows-Firewall: Port 443 oeffnen"
  if (-not (Get-NetFirewallRule -DisplayName "TrippleT HTTPS" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "TrippleT HTTPS" -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow | Out-Null
  }
  Ok "Regel 'TrippleT HTTPS' aktiv"

  # ---------------------------------------------------------------- 8) Schlusstest + Knoepfe fuer spaeter
  Step 8 "Schlusstest"
  $cmdHead = "@echo off`r`nnet session >nul 2>&1 || (powershell -NoProfile -Command `"Start-Process -FilePath '%~f0' -Verb RunAs`" & exit /b)`r`n"
  Set-Content -Encoding ascii "$Root\Update.cmd" ($cmdHead + "powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\update.ps1`"`r`npause`r`n")
  Set-Content -Encoding ascii "$Root\Rollback.cmd" ($cmdHead + "powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\update.ps1`" -Rollback`r`npause`r`n")
  Ok "$Root\Update.cmd und Rollback.cmd angelegt"
  $outside = $false
  try {
    $h = Invoke-RestMethod "https://$HostName/api/health" -TimeoutSec 15
    $outside = [bool]$h.ok
  } catch { $why = $_.Exception.Message }
  if ($outside) { Ok "https://$HostName antwortet" }
  else {
    Write-Host "   !   Von diesem Server aus antwortet https://$HostName noch nicht ($why)." -ForegroundColor Yellow
    Info "Das kann am DNS-Namen oder am Zertifikat liegen. Probier die Adresse auf deinem PC im Browser;"
    Info "geht es dort auch nicht, die IT fragen (DNS-Eintrag, Zertifikat, Firewall Port 443)."
  }

  Write-Host ""
  Write-Host "==============================================" -ForegroundColor Green
  Write-Host " Fertig.  https://$HostName" -ForegroundColor Green
  Write-Host "==============================================" -ForegroundColor Green
  Info "Anmelden mit deinem TrippleT-Benutzer. Alles ist ECHT (Produktions-Datenbank)."
  Info "Neue Version: ZIP nach $Root\drop kopieren, Doppelklick auf $Root\Update.cmd"
  Info "Zurueck zur vorherigen Version: Doppelklick auf $Root\Rollback.cmd"
  Info "Die Schluessel liegen nicht mehr im Setup-Ordner - den Ordner kannst du loeschen."
  exit 0
}
catch {
  Write-Host ""
  Write-Host "ABGEBROCHEN: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "Setup.cmd darf nach dem Beheben einfach nochmals gestartet werden." -ForegroundColor Red
  exit 1
}
