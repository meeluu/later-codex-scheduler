$ErrorActionPreference = 'Stop'
$port = if ($env:LATER_PORT) { $env:LATER_PORT } else { '17342' }
$address = "http://127.0.0.1:$port"
function Test-Later {
    try { (Invoke-RestMethod "$address/api/health" -TimeoutSec 2).app -eq 'later-codex' }
    catch { $false }
}
if (-not (Test-Later)) {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $codex = Get-Command codex.exe -ErrorAction SilentlyContinue
    if (-not $codex) {
        $binDir = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
        $codex = Get-ChildItem -Path $binDir -Filter codex.exe -File -Recurse |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $codex) { throw 'Codex CLI was not found. Install or update Codex Desktop first.' }
        $env:LATER_CODEX_BIN = $codex.FullName
    } else { $env:LATER_CODEX_BIN = $codex.Source }
    $process = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
    for ($n = 0; $n -lt 35; $n++) {
        if (Test-Later) { break }
        if ($process.HasExited) { throw 'Later could not start. Run npm start here to see the error.' }
        Start-Sleep -Milliseconds 200
    }
    if (-not (Test-Later)) { throw 'Later did not respond. Check the port and Node.js version (22.13+).' }
}
Start-Process $address
