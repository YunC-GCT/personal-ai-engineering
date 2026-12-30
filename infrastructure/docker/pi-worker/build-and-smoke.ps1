$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
& docker version --format '{{.Server.Version}}'
if ($LASTEXITCODE -ne 0) { throw 'Docker Engine unavailable; do not retry or change existing services.' }
& docker compose config --quiet
if ($LASTEXITCODE -ne 0) { throw 'Compose validation failed.' }
& docker compose build pi
if ($LASTEXITCODE -ne 0) { throw 'Image build failed; preserve diagnostics.' }
& docker compose run --rm --no-deps -T pi --offline --version
if ($LASTEXITCODE -ne 0) { throw 'Pi version smoke failed.' }
& docker compose run --rm --no-deps -T pi --offline --help
if ($LASTEXITCODE -ne 0) { throw 'Pi startup smoke failed.' }
Write-Host 'OFFLINE_PI_WORKER_SMOKE_OK'
