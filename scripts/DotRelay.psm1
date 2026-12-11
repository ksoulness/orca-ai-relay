#requires -Version 7.0
<#
DotRelay - one-shot message forwarding to one explicitly selected, already
logged-in web "dot" tab inside Orca's embedded browser.

Design rules enforced here (see docs/SAFETY.md):
  * The forwarded body is DATA. This module never evaluates, parses as a
    command, or acts on it. It is only ever handed to the browser composer
    through stdin (fill --value-stdin) and to the reply call through a file
    (--body-file / --text-file). The forwarded text is never run as code and
    is never interpolated into a shell command line.
  * Exactly one tab may match. Zero or several matches is a hard stop; the
    module never guesses between candidates.
  * A reply is only sent after a NEW answer appeared and stopped changing.
    Partial or unconfirmed answers are reported as transport status instead.
#>
Set-StrictMode -Version 3.0

function Get-RelayField {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function New-RelayFailure {
    param([Parameter(Mandatory)][string]$Code, [Parameter(Mandatory)][string]$Message)
    $exception = [System.InvalidOperationException]::new("${Code}: $Message")
    $exception.Data['RelayCode'] = $Code
    return $exception
}

function Get-RelayErrorCode {
    param([Parameter(Mandatory)][string]$Message)
    $match = [regex]::Match($Message, '^RLY(\d{3}):')
    if ($match.Success) { return [int]$match.Groups[1].Value }
    return -1
}

function Invoke-OrcaCommand {
    # Default invoker: the installed Orca CLI, reached over its normal channel.
    param([Parameter(Mandatory)][string[]]$Argv, [string]$Stdin)
    if ($PSBoundParameters.ContainsKey('Stdin') -and -not [string]::IsNullOrEmpty($Stdin)) {
        $output = $Stdin | & orca @Argv 2>&1
    }
    else {
        $output = & orca @Argv 2>&1
    }
    $code = $LASTEXITCODE
    $text = ($output | ForEach-Object { [string]$_ }) -join "`n"
    return [pscustomobject]@{ ExitCode = $code; Output = $text }
}

function Invoke-RelayOrca {
    param([Parameter(Mandatory)][scriptblock]$Orca, [Parameter(Mandatory)][string[]]$Argv, [string]$Stdin)
    if ($PSBoundParameters.ContainsKey('Stdin')) {
        $result = & $Orca $Argv $Stdin
    }
    else {
        $result = & $Orca $Argv
    }
    $exit = [int](Get-RelayField $result 'ExitCode')
    $output = [string](Get-RelayField $result 'Output')
    if ($exit -ne 0) {
        $snippet = $output
        if ($snippet.Length -gt 400) { $snippet = $snippet.Substring(0, 400) }
        throw (New-RelayFailure 'RLY050' ("orca {0} exited {1}: {2}" -f ($Argv -join ' '), $exit, $snippet))
    }
    return $output
}

function ConvertFrom-RelayEnvelope {
    param([Parameter(Mandatory)][string]$Json, [Parameter(Mandatory)][string]$What)
    if ([string]::IsNullOrWhiteSpace($Json)) {
        throw (New-RelayFailure 'RLY051' "$What returned no output")
    }
    $envelope = $null
    try { $envelope = $Json | ConvertFrom-Json -Depth 64 }
    catch {
        $snippet = $Json
        if ($snippet.Length -gt 400) { $snippet = $snippet.Substring(0, 400) }
        throw (New-RelayFailure 'RLY052' "$What did not return JSON: $snippet")
    }
    if ((Get-RelayField $envelope 'ok') -ne $true) {
        $snippet = $Json
        if ($snippet.Length -gt 400) { $snippet = $snippet.Substring(0, 400) }
        throw (New-RelayFailure 'RLY053' "$What reported a failure: $snippet")
    }
    return (Get-RelayField $envelope 'result')
}

function Get-RelayConfig {
    <#
      Loads and normalises dot-relay.json. Every site-specific value has to be
      supplied by the operator; nothing site-specific is baked into this repo.
    #>
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw (New-RelayFailure 'RLY101' "config file not found: $Path")
    }
    $raw = Get-Content -LiteralPath $Path -Raw
    $doc = $null
    try { $doc = $raw | ConvertFrom-Json -Depth 32 }
    catch { throw (New-RelayFailure 'RLY102' "config file is not valid JSON: $Path") }

    $dot = Get-RelayField $doc 'dot'
    $composer = Get-RelayField $doc 'composer'
    $reply = Get-RelayField $doc 'reply'
    $send = Get-RelayField $doc 'send'

    $urlPrefix = [string](Get-RelayField $dot 'urlPrefix')
    if ([string]::IsNullOrWhiteSpace($urlPrefix)) {
        throw (New-RelayFailure 'RLY103' 'dot.urlPrefix is required: the exact URL prefix of your logged-in dot conversation')
    }
    $expression = [string](Get-RelayField $reply 'expression')
    if ([string]::IsNullOrWhiteSpace($expression)) {
        throw (New-RelayFailure 'RLY104' 'reply.expression is required: a page-context expression that returns the last dot answer as text')
    }

    $worktree = [string](Get-RelayField $doc 'worktree')
    if ([string]::IsNullOrWhiteSpace($worktree)) { $worktree = 'all' }

    $roleRegex = [string](Get-RelayField $composer 'roleRegex')
    if ([string]::IsNullOrWhiteSpace($roleRegex)) { $roleRegex = '^textbox$' }
    $nameRegex = [string](Get-RelayField $composer 'nameRegex')
    $indexRaw = Get-RelayField $composer 'index'
    $index = $null
    if ($null -ne $indexRaw) { $index = [int]$indexRaw }

    $sendKey = [string](Get-RelayField $send 'key')
    if ([string]::IsNullOrWhiteSpace($sendKey)) { $sendKey = 'Enter' }
    $sendRef = [string](Get-RelayField $send 'ref')

    $settleMs = [int](Get-RelayField $reply 'settleMs'); if ($settleMs -le 0) { $settleMs = 3000 }
    $pollMs = [int](Get-RelayField $reply 'pollMs'); if ($pollMs -le 0) { $pollMs = 2000 }
    $timeoutMs = [int](Get-RelayField $reply 'timeoutMs'); if ($timeoutMs -le 0) { $timeoutMs = 240000 }

    return [pscustomobject]@{
        worktree        = $worktree
        urlPrefix       = $urlPrefix
        pageId          = [string](Get-RelayField $dot 'pageId')
        worktreeId      = [string](Get-RelayField $dot 'worktreeId')
        composerRole    = $roleRegex
        composerName    = $nameRegex
        composerIndex   = $index
        sendKey         = $sendKey
        sendRef         = $sendRef
        replyExpression = $expression
        settleMs        = $settleMs
        pollMs          = $pollMs
        timeoutMs       = $timeoutMs
    }
}

function Select-DotTab {
    <#
      Picks exactly one tab. Selection order: URL prefix filter, optional
      worktree id filter, optional pinned page id. Anything other than exactly
      one survivor is a hard stop so the relay can never type into the wrong
      conversation.
    #>
    param(
        [AllowEmptyCollection()][object[]]$Tabs,
        [Parameter(Mandatory)][string]$UrlPrefix,
        [string]$PageId,
        [string]$WorktreeId
    )
    $candidates = @()
    if ($null -ne $Tabs) {
        $candidates = @($Tabs | Where-Object {
                $_ -and ([string](Get-RelayField $_ 'url')).StartsWith($UrlPrefix, [System.StringComparison]::OrdinalIgnoreCase)
            })
    }
    if (-not [string]::IsNullOrWhiteSpace($WorktreeId)) {
        $candidates = @($candidates | Where-Object { [string](Get-RelayField $_ 'worktreeId') -eq $WorktreeId })
    }

    if (-not [string]::IsNullOrWhiteSpace($PageId)) {
        $pinned = @($candidates | Where-Object { [string](Get-RelayField $_ 'browserPageId') -eq $PageId })
        if ($pinned.Count -eq 1) { return $pinned[0] }
        throw (New-RelayFailure 'RLY010' "the pinned dot.pageId is not open at $UrlPrefix in the configured worktree; refusing to guess")
    }

    if ($candidates.Count -eq 1) { return $candidates[0] }
    if ($candidates.Count -eq 0) {
        throw (New-RelayFailure 'RLY012' "no browser tab matches $UrlPrefix in the configured worktree")
    }
    $described = ($candidates | ForEach-Object { "  - page {0} ({1})" -f (Get-RelayField $_ 'browserPageId'), [string](Get-RelayField $_ 'url') }) -join "`n"
    throw (New-RelayFailure 'RLY013' ("{0} tabs match {1}; pin dot.pageId (or dot.worktreeId) so exactly one is selected:`n{2}" -f $candidates.Count, $UrlPrefix, $described))
}

function Select-ComposerRef {
    <#
      Resolves the message input from an accessibility snapshot's ref map.
      With several matches the caller must state composer.index explicitly.
    #>
    param(
        [Parameter(Mandatory)]$Refs,
        [string]$RoleRegex = '^textbox$',
        [string]$NameRegex = '',
        [Nullable[int]]$Index = $null
    )
    $hits = New-Object System.Collections.Generic.List[object]
    foreach ($prop in $Refs.PSObject.Properties) {
        $role = [string](Get-RelayField $prop.Value 'role')
        $name = [string](Get-RelayField $prop.Value 'name')
        if (-not [string]::IsNullOrWhiteSpace($RoleRegex) -and -not ($role -match $RoleRegex)) { continue }
        if (-not [string]::IsNullOrWhiteSpace($NameRegex) -and -not ($name -match $NameRegex)) { continue }
        $hits.Add([pscustomobject]@{ ref = $prop.Name; role = $role; name = $name })
    }
    if ($hits.Count -eq 0) {
        throw (New-RelayFailure 'RLY020' "no element matches composer role '$RoleRegex' and name '$NameRegex' in this snapshot")
    }
    if ($null -eq $Index) {
        if ($hits.Count -gt 1) {
            $described = ($hits | ForEach-Object { "  - {0} ({1}) {2}" -f $_.ref, $_.role, $_.name }) -join "`n"
            throw (New-RelayFailure 'RLY022' ("{0} elements look like the composer; set composer.index to pick one:`n{1}" -f $hits.Count, $described))
        }
        return $hits[0]
    }
    if ($Index -lt 0 -or $Index -ge $hits.Count) {
        throw (New-RelayFailure 'RLY021' "composer.index $Index is out of range for $($hits.Count) matching element(s)")
    }
    return $hits[[int]$Index]
}

function Get-SettledReply {
    <#
      Polls a text provider until the answer differs from the pre-send baseline
      and stops changing for settleMs. Never returns a partial answer as final.
    #>
    param(
        [Parameter(Mandatory)][scriptblock]$Poll,
        [string]$Baseline = '',
        [int]$TimeoutMs = 240000,
        [int]$PollMs = 2000,
        [int]$SettleMs = 3000,
        [scriptblock]$Sleep = { param($ms) Start-Sleep -Milliseconds $ms },
        [scriptblock]$Clock = { Get-Date }
    )
    $started = & $Clock
    $last = $null
    $lastChange = $null
    while ($true) {
        $now = & $Clock
        if (($now - $started).TotalMilliseconds -gt $TimeoutMs) { break }
        $text = & $Poll
        if ($null -ne $text) { $text = [string]$text } else { $text = '' }
        if ([string]::IsNullOrWhiteSpace($text) -or $text -eq $Baseline) { $text = $null }
        if ($null -ne $text) {
            if ($null -eq $last -or $text -ne $last) {
                $last = $text
                $lastChange = $now
            }
            elseif ((($now - $lastChange).TotalMilliseconds) -ge $SettleMs) {
                return $last
            }
        }
        & $Sleep $PollMs
    }
    if ($null -ne $last) {
        throw (New-RelayFailure 'RLY301' 'the dot answer was still changing when the wait timed out; nothing was relayed')
    }
    throw (New-RelayFailure 'RLY300' 'no new dot answer appeared before the wait timed out; nothing was relayed')
}

function New-ReplyTarget {
    <#
      Decides where the answer goes back to. This is the ONLY place a reply
      destination is chosen, and it is chosen from the original request:
        orchestration -> orca orchestration reply --id <original message>
        bot-thread    -> orca bot reply (the thread/issue that woke this run)
        stdout        -> the caller's own chat turn
    #>
    param(
        [Parameter(Mandatory)][ValidateSet('stdout', 'orchestration', 'bot-thread')][string]$Source,
        [string]$MessageId,
        [string]$From
    )
    switch ($Source) {
        'orchestration' {
            if ([string]::IsNullOrWhiteSpace($MessageId)) {
                throw (New-RelayFailure 'RLY030' 'source orchestration needs the original message id (--message-id) so the answer returns to its requester')
            }
            $argv = @('orchestration', 'reply', '--id', $MessageId, '--body-file', '<BODY_FILE>')
            if (-not [string]::IsNullOrWhiteSpace($From)) { $argv += @('--from', $From) }
            return [pscustomobject]@{ kind = 'orchestration'; messageId = $MessageId; argvTemplate = $argv }
        }
        'bot-thread' {
            return [pscustomobject]@{ kind = 'bot-thread'; messageId = ''; argvTemplate = @('bot', 'reply', '--text-file', '<BODY_FILE>') }
        }
        default {
            return [pscustomobject]@{ kind = 'stdout'; messageId = ''; argvTemplate = @() }
        }
    }
}

function Get-RelayReplyText {
    param([Parameter(Mandatory)][scriptblock]$Orca, [Parameter(Mandatory)][string]$PageId, [Parameter(Mandatory)][string]$Expression)
    $raw = Invoke-RelayOrca -Orca $Orca -Argv @('eval', '--page', $PageId, '--expression', $Expression, '--json')
    $result = ConvertFrom-RelayEnvelope -Json $raw -What 'orca eval'
    $value = Get-RelayField $result 'result'
    if ($null -eq $value) { return '' }
    return ([string]$value)
}

function Invoke-DotRelay {
    <#
      One-shot relay. With -NoSend nothing is typed and no reply is sent: it
      resolves the tab, the composer and the reply target, then returns the
      exact command sequence it would run.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]$Config,
        [Parameter(Mandatory)][string]$Body,
        [ValidateSet('stdout', 'orchestration', 'bot-thread')][string]$Source = 'stdout',
        [string]$MessageId,
        [string]$From,
        [string]$ReplyPath,
        [switch]$NoSend,
        [scriptblock]$Orca
    )
    if ([string]::IsNullOrWhiteSpace($Body)) {
        throw (New-RelayFailure 'RLY100' 'the message body is empty; nothing to forward')
    }
    if ($null -eq $Orca) { $Orca = ${function:Invoke-OrcaCommand} }

    # Fail on a bad reply destination before anything reaches the page.
    $target = New-ReplyTarget -Source $Source -MessageId $MessageId -From $From

    $worktree = [string](Get-RelayField $Config 'worktree')
    $urlPrefix = [string](Get-RelayField $Config 'urlPrefix')
    $pageIdPin = [string](Get-RelayField $Config 'pageId')
    $worktreeIdPin = [string](Get-RelayField $Config 'worktreeId')
    $expression = [string](Get-RelayField $Config 'replyExpression')

    # 1. Locate the tab inside the configured scope only.
    $tabsRaw = Invoke-RelayOrca -Orca $Orca -Argv @('tab', 'list', '--worktree', $worktree, '--json')
    $tabsResult = ConvertFrom-RelayEnvelope -Json $tabsRaw -What 'orca tab list'
    $tabs = @(Get-RelayField $tabsResult 'tabs')
    $tab = Select-DotTab -Tabs $tabs -UrlPrefix $urlPrefix -PageId $pageIdPin -WorktreeId $worktreeIdPin
    $pageId = [string](Get-RelayField $tab 'browserPageId')
    if ([string]::IsNullOrWhiteSpace($pageId)) {
        throw (New-RelayFailure 'RLY011' 'the selected tab has no browser page id')
    }

    # 2. Re-read that exact tab and re-assert the URL prefix.
    $showRaw = Invoke-RelayOrca -Orca $Orca -Argv @('tab', 'show', '--page', $pageId, '--json')
    $shown = Get-RelayField (ConvertFrom-RelayEnvelope -Json $showRaw -What 'orca tab show') 'tab'
    $shownUrl = [string](Get-RelayField $shown 'url')
    if (-not $shownUrl.StartsWith($urlPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw (New-RelayFailure 'RLY014' "tab $pageId moved to a URL outside $urlPrefix; refusing to type into it")
    }

    # 3. Resolve the composer from a fresh interactive snapshot.
    $snapRaw = Invoke-RelayOrca -Orca $Orca -Argv @('snapshot', '--page', $pageId, '--interactive', '--compact', '--json')
    $snapshot = ConvertFrom-RelayEnvelope -Json $snapRaw -What 'orca snapshot'
    $refs = Get-RelayField $snapshot 'refs'
    if ($null -eq $refs) { throw (New-RelayFailure 'RLY023' 'the snapshot contained no element refs') }
    $composer = Select-ComposerRef -Refs $refs `
        -RoleRegex ([string](Get-RelayField $Config 'composerRole')) `
        -NameRegex ([string](Get-RelayField $Config 'composerName')) `
        -Index (Get-RelayField $Config 'composerIndex')
    $composerRef = "@$($composer.ref)"

    # 4. Baseline: the last answer that already exists, so only a NEW one counts.
    $baseline = Get-RelayReplyText -Orca $Orca -PageId $pageId -Expression $expression

    $sendKey = [string](Get-RelayField $Config 'sendKey')
    $sendRef = [string](Get-RelayField $Config 'sendRef')
    $submitArgv = if ([string]::IsNullOrWhiteSpace($sendRef)) {
        @('keypress', '--page', $pageId, '--key', $sendKey)
    }
    else {
        @('click', '--page', $pageId, '--element', $sendRef)
    }
    $verifyArgv = @('get', '--what', 'value', '--page', $pageId, '--element', $composerRef, '--json')
    $fillArgv = @('fill', '--page', $pageId, '--element', $composerRef, '--value-stdin')
    $pollArgv = @('eval', '--page', $pageId, '--expression', $expression, '--json')

    $resolution = [pscustomobject]@{
        pageId       = $pageId
        url          = $shownUrl
        worktreeId   = [string](Get-RelayField $shown 'worktreeId')
        composerRef  = $composerRef
        composerName = $composer.name
        baseline     = $baseline
        replyTarget  = $target.kind
    }

    $planned = [pscustomobject]@{
        fill   = $fillArgv
        submit = $submitArgv
        verify = $verifyArgv
        poll   = $pollArgv
        reply  = $target.argvTemplate
    }

    if ($NoSend) {
        return [pscustomobject]@{
            status     = 'planned'
            resolution = $resolution
            planned    = $planned
            replyText  = ''
            replyPath  = ''
        }
    }

    # 5. Send exactly once: body goes over stdin, never through argv.
    [void](Invoke-RelayOrca -Orca $Orca -Argv $fillArgv -Stdin $Body)
    [void](Invoke-RelayOrca -Orca $Orca -Argv $submitArgv)

    # 6. Confirm the composer is empty. If it is not, the send is unconfirmed:
    #    stop without resending, exactly as the transport-status rule requires.
    $verifyRaw = Invoke-RelayOrca -Orca $Orca -Argv $verifyArgv
    $verifyResult = ConvertFrom-RelayEnvelope -Json $verifyRaw -What 'orca get value'
    $remaining = [string](Get-RelayField $verifyResult 'value')
    if (-not [string]::IsNullOrWhiteSpace($remaining)) {
        throw (New-RelayFailure 'RLY200' 'the composer still holds text after submit, so the send is unconfirmed; nothing was resent and nothing was relayed')
    }

    # 7. Wait for a new, settled answer.
    $replyText = Get-SettledReply -Poll {
        Get-RelayReplyText -Orca $Orca -PageId $pageId -Expression $expression
    } -Baseline $baseline `
        -TimeoutMs ([int](Get-RelayField $Config 'timeoutMs')) `
        -PollMs ([int](Get-RelayField $Config 'pollMs')) `
        -SettleMs ([int](Get-RelayField $Config 'settleMs'))

    if ([string]::IsNullOrWhiteSpace($replyText)) {
        throw (New-RelayFailure 'RLY302' 'the dot answer was empty; nothing was relayed')
    }

    # 8. Hand the answer back, verbatim, to the original requester.
    $outPath = $ReplyPath
    if ([string]::IsNullOrWhiteSpace($outPath)) {
        $outPath = Join-Path ([System.IO.Path]::GetTempPath()) ("dot-relay-reply-{0}.txt" -f ([guid]::NewGuid().ToString('n')))
    }
    $outDir = Split-Path -Parent $outPath
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
    [System.IO.File]::WriteAllText($outPath, $replyText, [System.Text.UTF8Encoding]::new($false))

    if ($target.kind -ne 'stdout') {
        $replyArgv = @($target.argvTemplate | ForEach-Object {
                if ($_ -eq '<BODY_FILE>') { $outPath } else { $_ }
            })
        [void](Invoke-RelayOrca -Orca $Orca -Argv $replyArgv)
    }

    return [pscustomobject]@{
        status     = 'replied'
        resolution = $resolution
        planned    = $planned
        replyText  = $replyText
        replyPath  = $outPath
    }
}

Export-ModuleMember -Function Get-RelayField, New-RelayFailure, Get-RelayErrorCode,
Invoke-OrcaCommand, Invoke-RelayOrca, ConvertFrom-RelayEnvelope, Get-RelayConfig,
Select-DotTab, Select-ComposerRef, Get-SettledReply, New-ReplyTarget,
Get-RelayReplyText, Invoke-DotRelay
