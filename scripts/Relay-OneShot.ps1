#requires -Version 7.0
<#
One-shot dot relay entry point.

  Resolve only (no typing, no reply):
    ./scripts/Relay-OneShot.ps1 -ConfigPath ./dot-relay.json -BodyFile ./message.txt

  Actually forward once and relay the answer back:
    ./scripts/Relay-OneShot.ps1 -ConfigPath ./dot-relay.json -BodyFile ./message.txt -Send

Exit codes: 0 ok, 2 config/selection problem, 3 unconfirmed send,
4 wait/relay problem, 1 unexpected.
#>
[CmdletBinding(DefaultParameterSetName = 'FromFile')]
param(
    [Parameter(Mandatory)][string]$ConfigPath,
    [Parameter(ParameterSetName = 'FromFile', Mandatory)][string]$BodyFile,
    [Parameter(ParameterSetName = 'FromText', Mandatory)][string]$Body,
    [ValidateSet('stdout', 'orchestration', 'bot-thread')][string]$Source = 'stdout',
    [string]$MessageId,
    [string]$From,
    [string]$ReplyPath,
    [switch]$Send,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'DotRelay.psm1') -Force

$exitCode = 0
try {
    $config = Get-RelayConfig -Path $ConfigPath
    $payload = if ($PSCmdlet.ParameterSetName -eq 'FromFile') {
        if (-not (Test-Path -LiteralPath $BodyFile -PathType Leaf)) {
            throw (New-RelayFailure 'RLY105' "body file not found: $BodyFile")
        }
        [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $BodyFile).ProviderPath)
    }
    else {
        $Body
    }

    $result = Invoke-DotRelay -Config $config -Body $payload -Source $Source `
        -MessageId $MessageId -From $From -ReplyPath $ReplyPath -NoSend:(-not $Send)

    if ($Json) {
        $result | ConvertTo-Json -Depth 8
    }
    else {
        $r = $result.resolution
        Write-Output "status:        $($result.status)"
        Write-Output "tab:           $($r.pageId)  $($r.url)"
        Write-Output "worktree:      $($r.worktreeId)"
        Write-Output "composer:      $($r.composerRef) ($($r.composerName))"
        Write-Output "reply target:  $($r.replyTarget)"
        if ($result.status -eq 'planned') {
            Write-Output "would fill:    $($result.planned.fill -join ' ')  [body via stdin]"
            Write-Output "would submit:  $($result.planned.submit -join ' ')"
            Write-Output "would verify:  $($result.planned.verify -join ' ')"
            Write-Output "would poll:    $($result.planned.poll -join ' ')"
            if ($result.planned.reply.Count -gt 0) {
                Write-Output "would reply:   $($result.planned.reply -join ' ')"
            }
            Write-Output 'nothing was typed and no reply was sent (add -Send to forward once)'
        }
        else {
            Write-Output "reply file:    $($result.replyPath)"
            Write-Output '--- answer begins ---'
            Write-Output $result.replyText
            Write-Output '--- answer ends ---'
        }
    }
}
catch {
    $message = $_.Exception.Message
    $relayCode = Get-RelayErrorCode -Message $message
    switch -Regex ($message) {
        '^RLY0\d\d:' { $exitCode = 2 }
        '^RLY1\d\d:' { $exitCode = 2 }
        '^RLY2\d\d:' { $exitCode = 3 }
        '^RLY3\d\d:' { $exitCode = 4 }
        default { $exitCode = 1 }
    }
    if ($Json) {
        [pscustomobject]@{ status = 'error'; relayCode = $relayCode; message = $message } | ConvertTo-Json -Depth 4
    }
    else {
        Write-Error -Message $message -ErrorAction Continue
    }
}
exit $exitCode
