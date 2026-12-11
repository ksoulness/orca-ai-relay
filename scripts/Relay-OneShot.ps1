#requires -Version 7.0
<#
One-shot relay entry point.

  List the configured destinations (no typing, no reply):
    ./scripts/Relay-OneShot.ps1 -ConfigPath ./relay.json -ListDestinations

  Resolve only (no typing, no reply):
    ./scripts/Relay-OneShot.ps1 -ConfigPath ./relay.json -BodyFile ./message.txt -Destination dot

  Actually forward once and relay the answer back:
    ./scripts/Relay-OneShot.ps1 -ConfigPath ./relay.json -BodyFile ./message.txt -Destination dot -Send

-Destination must be one of the names configured under "targets". With a single
destination configured it may be omitted. An unknown, removed or ambiguous name
is refused; the relay never falls back to another destination.

Exit codes: 0 ok, 2 config/selection problem, 3 unconfirmed send,
4 wait/relay problem, 1 unexpected.
#>
[CmdletBinding(DefaultParameterSetName = 'FromFile')]
param(
    [Parameter(Mandatory)][string]$ConfigPath,
    [Parameter(ParameterSetName = 'List', Mandatory)][switch]$ListDestinations,
    [Parameter(ParameterSetName = 'FromFile', Mandatory)][string]$BodyFile,
    [Parameter(ParameterSetName = 'FromText', Mandatory)][string]$Body,
    [Parameter(ParameterSetName = 'FromFile')]
    [Parameter(ParameterSetName = 'FromText')]
    [string]$Destination,
    [Parameter(ParameterSetName = 'FromFile')]
    [Parameter(ParameterSetName = 'FromText')]
    [ValidateSet('stdout', 'orchestration', 'bot-thread')][string]$Source = 'stdout',
    [Parameter(ParameterSetName = 'FromFile')]
    [Parameter(ParameterSetName = 'FromText')]
    [string]$MessageId,
    [Parameter(ParameterSetName = 'FromFile')]
    [Parameter(ParameterSetName = 'FromText')]
    [string]$From,
    [Parameter(ParameterSetName = 'FromFile')]
    [Parameter(ParameterSetName = 'FromText')]
    [string]$ReplyPath,
    [Parameter(ParameterSetName = 'FromFile')]
    [Parameter(ParameterSetName = 'FromText')]
    [switch]$Send,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'DotRelay.psm1') -Force

$exitCode = 0
try {
    $config = Get-RelayConfig -Path $ConfigPath

    if ($PSCmdlet.ParameterSetName -eq 'List') {
        $targets = @($config.targets)
        if ($Json) {
            [pscustomobject]@{
                status       = 'destinations'
                worktree     = [string]$config.worktree
                destinations = @($targets | ForEach-Object {
                        [pscustomobject]@{ name = $_.name; label = $_.label; urlPrefix = $_.urlPrefix }
                    })
            } | ConvertTo-Json -Depth 6
        }
        else {
            $width = ($targets | ForEach-Object { $_.name.Length } | Measure-Object -Maximum).Maximum
            Write-Output ("destinations:  {0} configured" -f $targets.Count)
            foreach ($t in $targets) {
                $label = if ([string]::IsNullOrWhiteSpace($t.label)) { '' } else { " ($($t.label))" }
                Write-Output ("  - {0}{1}{2}" -f $t.name.PadRight($width), $label, "  $($t.urlPrefix)")
            }
            if ($targets.Count -gt 1) {
                Write-Output 'name exactly one with -Destination <name>; an unlisted name is refused'
            }
            Write-Output 'nothing was typed and no reply was sent'
        }
        exit 0
    }

    $payload = if ($PSCmdlet.ParameterSetName -eq 'FromFile') {
        if (-not (Test-Path -LiteralPath $BodyFile -PathType Leaf)) {
            throw (New-RelayFailure 'RLY105' "body file not found: $BodyFile")
        }
        [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $BodyFile).ProviderPath)
    }
    else {
        $Body
    }

    $result = Invoke-DotRelay -Config $config -Body $payload -Destination $Destination -Source $Source `
        -MessageId $MessageId -From $From -ReplyPath $ReplyPath -NoSend:(-not $Send)

    if ($Json) {
        $result | ConvertTo-Json -Depth 8
    }
    else {
        $r = $result.resolution
        Write-Output "status:        $($result.status)"
        Write-Output "destination:   $($r.destination)"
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
