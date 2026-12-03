# TrippleT Web - make sure the Python packages are there before a local start (called by start*.ps1).
# Quick check (find_spec, nothing imported); only if something is missing: pip install both requirement files.
# Sensor P1 (2026-12-03): pyserial (import name "serial"), numpy, h5py, matplotlib - listed in tripplet_project\requirements.txt.
param([Parameter(Mandatory)][string]$Python)
$core = if ($env:TRIPPLET_CORE_PATH) { $env:TRIPPLET_CORE_PATH } else { "C:\python\tripplet_project" }
$modules = "serial", "numpy", "h5py", "matplotlib", "fastapi", "uvicorn", "itsdangerous", "nptdms"
$check = "import importlib.util as u, sys; m=[n for n in sys.argv[1:] if u.find_spec(n) is None]; print(' '.join(m)); sys.exit(1 if m else 0)"
$missing = & $Python -c $check @modules
if ($LASTEXITCODE -eq 0) { return }
Write-Host "Python-Pakete fehlen ($missing) - installiere ..."
& $Python -m pip install --disable-pip-version-check -q -r "$core\requirements.txt" -r "$PSScriptRoot\backend\requirements.txt"
if ($LASTEXITCODE -ne 0) { throw "pip install fehlgeschlagen - Internet/Proxy pruefen." }
