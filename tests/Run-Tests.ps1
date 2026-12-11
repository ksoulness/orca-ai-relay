#requires -Version 7.0
<#
Offline test suite for orca-ai-relay.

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

function New-TempConfig {
    <#
      Writes a throwaway config and returns its path. Used by the add/remove
      tests, which edit a destination list the way an operator would.
    #>
    param([Parameter(Mandatory)][string]$Json)
    $path = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-cfg-{0}.json" -f ([guid]::NewGuid().ToString('n')))
    [System.IO.File]::WriteAllText($path, $Json, [System.Text.UTF8Encoding]::new($false))
    return $path
}

function Remove-TempFile {
    param([string]$Path)
    if (-not [string]::IsNullOrWhiteSpace($Path) -and (Test-Path -LiteralPath $Path)) {
        Remove-Item -LiteralPath $Path -Force
    }
}

function New-MultiFakeOrca {
    <#
      Fake invoker wired to the three open destinations of the multi-target
      fixtures: each page answers with its own tab and its own snapshot, so a
      test can tell which destination the relay really used.
    #>
    New-FakeOrca -TabsFixture 'tabs-multi.json' `
        -ShowByPage @{
            '22222222-2222-4222-8222-222222222222' = Get-FixtureText 'tab-show.json'
            '44444444-4444-4444-8444-444444444444' = Get-FixtureText 'tab-show-gpt.json'
            '99999999-9999-4999-8999-999999999998' = Get-FixtureText 'tab-show-muse.json'
        } `
        -SnapshotByPage @{
            '22222222-2222-4222-8222-222222222222' = Get-FixtureText 'snapshot-dot.json'
            '44444444-4444-4444-8444-444444444444' = Get-FixtureText 'snapshot-gpt.json'
            '99999999-9999-4999-8999-999999999998' = Get-FixtureText 'snapshot-muse.json'
        }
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
        [string]$PollsFixture = 'reply-polls.json',
        [hashtable]$SnapshotByPage = @{},
        [hashtable]$ShowByPage = @{}
    )
    $pollsDoc = Get-Fixture $PollsFixture
    $script:Fake = @{
        calls          = New-Object System.Collections.Generic.List[object]
        pollIndex      = 0
        baseline       = [string]$pollsDoc.baseline
        polls          = @($pollsDoc.polls)
        tabs           = Get-FixtureText $TabsFixture
        snapshot       = Get-FixtureText $SnapshotFixture
        verify         = Get-FixtureText $VerifyFixture
        snapshotByPage = $SnapshotByPage
        showByPage     = $ShowByPage
    }
    $invoker = {
        param([string[]]$Argv, [string]$Stdin)
        $state = $script:Fake
        $state.calls.Add([pscustomobject]@{ argv = @($Argv); stdin = $Stdin })
        $line = ($Argv -join ' ')
        $pageId = ''
        $pageAt = [array]::IndexOf($Argv, '--page')
        if ($pageAt -ge 0 -and ($pageAt + 1) -lt $Argv.Count) { $pageId = [string]$Argv[$pageAt + 1] }
        $output = switch -Regex ($line) {
            '^tab list' { $state.tabs; break }
            '^tab show' {
                if ($state.showByPage.Count -gt 0 -and $state.showByPage.ContainsKey($pageId)) {
                    $state.showByPage[$pageId]
                }
                else { $state.show }
                break
            }
            '^snapshot' {
                if ($state.snapshotByPage.Count -gt 0 -and $state.snapshotByPage.ContainsKey($pageId)) {
                    $state.snapshotByPage[$pageId]
                }
                else { $state.snapshot }
                break
            }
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

# ------------------------------------------------------- destination set ----

Test-Case 'config: several destinations load, each self-contained' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    Assert-Equal 'Dot,gpt,Muse网页,Hark' ($cfg.targetNames -join ',')
    Assert-Equal 4 @($cfg.targets).Count
    $gpt = @($cfg.targets | Where-Object { $_.name -eq 'gpt' })[0]
    Assert-Equal 'https://web-gpt.example/t/thread-nine' $gpt.urlPrefix
    Assert-Equal 'Message gpt' $gpt.composerName
    Assert-Equal "(() => 'synthetic gpt')()" $gpt.replyExpression
    Assert-Equal '' $cfg.urlPrefix 'flat aliases stay empty when several destinations exist'
}

Test-Case 'config: the shipped example lists the documented public destinations' {
    $cfg = Get-RelayConfig -Path (Join-Path $repoRoot 'templates/relay.example.json')
    $expected = 'Dot', 'gpt', 'Muse网页', 'Hark', 'AGY', 'Claude', '豆包', 'DeepSeek'
    Assert-Equal ($expected -join ',') ($cfg.targetNames -join ',')
    foreach ($t in $cfg.targets) {
        Assert-True (-not [string]::IsNullOrWhiteSpace($t.urlPrefix)) ("{0} needs a placeholder prefix" -f $t.name)
        Assert-True (-not [string]::IsNullOrWhiteSpace($t.replyExpression)) ("{0} needs an answer expression" -f $t.name)
    }
}

Test-Case 'config: the shipped single-Dot example still loads as one destination' {
    $cfg = Get-RelayConfig -Path (Join-Path $repoRoot 'templates/relay.single-dot.example.json')
    Assert-Equal 1 @($cfg.targets).Count
    Assert-Equal 'dot' @($cfg.targets)[0].name
    Assert-True (-not [string]::IsNullOrWhiteSpace($cfg.urlPrefix)) 'the flat single-dot aliases still resolve'
    Assert-Equal 'Enter' $cfg.sendKey
}

Test-Case 'config: a dot block beside a targets map is refused' {
    $path = New-TempConfig '{"dot":{"urlPrefix":"https://web-dot.example/chat"},"targets":{"gpt":{"urlPrefix":"https://web-gpt.example/chat","reply":{"expression":"1"}}}}'
    try { [void](Assert-Fails { Get-RelayConfig -Path $path } 'RLY113') } finally { Remove-TempFile $path }
}

Test-Case 'config: an empty targets map is refused' {
    $path = New-TempConfig '{"targets":{}}'
    try { [void](Assert-Fails { Get-RelayConfig -Path $path } 'RLY116') } finally { Remove-TempFile $path }
}

Test-Case 'config: an unknown or removed key inside a destination is refused' {
    $path = New-TempConfig '{"targets":{"gpt":{"urlPrefixx":"https://web-gpt.example/chat","reply":{"expression":"1"}}}}'
    try {
        $message = Assert-Fails { Get-RelayConfig -Path $path } 'RLY115'
        Assert-True ($message.Contains('urlPrefixx')) 'names the offending key'
    }
    finally { Remove-TempFile $path }
}

Test-Case 'config: an unknown key inside a nested block is refused' {
    $path = New-TempConfig '{"targets":{"gpt":{"urlPrefix":"https://web-gpt.example/chat","reply":{"expression":"1","retryMs":5}}}}'
    try { [void](Assert-Fails { Get-RelayConfig -Path $path } 'RLY115') } finally { Remove-TempFile $path }
}

Test-Case 'config: shared blocks beside a targets map are refused' {
    $path = New-TempConfig '{"composer":{"nameRegex":"Message"},"targets":{"gpt":{"urlPrefix":"https://web-gpt.example/chat","reply":{"expression":"1"}}}}'
    try { [void](Assert-Fails { Get-RelayConfig -Path $path } 'RLY115') } finally { Remove-TempFile $path }
}

Test-Case 'config: a destination without its own answer expression is refused' {
    $path = New-TempConfig '{"targets":{"gpt":{"urlPrefix":"https://web-gpt.example/chat"}}}'
    try {
        $message = Assert-Fails { Get-RelayConfig -Path $path } 'RLY104'
        Assert-True ($message.Contains('targets.gpt.reply.expression')) 'names the destination'
    }
    finally { Remove-TempFile $path }
}

Test-Case 'config: a destination without its own url prefix is refused' {
    $path = New-TempConfig '{"targets":{"gpt":{"reply":{"expression":"1"}}}}'
    try {
        $message = Assert-Fails { Get-RelayConfig -Path $path } 'RLY103'
        Assert-True ($message.Contains('targets.gpt.urlPrefix')) 'names the destination'
    }
    finally { Remove-TempFile $path }
}

Test-Case 'config: a destination name with surrounding whitespace is refused' {
    $path = New-TempConfig '{"targets":{" gpt":{"urlPrefix":"https://web-gpt.example/chat","reply":{"expression":"1"}}}}'
    try { [void](Assert-Fails { Get-RelayConfig -Path $path } 'RLY117') } finally { Remove-TempFile $path }
}

Test-Case 'config: names differing only by letter case are refused' {
    $path = New-TempConfig '{"targets":{"Dot":{"urlPrefix":"https://web-dot.example/chat","reply":{"expression":"1"}},"dot":{"urlPrefix":"https://web-dot.example/chat2","reply":{"expression":"1"}}}}'
    try { [void](Assert-Fails { Get-RelayConfig -Path $path } 'RLY102') } finally { Remove-TempFile $path }
}

# ---------------------------------------------------------- destination ----

Test-Case 'destination: an exact configured name resolves' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $dest = Resolve-RelayTarget -Config $cfg -Destination 'Muse网页'
    Assert-Equal 'Muse网页' $dest.name
    Assert-Equal 'https://web-muse.example/chat/session' $dest.urlPrefix
}

Test-Case 'destination: letter case alone does not have to match' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $dest = Resolve-RelayTarget -Config $cfg -Destination 'dot'
    Assert-Equal 'Dot' $dest.name
}

Test-Case 'destination: an unlisted name is refused and the configured ones are named' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $message = Assert-Fails { Resolve-RelayTarget -Config $cfg -Destination 'Hark2' } 'RLY110'
    foreach ($name in 'Dot', 'gpt', 'Muse网页', 'Hark') { Assert-True ($message.Contains($name)) ("{0} is listed" -f $name) }
}

Test-Case 'destination: a prefix or a longer guess is refused' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    foreach ($guess in 'Mu', 'Muse', 'Muse网页 chat', 'gpt2', 'Dot ') {
        [void](Assert-Fails { Resolve-RelayTarget -Config $cfg -Destination $guess } 'RLY110')
    }
}

Test-Case 'destination: several destinations and no name is refused' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    [void](Assert-Fails { Resolve-RelayTarget -Config $cfg } 'RLY112')
}

Test-Case 'destination: a single destination may be left unnamed' {
    $cfg = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-test.json')
    $dest = Resolve-RelayTarget -Config $cfg
    Assert-Equal 'dot' $dest.name
}

Test-Case 'destination: two names differing only by case are ambiguous, never picked' {
    $a = New-RelayTargetDefinition -Name 'Dot' -Where 'targets.Dot' `
        -Node ([pscustomobject]@{ urlPrefix = 'https://web-dot.example/chat'; reply = [pscustomobject]@{ expression = '1' } })
    $b = New-RelayTargetDefinition -Name 'dot' -Where 'targets.dot' `
        -Node ([pscustomobject]@{ urlPrefix = 'https://web-dot.example/chat2'; reply = [pscustomobject]@{ expression = '1' } })
    $cfg = [pscustomobject]@{ worktree = 'all'; targets = @($a, $b); targetNames = @('Dot', 'dot') }
    [void](Assert-Fails { Resolve-RelayTarget -Config $cfg -Destination 'DOT' } 'RLY111')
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

Test-Case 'plan mode: the named destination decides tab, composer and answer' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $fake = New-MultiFakeOrca
    $result = Invoke-DotRelay -Config $config -Body 'synthetic body' -Destination 'gpt' -Source 'stdout' -Orca $fake.Invoker -NoSend

    Assert-Equal 'planned' $result.status
    Assert-Equal 'gpt' $result.resolution.destination
    Assert-Equal '44444444-4444-4444-8444-444444444444' $result.resolution.pageId
    Assert-Equal '@e1' $result.resolution.composerRef
    Assert-Equal 'Message gpt' $result.resolution.composerName
    $fill = $result.planned.fill -join ' '
    Assert-True ($fill.Contains('--page 44444444-4444-4444-8444-444444444444')) 'fills the gpt page'
    Assert-False ($fill.Contains('22222222')) 'never touches the Dot page'
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'fill').Count
}

Test-Case 'plan mode: a non-ASCII destination name resolves to its own page' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $fake = New-MultiFakeOrca
    $result = Invoke-DotRelay -Config $config -Body 'synthetic body' -Destination 'Muse网页' -Source 'stdout' -Orca $fake.Invoker -NoSend
    Assert-Equal 'Muse网页' $result.resolution.destination
    Assert-Equal '99999999-9999-4999-8999-999999999998' $result.resolution.pageId
    Assert-Equal '发消息' $result.resolution.composerName
}

Test-Case 'plan mode: a destination whose tab is closed refuses instead of using another' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $fake = New-MultiFakeOrca
    $message = Assert-Fails {
        Invoke-DotRelay -Config $config -Body 'synthetic body' -Destination 'Hark' -Source 'stdout' -Orca $fake.Invoker -NoSend
    } 'RLY012'
    Assert-True ($message.Contains('web-hark.example')) 'names the missing destination prefix'
    Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'tab list').Count 'looked once'
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'snapshot').Count 'never read another page'
    Assert-Equal 0 (Get-CallsWithPrefix $fake.State.calls 'fill').Count 'typed nothing'
}

Test-Case 'destinations: adding one to the config makes it usable with no code change' {
    $doc = Get-Fixture 'config-targets.json'
    $targets = [ordered]@{}
    $targets['Dot'] = Get-RelayField $doc.targets 'Dot'
    $path = New-TempConfig ([pscustomobject]@{ worktree = 'all'; targets = [pscustomobject]$targets } | ConvertTo-Json -Depth 32)
    try {
        $before = Get-RelayConfig -Path $path
        Assert-Equal 'Dot' ($before.targetNames -join ',')
        $fake = New-MultiFakeOrca
        [void](Assert-Fails {
                Invoke-DotRelay -Config $before -Body 'synthetic body' -Destination 'gpt' -Source 'stdout' -Orca $fake.Invoker -NoSend
            } 'RLY110')
        Assert-Equal 0 $fake.State.calls.Count 'an unconfigured destination touches nothing'

        # the only change: the operator adds one destination to the file
        $targets['gpt'] = Get-RelayField $doc.targets 'gpt'
        [System.IO.File]::WriteAllText($path,
            ([pscustomobject]@{ worktree = 'all'; targets = [pscustomobject]$targets } | ConvertTo-Json -Depth 32),
            [System.Text.UTF8Encoding]::new($false))

        $after = Get-RelayConfig -Path $path
        Assert-Equal 'Dot,gpt' ($after.targetNames -join ',')
        $fake2 = New-MultiFakeOrca
        $result = Invoke-DotRelay -Config $after -Body 'synthetic body' -Destination 'gpt' -Source 'stdout' -Orca $fake2.Invoker -NoSend
        Assert-Equal '44444444-4444-4444-8444-444444444444' $result.resolution.pageId
    }
    finally { Remove-TempFile $path }
}

Test-Case 'destinations: removing one fails closed instead of falling back' {
    $doc = Get-Fixture 'config-targets.json'
    $targets = [ordered]@{}
    $targets['Dot'] = Get-RelayField $doc.targets 'Dot'
    $targets['gpt'] = Get-RelayField $doc.targets 'gpt'
    $path = New-TempConfig ([pscustomobject]@{ worktree = 'all'; targets = [pscustomobject]$targets } | ConvertTo-Json -Depth 32)
    try {
        $both = Get-RelayConfig -Path $path
        $fake = New-MultiFakeOrca
        $used = Invoke-DotRelay -Config $both -Body 'synthetic body' -Destination 'gpt' -Source 'stdout' -Orca $fake.Invoker -NoSend
        Assert-Equal 'gpt' $used.resolution.destination

        # the only change: the operator removes that destination from the file
        $targets.Remove('gpt')
        [System.IO.File]::WriteAllText($path,
            ([pscustomobject]@{ worktree = 'all'; targets = [pscustomobject]$targets } | ConvertTo-Json -Depth 32),
            [System.Text.UTF8Encoding]::new($false))

        $after = Get-RelayConfig -Path $path
        $fake2 = New-MultiFakeOrca
        $message = Assert-Fails {
            Invoke-DotRelay -Config $after -Body 'synthetic body' -Destination 'gpt' -Source 'stdout' -Orca $fake2.Invoker -NoSend
        } 'RLY110'
        Assert-Equal 0 $fake2.State.calls.Count 'no fallback run at all'
        Assert-True ($message.Contains('Dot')) 'the surviving destination is reported, not used'
    }
    finally { Remove-TempFile $path }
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

Test-Case 'send: the body reaches only the named destination' {
    $config = Get-RelayConfig -Path (Join-Path $fixtureDir 'config-targets.json')
    $fake = New-MultiFakeOrca
    $request = Get-Fixture 'orchestration-message.json'
    $replyPath = Join-Path ([System.IO.Path]::GetTempPath()) ("relay-out-{0}.txt" -f ([guid]::NewGuid().ToString('n')))
    try {
        $result = Invoke-DotRelay -Config $config -Body $request.body -Destination 'Muse网页' `
            -Source 'orchestration' -MessageId $request.id -ReplyPath $replyPath -Orca $fake.Invoker

        Assert-Equal 'replied' $result.status
        Assert-Equal 'Muse网页' $result.resolution.destination

        $fills = Get-CallsWithPrefix $fake.State.calls 'fill'
        Assert-Equal 1 $fills.Count 'exactly one fill'
        Assert-Equal $request.body $fills[0].stdin 'body handed over verbatim on stdin'
        Assert-True (($fills[0].argv -join ' ').Contains('--page 99999999-9999-4999-8999-999999999998')) 'fills the Muse page'
        Assert-True (($fills[0].argv -join ' ').Contains('--element @e1')) 'fills that page composer'

        Assert-Equal 1 (Get-CallsWithPrefix $fake.State.calls 'keypress').Count
        $replies = Get-CallsWithPrefix $fake.State.calls 'orchestration reply'
        Assert-Equal 1 $replies.Count 'one reply, to the requester'
        Assert-True (($replies[0].argv -join ' ').Contains('--id msg_synthetic_0001')) 'answers the original message'

        $joined = ($fake.State.calls | ForEach-Object { $_.argv -join ' ' }) -join ' || '
        Assert-False ($joined.Contains('22222222')) 'the Dot page is never touched'
        Assert-False ($joined.Contains('44444444')) 'the gpt page is never touched'
    }
    finally { Remove-TempFile $replyPath }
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

Test-Case 'cli: -ListDestinations lists the configured names and exits 0' {
    $entry = Join-Path $repoRoot 'scripts/Relay-OneShot.ps1'
    $output = & pwsh -NoProfile -File $entry -ConfigPath (Join-Path $fixtureDir 'config-targets.json') -ListDestinations 2>&1
    $code = $LASTEXITCODE
    $text = ($output | ForEach-Object { [string]$_ }) -join "`n"
    Assert-Equal 0 $code $text
    foreach ($name in 'Dot', 'gpt', 'Muse网页', 'Hark') { Assert-True ($text.Contains($name)) ("{0} listed" -f $name) }
    Assert-True ($text.Contains('nothing was typed')) 'the listing touches no page'
}

Test-Case 'cli: an unlisted destination exits 2 without browser work' {
    $entry = Join-Path $repoRoot 'scripts/Relay-OneShot.ps1'
    $output = & pwsh -NoProfile -File $entry -ConfigPath (Join-Path $fixtureDir 'config-targets.json') -Body 'synthetic' -Destination 'Hark2' 2>&1
    $code = $LASTEXITCODE
    Assert-Equal 2 $code ('unexpected output: ' + ($output -join ' '))
}

Test-Case 'cli: several destinations and no -Destination exits 2' {
    $entry = Join-Path $repoRoot 'scripts/Relay-OneShot.ps1'
    $output = & pwsh -NoProfile -File $entry -ConfigPath (Join-Path $fixtureDir 'config-targets.json') -Body 'synthetic' 2>&1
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
