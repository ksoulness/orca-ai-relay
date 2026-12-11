#requires -Version 7.0
<#
Offline test suite for orca-dot-relay.

Every test runs against synthetic fixtures in tests/fixtures. The Orca CLI is
never called: a fake invoker is injected where a relay step would talk to the
runtime, so nothing is typed into a page and no mail is sent.

  pwsh -NoProfile -File tests/Run-Tests.ps1
  pwsh -NoProfile -File tests/Run-Tests.ps1 -IncludeAudit
#>
[CmdletBinding()]
param([switch]$IncludeAudit)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$fixtureDir = Join-Path $PSScriptRoot 'fixtures'

Import-Module (Join-Path $repoRoot 'scripts/DotRelay.psm1') -Force

$script:Passed = 0
$script:Failed = 0
$script:Failures = New-Object System.Collections.Generic.List[string]

function Test-Case {
    param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][scriptblock]$Body)
    try {
        & $Body
        $script:Passed++
        Write-Host ("PASS  {0}" -f $Name) -ForegroundColor DarkGreen
    }
    catch {
        $script:Failed++
        $script:Failures.Add(("{0} :: {1}" -f $Name, $_.Exception.Message))
        Write-Host ("FAIL  {0}" -f $Name) -ForegroundColor Red
        Write-Host ("      {0}" -f $_.Exception.Message) -ForegroundColor DarkRed
    }
}

function Assert-Equal {
    param($Expected, $Actual, [string]$Label = '')
    if ("$Expected" -ne "$Actual") { throw "expected [$Expected] got [$Actual] $Label" }
}

function Assert-True {
    param([bool]$Condition, [string]$Label = '')
    if (-not $Condition) { throw "expected true: $Label" }
}

function Assert-False {
    param([bool]$Condition, [string]$Label = '')
    if ($Condition) { throw "expected false: $Label" }
}

function Assert-Fails {
    param([Parameter(Mandatory)][scriptblock]$Body, [Parameter(Mandatory)][string]$Code)
    try { & $Body }
    catch {
        $message = $_.Exception.Message
        if (-not $message.StartsWith($Code + ':')) { throw "expected $Code, got: $message" }
        return $message
    }
    throw "expected $Code but the call succeeded"
}

function Get-Fixture {
    param([Parameter(Mandatory)][string]$Name)
    Get-Content -LiteralPath (Join-Path $fixtureDir $Name) -Raw | ConvertFrom-Json -Depth 32
}

function Get-FixtureText {
    param([Parameter(Mandatory)][string]$Name)
    Get-Content -LiteralPath (Join-Path $fixtureDir $Name) -Raw
}

function New-FakeOrca {
    <#
      Records every call and answers from fixtures. Read responses are fixed;
      eval walks the reply-polls sequence so stability can be observed.

      State lives in $script:Fake because a scriptblock handed to the module
      keeps the test script's session state, so only script-scoped names are
      guaranteed to resolve while the module calls it.
    #>
    param(
        [string]$TabsFixture = 'tabs-one.json',
        [string]$SnapshotFixture = 'snapshot-dot.json',
        [string]$VerifyFixture = 'verify-empty.json',
        [string]$PollsFixture = 'reply-polls.json'
    )
    $pollsDoc = Get-Fixture $PollsFixture
    $script:Fake = @{
        calls     = New-Object System.Collections.Generic.List[object]
        pollIndex = 0
        baseline  = [string]$pollsDoc.baseline
        polls     = @($pollsDoc.polls)
        tabs      = Get-FixtureText $TabsFixture
        snapshot  = Get-FixtureText $SnapshotFixture
        verify    = Get-FixtureText $VerifyFixture
    }
    $invoker = {
        param([string[]]$Argv, [string]$Stdin)
        $state = $script:Fake
        $state.calls.Add([pscustomobject]@{ argv = @($Argv); stdin = $Stdin })
        $line = ($Argv -join ' ')
        $output = switch -Regex ($line) {
            '^tab list' { $state.tabs; break }
            '^tab show' { $state.show; break }
            '^snapshot' { $state.snapshot; break }
            '^get ' { $state.verify; break }
            '^eval ' {
                $idx = [Math]::Max(0, $state.pollIndex - 1)
                $value = if ($state.pollIndex -eq 0) { $state.baseline } else { $state.polls[[Math]::Min($idx, $state.polls.Count - 1)] }
                $state.pollIndex++
                [pscustomobject]@{
                    ok     = $true
                    result = [pscustomobject]@{ result = $value }
                } | ConvertTo-Json -Depth 8
                break
            }
            '^fill ' { '{"ok":true,"result":{"filled":true}}'; break }
            '^keypress' { '{"ok":true,"result":{"pressed":true}}'; break }
            '^click ' { '{"ok":true,"result":{"clicked":true}}'; break }
            '^orchestration reply' { '{"ok":true,"result":{"sent":true}}'; break }
            '^bot reply' { '{"ok":true,"result":{"sent":true}}'; break }
            default { '{"ok":true,"result":{}}' }
        }
        return [pscustomobject]@{ ExitCode = 0; Output = $output }
    }
    $script:Fake.show = Get-FixtureText 'tab-show.json'
    return [pscustomobject]@{ Invoker = $invoker; State = $script:Fake }
}

function Get-CallsWithPrefix {
    param($Calls, [Parameter(Mandatory)][string]$Prefix)
    @($Calls | Where-Object { ($_.argv -join ' ').StartsWith($Prefix) })
}

# ---------------------------------------------------------------- config ----

Test-Case 'config: loads the shipped example keys and applies defaults' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    Assert-Equal 'all' $cfg.worktree
    Assert-Equal 'https://web-dot.example/dots/conversation-alpha' $cfg.urlPrefix
    Assert-Equal 'Message dot' $cfg.composerName
    Assert-Equal 'Enter' $cfg.sendKey
}

Test-Case 'config: a missing urlPrefix is refused' {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-cfg-{0}.json" -f ([guid]::NewGuid().ToString('n')))
    '{"reply":{"expression":"1"}}' | Set-Content -LiteralPath $tmp -NoNewline
    try { [void](Assert-Fails { Get-RelayConfig -Path $tmp } 'RLY103') }
    finally { Remove-Item -LiteralPath $tmp -Force }
}

Test-Case 'config: a missing reply expression is refused' {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-cfg-{0}.json" -f ([guid]::NewGuid().ToString('n')))
    '{"dot":{"urlPrefix":"https://web-dot.example/dots/x"}}' | Set-Content -LiteralPath $tmp -NoNewline
    try { [void](Assert-Fails { Get-RelayConfig -Path $tmp } 'RLY104') }
    finally { Remove-Item -LiteralPath $tmp -Force }
}

# ------------------------------------------------------------ tab select ----

Test-Case 'tab: exactly one matching tab is selected' {
    $tabs = @((Get-Fixture 'tabs-one.json').result.tabs)
    $tab = Select-DotTab -Tabs $tabs -UrlPrefix 'https://web-dot.example/dots/'
    Assert-Equal '22222222-2222-4222-8222-222222222222' $tab.browserPageId
}

Test-Case 'tab: no matching tab is refused, not guessed' {
    $tabs = @((Get-Fixture 'tabs-none.json').result.tabs)
    [void](Assert-Fails { Select-DotTab -Tabs $tabs -UrlPrefix 'https://web-dot.example/dots/' } 'RLY012')
}

Test-Case 'tab: two matching tabs are refused and both are named' {
    $tabs = @((Get-Fixture 'tabs-two.json').result.tabs)
    $message = Assert-Fails { Select-DotTab -Tabs $tabs -UrlPrefix 'https://web-dot.example/dots/' } 'RLY013'
    Assert-True ($message.Contains('22222222-2222-4222-8222-222222222222')) 'first candidate named'
    Assert-True ($message.Contains('33333333-3333-4333-8333-333333333333')) 'second candidate named'
}

Test-Case 'tab: a pinned page id that is not open is refused' {
    $tabs = @((Get-Fixture 'tabs-one.json').result.tabs)
    [void](Assert-Fails {
            Select-DotTab -Tabs $tabs -UrlPrefix 'https://web-dot.example/dots/' -PageId '99999999-9999-4999-8999-999999999999'
        } 'RLY010')
}

Test-Case 'tab: pinning the page id selects it among several matches' {
    $tabs = @((Get-Fixture 'tabs-two.json').result.tabs)
    $tab = Select-DotTab -Tabs $tabs -UrlPrefix 'https://web-dot.example/dots/' -PageId '33333333-3333-4333-8333-333333333333'
    Assert-Equal '33333333-3333-4333-8333-333333333333' $tab.browserPageId
}

Test-Case 'tab: the worktree id narrows several matches to one' {
    $tabs = @((Get-Fixture 'tabs-two.json').result.tabs)
    $tab = Select-DotTab -Tabs $tabs -UrlPrefix 'https://web-dot.example/dots/' -WorktreeId 'folder:bbbbbbbb-0000-4000-8000-00000000000b'
    Assert-Equal '22222222-2222-4222-8222-222222222222' $tab.browserPageId
}

# -------------------------------------------------------- composer select ----

Test-Case 'composer: the named textbox wins over a search box' {
    $refs = (Get-Fixture 'snapshot-dot.json').result.refs
    $composer = Select-ComposerRef -Refs $refs -RoleRegex '^textbox$' -NameRegex 'Message dot'
    Assert-Equal 'e4' $composer.ref
}

Test-Case 'composer: two candidates without an index are refused' {
    $refs = (Get-Fixture 'snapshot-two-composers.json').result.refs
    [void](Assert-Fails { Select-ComposerRef -Refs $refs -RoleRegex '^textbox$' -NameRegex 'Message dot' } 'RLY022')
}

Test-Case 'composer: an explicit index picks one candidate' {
    $refs = (Get-Fixture 'snapshot-two-composers.json').result.refs
    $composer = Select-ComposerRef -Refs $refs -RoleRegex '^textbox$' -NameRegex 'Message dot' -Index 1
    Assert-Equal 'e2' $composer.ref
}

Test-Case 'composer: an out of range index is refused' {
    $refs = (Get-Fixture 'snapshot-two-composers.json').result.refs
    [void](Assert-Fails { Select-ComposerRef -Refs $refs -RoleRegex '^textbox$' -NameRegex 'Message dot' -Index 7 } 'RLY021')
}

Test-Case 'composer: no candidate is refused' {
    $refs = (Get-Fixture 'snapshot-dot.json').result.refs
    [void](Assert-Fails { Select-ComposerRef -Refs $refs -RoleRegex '^textbox$' -NameRegex 'NoSuchComposer' } 'RLY020')
}

# ---------------------------------------------------------- reply settle ----

Test-Case 'reply: a settled new answer is returned, partial text is not' {
    $polls = @((Get-Fixture 'reply-polls.json').polls)
    $baseline = (Get-Fixture 'reply-polls.json').baseline
    $state = @{ i = 0 }
    $text = Get-SettledReply -Baseline $baseline -TimeoutMs 5000 -PollMs 0 -SettleMs 0 -Sleep { param($ms) } -Clock { Get-Date } -Poll {
        $value = $polls[[Math]::Min($state.i, $polls.Count - 1)]
        $state.i++
        $value
    }
    Assert-True ($text.Contains('Second line kept verbatim.')) 'final text, not a partial'
    Assert-Equal $polls[-1] $text
}

Test-Case 'reply: only the unchanged baseline times out as RLY300' {
    $baseline = 'Earlier synthetic answer.'
    [void](Assert-Fails {
            Get-SettledReply -Baseline $baseline -TimeoutMs 0 -PollMs 0 -SettleMs 0 -Sleep { param($ms) } -Clock { Get-Date } -Poll { $baseline }
        } 'RLY300')
}

Test-Case 'reply: text still changing at the deadline is refused as RLY301' {
    $state = @{ i = 0 }
    [void](Assert-Fails {
            Get-SettledReply -Baseline '' -TimeoutMs 30 -PollMs 0 -SettleMs 100000 -Sleep { param($ms) } -Clock { Get-Date } -Poll {
                $state.i++
                ('chunk {0}' -f $state.i)
            }
        } 'RLY301')
}

# ------------------------------------------------------------ reply target ----

Test-Case 'reply target: orchestration answers the original message id' {
    $target = New-ReplyTarget -Source 'orchestration' -MessageId 'msg_synthetic_0001' -From 'orca_session_id:test'
    Assert-Equal 'orchestration' $target.kind
    Assert-Equal 'orchestration reply --id msg_synthetic_0001 --body-file <BODY_FILE> --from orca_session_id:test' ($target.argvTemplate -join ' ')
}

Test-Case 'reply target: orchestration without a message id is refused' {
    [void](Assert-Fails { New-ReplyTarget -Source 'orchestration' } 'RLY030')
}

Test-Case 'reply target: chat answers in the thread that woke the run' {
    $target = New-ReplyTarget -Source 'bot-thread'
    Assert-Equal 'bot reply --text-file <BODY_FILE>' ($target.argvTemplate -join ' ')
}

Test-Case 'reply target: stdout sends no mail at all' {
    $target = New-ReplyTarget -Source 'stdout'
    Assert-Equal 0 $target.argvTemplate.Count
}

# ------------------------------------------------------------- plan mode ----

Test-Case 'plan mode: resolves the tab and sends nothing' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    $fake = New-FakeOrca
    $request = Get-Fixture 'orchestration-message.json'
    $result = Invoke-DotRelay -Config $config -Body $request.body -Source 'orchestration' `
        -MessageId $request.id -Orca $fake.Invoker -NoSend

    Assert-Equal 'planned' $result.status
    Assert-Equal '22222222-2222-4222-8222-222222222222' $result.resolution.pageId
    Assert-Equal '@e4' $result.resolution.composerRef
    Assert-Equal 'orchestration' $result.resolution.replyTarget
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'fill').Count
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'keypress').Count
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'click').Count
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'orchestration reply').Count
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'bot reply').Count
    Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'tab list').Count
    Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'snapshot').Count
}

Test-Case 'plan mode: the body never appears in a command line' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    $fake = New-FakeOrca
    $request = Get-Fixture 'orchestration-message.json'
    [void](Invoke-DotRelay -Config $config -Body $request.body -Source 'stdout' -Orca $fake.Invoker -NoSend)
    $joined = ($fake.State.calls | ForEach-Object { $_.argv -join ' ' }) -join ' || '
    Assert-False ($joined.Contains('Forward this text verbatim')) 'body must stay out of argv'
}

# --------------------------------------------------------------- one shot ----

Test-Case 'send: body goes over stdin, then submit, verify, poll, reply once' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    $fake = New-FakeOrca
    $request = Get-Fixture 'orchestration-message.json'
    $replyPath = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-out-{0}.txt" -f ([guid]::NewGuid().ToString('n')))
    try {
        $result = Invoke-DotRelay -Config $config -Body $request.body -Source 'orchestration' `
            -MessageId $request.id -ReplyPath $replyPath -Orca $fake.Invoker

        Assert-Equal 'replied' $result.status

        $fills = Get-CallsWithPrefix $fake.State.calls 'fill'
        Assert-Equal 1 $fills.Count 'exactly one fill'
        Assert-Equal $request.body $fills[0].stdin 'body handed over verbatim on stdin'
        Assert-True (($fills[0].argv -join ' ').Contains('--value-stdin')) 'fill uses stdin'
        Assert-False (($fills[0].argv -join ' ').Contains('Forward this')) 'body not in fill argv'

        Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'keypress').Count
        Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'get ').Count

        $replies = Get-CallsWithPrefix $fake.State.calls 'orchestration reply'
        Assert-Equal 1 $replies.Count 'one reply'
        Assert-True (($replies[0].argv -join ' ').Contains('--id msg_synthetic_0001')) 'answers the original message'
        Assert-False (($replies[0].argv -join ' ').Contains('Second line')) 'answer is not inlined in argv'

        $expected = (Get-Fixture 'reply-polls.json').polls[-1]
        Assert-Equal $expected ([System.IO.File]::ReadAllText($replyPath)) 'answer file is exact'
        Assert-True ([System.IO.File]::ReadAllText($replyPath).Contains("`n")) 'multiline answer preserved'
    }
    finally { if (Test-Path -LiteralPath $replyPath) { Remove-Item -LiteralPath $replyPath -Force } }
}

Test-Case 'send: an unconfirmed submit stops without resending or replying' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    $fake = New-FakeOrca -VerifyFixture 'verify-not-empty.json'
    $request = Get-Fixture 'orchestration-message.json'
    $message = Assert-Fails {
        Invoke-DotRelay -Config $config -Body $request.body -Source 'orchestration' -MessageId $request.id -Orca $fake.Invoker
    } 'RLY200'
    Assert-True ($message.Contains('nothing was resent')) 'states plainly that nothing was resent'
    Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'fill').Count 'no second fill'
    Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'keypress').Count 'no second submit'
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'orchestration reply').Count 'no reply sent'
}

Test-Case 'send: an empty body is refused before anything reaches the page' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    $fake = New-FakeOrca
    [void](Assert-Fails { Invoke-DotRelay -Config $config -Body '   ' -Orca $fake.Invoker } 'RLY100')
    Assert-Equal 0 $fake.State.calls.Count 'no runtime call at all'
}

# ------------------------------------------------------------ static guard ----

Test-Case 'guard: the scripts never evaluate forwarded content' {
    $scripts = Get-ChildItem -LiteralPath (Join-Path $repoRoot 'scripts') -File -Recurse
    $banned = 'Invoke-Expression', 'iex ', 'ScriptBlock]::Create', 'Start-Process', 'Invoke-Item', '& $Body', 'cmd /c'
    foreach ($file in $scripts) {
        $text = Get-Content -LiteralPath $file.FullName -Raw
        foreach ($token in $banned) {
            Assert-False ($text.Contains($token)) ("{0} must not contain {1}" -f $file.Name, $token)
        }
    }
}

Test-Case 'guard: no script passes the body through a --value flag' {
    $scripts = Get-ChildItem -LiteralPath (Join-Path $repoRoot 'scripts') -File -Recurse
    foreach ($file in $scripts) {
        $text = Get-Content -LiteralPath $file.FullName -Raw
        Assert-False ($text -match '--value\s+\$') ("{0} must not build --value from a variable" -f $file.Name)
        Assert-False ($text -match '--body\s+\$') ("{0} must not build --body from a variable" -f $file.Name)
    }
}

# ------------------------------------------------------------------ audit ----

Test-Case 'cli: a missing config file exits 2 without any browser work' {
    $entry = Join-Path $repoRoot 'scripts/Relay-OneShot.ps1'
    $missing = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-absent-{0}.json" -f ([guid]::NewGuid().ToString('n')))
    $output = & pwsh -NoProfile -File $entry -ConfigPath $missing -Body 'synthetic' 2>&1
    $code = $LASTEXITCODE
    Assert-Equal 2 $code ('unexpected output: ' + ($output -join ' '))
}

Test-Case 'cli: a missing body file exits 2' {
    $entry = Join-Path $repoRoot 'scripts/Relay-OneShot.ps1'
    $missingBody = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-absent-{0}.txt" -f ([guid]::NewGuid().ToString('n')))
    $output = & pwsh -NoProfile -File $entry -ConfigPath (Join-Path $fixtureDir 'config-test.json') -BodyFile $missingBody 2>&1
    $code = $LASTEXITCODE
    Assert-Equal 2 $code ('unexpected output: ' + ($output -join ' '))
}

if ($IncludeAudit) {
    Test-Case 'audit: no sensitive or proprietary data in tracked files' {
        $audit = Join-Path $repoRoot 'scripts/Audit-Staged.ps1'
        $output = & $audit -RepoRoot $repoRoot 2>&1
        if ($LASTEXITCODE -ne 0) { throw ($output -join "`n") }
    }
}

Write-Host ''
Write-Host ("passed {0}, failed {1}" -f $script:Passed, $script:Failed)
if ($script:Failed -gt 0) {
    Write-Host ''
    foreach ($line in $script:Failures) { Write-Host ("  {0}" -f $line) -ForegroundColor Red }
    exit 1
}
exit 0
