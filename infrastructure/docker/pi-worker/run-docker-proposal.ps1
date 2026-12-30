$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$task = (Resolve-Path -LiteralPath '../../../p2/SIT-CONTRACT-001').Path
$prompt = Get-Content -Raw -Encoding UTF8 (Join-Path $task 'pi-proposal-prompt.txt')
$log = Join-Path $task 'docker-pi-proposal.jsonl'
if (Test-Path -LiteralPath $log) { throw 'Docker proposal log exists; preserve evidence, no overwrite.' }
& docker compose run --rm --no-deps -T pi --provider openai-codex --model gpt-6.2-sol --mode json --no-session --no-approve --no-mcp --no-extensions --no-skills --skill /skills/tdd --skill /skills/implement-spec --tools 'read,grep,find,ls' $prompt | Tee-Object -FilePath $log
if ($LASTEXITCODE -ne 0) { throw "Pi exited $LASTEXITCODE; preserve log; no automatic retry." }
