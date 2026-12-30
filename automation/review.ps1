param([switch]$Check)
$ErrorActionPreference = 'Stop'
$Review = $true
$CodexLogin = $false
. "$PSScriptRoot\..\runtime\dsh-v1\Environment.ps1"
if ($Check) {
    & $node $cli --profile paes-ptc-once --dump-config
    exit $LASTEXITCODE
}
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)
$prompt = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($prompt)) {throw 'Empty review'}
$prompt | & $node $cli --profile paes-ptc-once --json --permission-mode read-only --approval-policy never
exit $LASTEXITCODE
