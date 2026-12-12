#requires -Version 7.0
<#
GroupBridge - the 群聊中控台 plugin's narrow bridge to Orca's embedded browser.

Why this file exists: an Orca plugin gets no browser, tab or eval method and no
generic exec. The one narrow channel it does get is a terminal it opened itself.
So the plugin runs THIS file in that terminal and talks to it in JSON lines:

    out: @@GCS <id> {json}

and the verb set is closed:

    {"op":"probe",  "worktree":"...","members":[{member,label,urlPrefix}]}
    {"op":"read",   "worktree":"...","member":"hark","urlPrefix":"...","pageId":"..."}
    {"op":"submit", "worktree":"...","member":"hark","urlPrefix":"...","pageId":"...","text":"...","allowWrite":true}
    {"op":"stop"}

Nothing else is accepted: there is no "run", no shell, no free-form command. The
operator's message travels inside the JSON object as DATA and reaches the page
over stdin, never as part of a command line.

Every browser call goes through the binding this repository already validated in
scripts/DotRelay.psm1 (`orca tab list` / `tab show` / `fill` / `keypress` /
`eval --page`), so the bridge adds no second way to touch a page.

Two switches guard every write:
  * the plugin refuses to send `allowWrite` unless its own live-write setting is on;
  * this script refuses to `fill`/`keypress` unless `-AllowWrite`/`allowWrite` is given.
A read-only `probe` or `read` never types, never clicks, never presses a key.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('serve', 'probe', 'read', 'submit')]
    [string]$Verb = 'serve',
    [string]$Config,
    [string]$OrcaCli,
    # The one workspace the members' tabs live in. There is no "all": an unset
    # workspace is refused rather than widened, because `tab current`/`tab switch`
    # refuse a broad scope too and a binding that names no workspace is not a binding.
    [string]$Worktree = '',
    [string]$Member,
    [string]$UrlPrefix,
    [string]$PageId,
    [switch]$AllowWrite,
    [switch]$Json
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

# The plugin types Chinese text into this process over a terminal. Read and write
# UTF-8 explicitly so an operator message survives byte-for-byte and the JSON
# reply stays parseable.
$utf8 = [System.Text.UTF8Encoding]::new($false)
try { [Console]::InputEncoding = $utf8 } catch { }
try { [Console]::OutputEncoding = $utf8 } catch { }
$OutputEncoding = $utf8
$script:Utf8 = $utf8

$script:ReasonCodes = @{
    'RLY010' = 'tab_moved'
    'RLY012' = 'tab_not_bound'
    'RLY013' = 'tab_ambiguous'
    'RLY014' = 'tab_moved'
    'GCS001' = 'binding_missing'
    'GCS002' = 'binding_not_pinned'
    'GCS003' = 'workspace_inconsistent'
    'GCS004' = 'workspace_mismatch'
    'GCS005' = 'binding_page_missing'
    'GCS006' = 'binding_prefix_mismatch'
    'GCS007' = 'conversation_changed'
    'GCS008' = 'workspace_not_configured'
    'GCS009' = 'binding_unreadable'
    'GCS010' = 'pin_inconsistent'
}

function New-GcsFailure {
    <#
      One refusal with its own code. The message is what a person reads; the code is
      what the plugin classifies on. Nothing here ever falls back to a broader scope.
    #>
    param([Parameter(Mandatory)][string]$Code, [Parameter(Mandatory)][string]$Message)
    $failure = [System.InvalidOperationException]::new($Message)
    $failure.Data['RelayCode'] = $Code
    return $failure
}

function Get-GcsModulePath {
    param([string]$Root)
    if ($Root -and (Test-Path (Join-Path $Root 'scripts/DotRelay.psm1'))) {
        return (Join-Path $Root 'scripts/DotRelay.psm1')
    }
    $here = $PSScriptRoot
    $candidates = @(
        (Join-Path $here '../../../scripts/DotRelay.psm1'),
        (Join-Path $here '../../../../scripts/DotRelay.psm1'),
        (Join-Path $here 'DotRelay.psm1')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { return (Resolve-Path $candidate).Path }
    }
    throw "找不到已校验的浏览器绑定 scripts/DotRelay.psm1（从这个桥脚本向上找了两级仓库根）。"
}

$script:TabCache = $null
# The workspace the cached tab listing belongs to. A listing is only reusable for
# that exact scope, because there is no broader scope any more.
$script:TabCacheWorkspace = ''
# One guarded write segment at a time. The serve loop answers one request per line,
# so this is a cheap re-entry refusal rather than a lock; it exists so two members'
# activate/restore pairs can never interleave even if a future caller changes that.
$script:ActiveGuardBusy = $false
$script:ModulePath = Get-GcsModulePath
Import-Module $script:ModulePath -Force

function Resolve-GcsOrcaPath {
    # A pinned executable wins; otherwise Orca's own exported CLI, then PATH.
    if ($OrcaCli) {
        if (-not (Test-Path $OrcaCli)) {
            throw "指定的 Orca CLI 不存在：$OrcaCli"
        }
        return (Resolve-Path $OrcaCli).Path
    }
    if ($env:ORCA_CLI_COMMAND -and (Test-Path $env:ORCA_CLI_COMMAND)) { return $env:ORCA_CLI_COMMAND }
    return 'orca'
}

$script:OrcaPath = Resolve-GcsOrcaPath

function Get-GcsField {
    param($Object, [string]$Name, $Default = $null)
    if ($null -eq $Object) { return $Default }
    if ($Object -is [System.Collections.IDictionary]) {
        if ($Object.Contains($Name)) { return $Object[$Name] }
        return $Default
    }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $Default }
    if ($null -eq $prop.Value) { return $Default }
    return $prop.Value
}
function Invoke-GcsOrcaRaw {
    param([Parameter(Mandatory)][string[]]$Argv, [string]$Stdin)
    if ($PSBoundParameters.ContainsKey('Stdin') -and -not [string]::IsNullOrEmpty($Stdin)) {
        $output = $Stdin | & $script:OrcaPath @Argv 2>&1
    }
    else {
        $output = & $script:OrcaPath @Argv 2>&1
    }
    return [pscustomobject]@{
        ExitCode = $LASTEXITCODE
        Output   = (($output | ForEach-Object { [string]$_ }) -join "`n")
    }
}

$script:Invoker = ${function:Invoke-GcsOrcaRaw}

function Invoke-GcsCall {
    param([Parameter(Mandatory)][string[]]$Argv, [string]$Stdin, [Parameter(Mandatory)][string]$What)
    $raw = if ($PSBoundParameters.ContainsKey('Stdin')) {
        Invoke-RelayOrca -Orca $script:Invoker -Argv $Argv -Stdin $Stdin
    }
    else {
        Invoke-RelayOrca -Orca $script:Invoker -Argv $Argv
    }
    return (ConvertFrom-RelayEnvelope -Json $raw -What $What)
}

function Get-GcsErrorCode {
    # Relay failures carry their own code in the exception data; anything else is
    # mapped from the message it throws, never guessed.
    param([Parameter(Mandatory)]$ErrorRecord)
    $exception = $ErrorRecord.Exception
    $tag = $null
    if ($exception -and $exception.Data -and $exception.Data.Contains('RelayCode')) {
        $tag = [string]$exception.Data['RelayCode']
    }
    if (-not $tag -and $exception) {
        $number = Get-RelayErrorCode -Message ([string]$exception.Message)
        if ($number -gt 0) { $tag = ('RLY{0:D3}' -f $number) }
    }
    if ($tag -and $script:ReasonCodes.ContainsKey($tag)) { return $script:ReasonCodes[$tag] }
    $text = if ($exception) { [string]$exception.Message } else { '' }
    if ($text -match '读取表达式') { return 'read_expression_not_configured' }
    if ($text -match '输入框选择器') { return 'composer_not_configured' }
    if ($text -match '成员配置|配置文件不存在') { return 'member_config_missing' }
    if ($text -match '找不到已校验的浏览器绑定') { return 'relay_module_missing' }
    return 'bridge_failed'
}

function Get-GcsErrorText {
    param([Parameter(Mandatory)]$ErrorRecord)
    return [string]$ErrorRecord.Exception.Message
}

# --- configuration -----------------------------------------------------------

function Resolve-GcsConfigPath {
    if ($Config) {
        if (-not (Test-Path $Config)) { throw "配置文件不存在：$Config" }
        return (Resolve-Path $Config).Path
    }
    $candidates = @(
        (Join-Path $PSScriptRoot 'members.local.json'),
        (Join-Path $PSScriptRoot 'members.json')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { return (Resolve-Path $candidate).Path }
    }
    return $null
}

function Get-GcsMemberConfig {
    param([Parameter(Mandatory)][string]$Name)
    $path = Resolve-GcsConfigPath
    if (-not $path) {
        throw '没有成员配置：把 bridge/members.example.json 复制成 members.local.json 并填好两个成员的读取表达式。'
    }
    $config = Get-Content -Path $path -Raw -Encoding utf8 | ConvertFrom-Json -Depth 20
    $members = Get-GcsField $config 'members'
    $node = Get-GcsField $members $Name
    if ($null -eq $node) { throw (New-GcsFailure 'GCS001' "成员配置里没有 $Name 的本地绑定，拒绝按前缀猜一个标签页。") }
    $expression = [string](Get-GcsField $node 'readExpression')
    $expressionFile = [string](Get-GcsField $node 'readExpressionFile')
    if ([string]::IsNullOrWhiteSpace($expression) -and -not [string]::IsNullOrWhiteSpace($expressionFile)) {
        # Reuse this repository's already-tested adapter verbatim instead of
        # re-deriving site selectors: the file is a JavaScript expression.
        $candidate = if ([System.IO.Path]::IsPathRooted($expressionFile)) {
            $expressionFile
        }
        else {
            Join-Path $PSScriptRoot $expressionFile
        }
        if (-not (Test-Path $candidate)) {
            throw "读取适配器文件不存在：$candidate"
        }
        $expression = Get-Content -Path $candidate -Raw -Encoding utf8
    }
    return [pscustomobject]@{
        label            = [string](Get-GcsField $node 'label')
        composerSelector = [string](Get-GcsField $node 'composerSelector')
        readExpression   = $expression
        sendControlSelector = [string](Get-GcsField $node 'sendControlSelector')
        readExpressionFile = $expressionFile
        conversationRegex = [string](Get-GcsField $node 'conversationRegex')
        # The exact local binding: which tab, in which workspace, in which
        # conversation. All three live only in the operator's own local config
        # (members.local.json, which the repository ignores), never in public source.
        pageId            = [string](Get-GcsField $node 'pageId')
        conversationKey   = [string](Get-GcsField $node 'conversationKey')
        conversationAnchor = [string](Get-GcsField $node 'conversationAnchor')
        # An exact in-page row identity for sites whose URL carries no conversation
        # id: one CSS selector that must still match a node the known conversation
        # renders. A selector is authoritative when configured; the text anchor below
        # is only used when none is.
        conversationAnchorSelector = [string](Get-GcsField $node 'conversationAnchorSelector')
        workspaceBinding  = [string](Get-GcsField $config 'workspaceId')
    }
}

function Get-GcsSendControlState {
    <#
      Read-only check of the exact send control before it is used. A background tab,
      a hidden or covered control, or a control the page has disabled is reported
      as such instead of being clicked blindly: a click that lands nowhere must
      never be reported as a successful send.
    #>
    param([Parameter(Mandatory)][string]$Page, [Parameter(Mandatory)][string]$Selector)
    $literal = ($Selector -replace '\\', '\\\\') -replace '"', '\"'
    $expression = '(() => { const sel = "' + $literal + '"; const el = document.querySelector(sel); if (!el) { return JSON.stringify({ present: false, actionable: false, why: "not-found" }); } const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const mid = (r.width > 0 && r.height > 0) ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null; const disabled = el.disabled === true || el.getAttribute("aria-disabled") === "true"; const visible = r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.opacity !== "0" && cs.display !== "none"; const covered = mid ? !(mid === el || el.contains(mid)) : true; const pointerEvents = String(cs.pointerEvents || ""); const reasons = []; if (disabled) reasons.push("disabled"); if (!visible) reasons.push("not-visible"); if (covered) reasons.push("covered"); if (pointerEvents === "none") reasons.push("pointer-events-none"); return JSON.stringify({ present: true, actionable: reasons.length === 0, why: reasons.join(","), disabled: disabled, visible: visible, covered: covered, pointerEvents: pointerEvents, hasFocus: document.hasFocus(), docVisibility: document.visibilityState }); })()'
    $result = Invoke-GcsCall -Argv @('eval', '--page', $Page, '--expression', $expression, '--json') -What 'orca eval (send control)'
    $value = Get-GcsField $result 'result'
    if ($value -is [string]) { return ($value.Trim() | ConvertFrom-Json -Depth 10) }
    return $value
}

function Get-GcsAnswerIdentity {
    <#
      A stable short identity for one answer's text, so the plugin can tell an
      answer that already existed at submit time from the one that appeared after.
      Identity survives a page that virtualises its list; a count does not.
    #>
    param([string]$Text)
    return (Get-GcsTextFingerprint -Text $Text)
}

function Get-GcsTextFingerprint {
    <#
      One short, folded fingerprint of a piece of page text. Used both for answer
      identity and for the conversation anchor, so a tab that was moved to another
      conversation is caught by content when its URL carries no conversation id.
    #>
    param([string]$Text)
    $normalised = ([string]$Text) -replace '\s+', ' '
    $normalised = $normalised.Trim()
    if ($normalised -eq '') { return '' }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($normalised)
    $hash = [System.Security.Cryptography.SHA256]::HashData($bytes)
    return ([System.Convert]::ToHexString($hash)).Substring(0, 16).ToLowerInvariant()
}

function Get-GcsConversationKey {
    param([string]$Url, [string]$Regex)
    if ([string]::IsNullOrWhiteSpace($Url) -or [string]::IsNullOrWhiteSpace($Regex)) { return $null }
    $match = [regex]::Match($Url, $Regex)
    if (-not $match.Success) { return $null }
    if ($match.Groups.Count -gt 1) { return [string]$match.Groups[1].Value }
    return [string]$match.Value
}

# --- tabs and page reads -----------------------------------------------------

function Test-GcsHostAllowed {
    <#
      The second, exact guard on top of the URL prefix: the tab's host must be one
      the operator's own binding named. Anything else is refused before a read.
    #>
    param([string]$Url, [object[]]$Hosts)
    if (-not $Hosts -or @($Hosts).Count -eq 0) { return $true }
    try {
        $hostName = ([uri]$Url).Host
    }
    catch {
        return $false
    }
    foreach ($allowed in @($Hosts)) {
        if ([string]::Equals($hostName, [string]$allowed, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Get-GcsTabList {
    <#
      One listing, always for the one workspace this request names. The cache is
      keyed by that workspace so a listing can never be reused across scopes.
    #>
    param([string]$Workspace)
    if ($null -eq $script:TabCache -or $script:TabCacheWorkspace -ne $Workspace) {
        $listed = Invoke-GcsCall -Argv @('tab', 'list', '--worktree', $Workspace, '--json') -What 'orca tab list'
        $script:TabCache = @(Get-GcsField $listed 'tabs')
        $script:TabCacheWorkspace = $Workspace
    }
    return $script:TabCache
}

function Resolve-GcsTab {
    <#
      The only place a member's tab is decided, and it never guesses.

      A member is bound to ONE exact browserPageId inside ONE exact workspace, both
      taken from the operator's own local config (members.local.json - ignored by
      git) or from an explicit pin that agrees with it. A tab that merely matches the
      URL prefix is NOT used as a replacement: a broken binding has to be visible,
      because silently reading or typing into a look-alike tab is the failure this
      guard exists to prevent.
    #>
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Prefix,
        [string]$Pin,
        [object[]]$Hosts,
        # Not Mandatory: an empty workspace has to reach the explicit refusal below so
        # it is reported as workspace_not_configured, not as a generic bind error.
        [string]$Workspace,
        [Parameter(Mandatory)]$Config
    )
    if ([string]::IsNullOrWhiteSpace($Workspace)) {
        throw (New-GcsFailure 'GCS008' '这次请求没有带工作区：桥只按明确的工作区绑定标签页，未做任何读写。')
    }
    if (-not [string]::IsNullOrWhiteSpace($Config.workspaceBinding) -and $Config.workspaceBinding -ne $Workspace) {
        throw (New-GcsFailure 'GCS003' "请求的工作区（$Workspace）与本地绑定（$($Config.workspaceBinding)）不一致，未做任何读写。")
    }
    $effectivePin = [string]$Pin
    if ([string]::IsNullOrWhiteSpace($effectivePin)) { $effectivePin = [string]$Config.pageId }
    if ([string]::IsNullOrWhiteSpace($effectivePin)) {
        throw (New-GcsFailure 'GCS002' "成员 $Name 没有本地绑定的 pageId（bridge/members.local.json），拒绝按前缀猜一个标签页。")
    }
    if (-not [string]::IsNullOrWhiteSpace($Pin) -and
        -not [string]::IsNullOrWhiteSpace($Config.pageId) -and
        $Pin -ne $Config.pageId) {
        throw (New-GcsFailure 'GCS010' '调用方给的 pageId 与本地绑定不一致，未做任何读写。')
    }
    $tabs = Get-GcsTabList -Workspace $Workspace
    $match = @($tabs | Where-Object { [string](Get-GcsField $_ 'browserPageId') -eq $effectivePin })
    if ($match.Count -ne 1) {
        throw (New-GcsFailure 'GCS005' "绑定的 pageId 在这个工作区里找不到（可能已关闭或搬到了别的工作区），拒绝改用前缀选别的标签页。")
    }
    $shown = Invoke-GcsCall -Argv @('tab', 'show', '--page', $effectivePin, '--json') -What 'orca tab show'
    $verified = Get-GcsField $shown 'tab'
    $url = [string](Get-GcsField $verified 'url')
    if (-not $url.StartsWith($Prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw (New-GcsFailure 'GCS006' "绑定的标签页当前 URL 不在 $Prefix 之下，未做任何读写。")
    }
    if (-not (Test-GcsHostAllowed -Url $url -Hosts $Hosts)) {
        throw (New-GcsFailure 'GCS006' '绑定的标签页主机不在该成员允许的名单里，未做任何读写。')
    }
    $worktreeId = [string](Get-GcsField $verified 'worktreeId')
    if ([string]::IsNullOrWhiteSpace($worktreeId)) { $worktreeId = [string](Get-GcsField $match[0] 'worktreeId') }
    if ($worktreeId -ne $Workspace) {
        throw (New-GcsFailure 'GCS004' "绑定的标签页不在请求的工作区里（实际 $worktreeId），未做任何读写。")
    }
    $conversationKey = Get-GcsConversationKey -Url $url -Regex $Config.conversationRegex
    if (-not [string]::IsNullOrWhiteSpace($Config.conversationKey)) {
        if ($conversationKey -ne $Config.conversationKey) {
            throw (New-GcsFailure 'GCS007' '绑定的标签页已经切到别的会话（URL 里的会话标识与本地绑定不一致），未做任何读写。')
        }
    }
    # Sites whose URL carries no conversation id (Hark: a bare /chat) are checked in
    # the page instead. Two forms, never a URL prefix:
    #   * conversationAnchorSelector - one exact selector that must still match a row
    #     of the known conversation (Hark's stable [data-message-id="<id>"]). Exact,
    #     cheap, and unaffected by our own appends;
    #   * conversationAnchor - the folded fingerprint of the FIRST rendered user turn,
    #     used only when no selector is configured.
    $anchor = $null
    $anchorKind = $null
    if (-not [string]::IsNullOrWhiteSpace($Config.conversationAnchorSelector)) {
        $anchor = $Config.conversationAnchorSelector
        $anchorKind = 'selector'
        $literal = ($Config.conversationAnchorSelector -replace '\\', '\\\\') -replace '"', '\"'
        $expression = '(() => { try { const sel = "' + $literal + '"; return JSON.stringify({ present: document.querySelector(sel) !== null }); } catch (e) { return JSON.stringify({ present: false, invalid: true }); } })()'
        $check = Invoke-GcsCall -Argv @('eval', '--page', $effectivePin, '--expression', $expression, '--json') -What 'orca eval (conversation anchor)'
        $value = Get-GcsField $check 'result'
        if ($value -is [string]) { $value = ($value.Trim() | ConvertFrom-Json -Depth 5) }
        if ($null -eq $value -or $value.present -ne $true) {
            throw (New-GcsFailure 'GCS007' '绑定的标签页里已经找不到该会话的行标识（本地锚点全部不匹配，或会话被切换过），未做任何读写。')
        }
    }
    elseif (-not [string]::IsNullOrWhiteSpace($Config.conversationAnchor)) {
        $anchorKind = 'text'
        $model = Read-GcsPageModel -Page $effectivePin -Expression $Config.readExpression
        $turns = @($model.turns)
        $first = if ($turns.Count -gt 0) { Get-GcsTextFingerprint -Text ([string]$turns[0]) } else { '' }
        $anchor = $first
        if ($first -eq '' -or $first -ne $Config.conversationAnchor) {
            throw (New-GcsFailure 'GCS007' '绑定的标签页里的会话内容与本地锚点不一致（会话被切换过），未做任何读写。')
        }
    }
    return [pscustomobject]@{
        pageId             = $effectivePin
        url                = $url
        title              = [string](Get-GcsField $verified 'title')
        worktreeId         = $worktreeId
        conversationKey    = $conversationKey
        conversationAnchor = $anchor
        conversationAnchorKind = $anchorKind
    }
}

# --- active-page guard (write segment only) ----------------------------------
#
# gt-34: the send control was present, enabled, visible and unoccluded, the click
# returned success - and nothing happened, because the tab was in the background.
# A synthetic click in an inactive tab can be dropped, so the fill/click/acceptance
# segment is only ever run while this exact page is provably the active tab of its
# exact workspace, and the tab that was active before is put back afterwards.
#
# Everything here is read-only except the one switch of our own tab (and the restore
# of the operator's tab), it never adds --focus, and it never retries a click.

function Get-GcsActivePage {
    param([Parameter(Mandatory)][string]$Scope)
    $reply = Invoke-GcsCall -Argv @('tab', 'current', '--worktree', $Scope, '--json') -What 'orca tab current'
    $tab = Get-GcsField $reply 'tab'
    return [pscustomobject]@{
        pageId = [string](Get-GcsField $tab 'browserPageId')
        url    = [string](Get-GcsField $tab 'url')
    }
}

function Select-GcsPage {
    # No --focus: making our tab active inside its workspace must not raise Orca's
    # window over whatever the operator is doing.
    param([Parameter(Mandatory)][string]$Page, [Parameter(Mandatory)][string]$Scope)
    [void](Invoke-GcsCall -Argv @('tab', 'switch', '--page', $Page, '--worktree', $Scope, '--json') -What 'orca tab switch')
}

function Enter-GcsActiveGuard {
    param(
        [Parameter(Mandatory)][string]$Page,
        [Parameter(Mandatory)][string]$Scope,
        [Parameter(Mandatory)][string]$Prefix,
        [object[]]$Hosts
    )
    $guard = [pscustomobject]@{
        ok       = $false
        code     = $null
        message  = ''
        page     = $Page
        scope    = $Scope
        prior    = $null
        switched = $false
    }
    if ($script:ActiveGuardBusy) {
        $guard.code = 'active_guard_busy'
        $guard.message = '另一个写操作还在进行，未输入任何内容。'
        return $guard
    }
    $script:ActiveGuardBusy = $true
    # From here the caller must call Exit-GcsActiveGuard whatever happens.
    $prior = Get-GcsActivePage -Scope $Scope
    $guard.prior = $prior.pageId
    if ($prior.pageId -ne $Page) {
        Select-GcsPage -Page $Page -Scope $Scope
        $guard.switched = $true
    }
    # Recheck, never assume: the switch has to land, and the page behind that id has
    # to still be the same conversation on the same allowed host.
    $now = Get-GcsActivePage -Scope $Scope
    if ($now.pageId -ne $Page) {
        $guard.code = 'active_page_unverified'
        $guard.message = '无法确认目标标签页已成为该工作区的当前标签页，未输入任何内容。'
        return $guard
    }
    $shown = Invoke-GcsCall -Argv @('tab', 'show', '--page', $Page, '--json') -What 'orca tab show'
    $url = [string](Get-GcsField (Get-GcsField $shown 'tab') 'url')
    if (-not $url.StartsWith($Prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        $guard.code = 'active_page_moved'
        $guard.message = "当前标签页的 URL 已离开 $Prefix，未输入任何内容。"
        return $guard
    }
    if (-not (Test-GcsHostAllowed -Url $url -Hosts $Hosts)) {
        $guard.code = 'active_page_moved'
        $guard.message = '当前标签页的主机不在该成员允许的名单里，未输入任何内容。'
        return $guard
    }
    $guard.ok = $true
    return $guard
}

function Exit-GcsActiveGuard {
    <#
      Put the operator's tab back, but only while ours is still the one that is
      active: if the operator moved somewhere else meanwhile, their choice wins and
      nothing is switched. Returns whether a restore actually happened.
    #>
    param($Guard)
    $restored = $false
    try {
        if ($null -ne $Guard -and $Guard.switched -and -not [string]::IsNullOrWhiteSpace([string]$Guard.prior)) {
            $now = Get-GcsActivePage -Scope $Guard.scope
            if ($now.pageId -eq $Guard.page) {
                Select-GcsPage -Page $Guard.prior -Scope $Guard.scope
                $restored = $true
            }
        }
    }
    catch {
        # An unrestorable tab is reported as not restored; it never fails the send.
        $restored = $false
    }
    finally {
        $script:ActiveGuardBusy = $false
    }
    return $restored
}

function Read-GcsPageModel {
    param([Parameter(Mandatory)][string]$Page, [string]$Expression)
    if ([string]::IsNullOrWhiteSpace($Expression)) {
        throw '该成员还没有读取表达式（members.local.json 的 readExpression）。'
    }
    $result = Invoke-GcsCall -Argv @('eval', '--page', $Page, '--expression', $Expression, '--json') -What 'orca eval'
    $value = Get-GcsField $result 'result'
    if ($value -is [string]) {
        $trimmed = $value.Trim()
        if ($trimmed -eq '') { throw '读取表达式返回了空字符串。' }
        $value = $trimmed | ConvertFrom-Json -Depth 20
    }
    if ($null -eq $value) { throw '读取表达式没有返回对象。' }
    $answerTurns = @(Get-GcsField $value 'answerTurns')
    $answers = @()
    $index = 0
    foreach ($row in @(Get-GcsField $value 'answers')) {
        if ($null -eq $row) { continue }
        # Two shapes are accepted: this plugin's own {turn,text} objects, and the
        # repository's tested adapters (a plain string per answer plus a parallel
        # answerTurns array). Nothing is invented when neither carries a turn.
        if ($row -is [string]) {
            $turn = $null
            if ($answerTurns.Count -gt $index -and $null -ne $answerTurns[$index]) {
                $turn = [int]$answerTurns[$index]
            }
            $answers += [pscustomobject]@{ index = $index; turn = $turn; text = [string]$row }
            $index += 1
            continue
        }
        if ($null -ne (Get-GcsField $row 'blocks') -and [string]::IsNullOrWhiteSpace([string](Get-GcsField $row 'text'))) {
            $blockText = ((@(Get-GcsField $row 'blocks') | ForEach-Object { [string]$_ }) -join "`n")
            $turnForBlock = $null
            if ($answerTurns.Count -gt $index -and $null -ne $answerTurns[$index]) {
                $turnForBlock = [int]$answerTurns[$index]
            }
            $answers += [pscustomobject]@{ index = $index; turn = $turnForBlock; text = $blockText }
            $index += 1
            continue
        }
        # An object may carry its own `turn`, or rely on the parallel answerTurns
        # array like the string shape does. Either way the pairing the page gave is
        # preserved; when it gives neither, the answer has no turn and is not used.
        $rowTurn = $null
        if ($null -ne (Get-GcsField $row 'turn')) {
            $rowTurn = [int](Get-GcsField $row 'turn')
        }
        elseif ($answerTurns.Count -gt $index -and $null -ne $answerTurns[$index]) {
            $rowTurn = [int]$answerTurns[$index]
        }
        $answers += [pscustomobject]@{
            index = $index
            turn  = $rowTurn
            text  = [string](Get-GcsField $row 'text')
        }
        $index += 1
    }
    $bool = {
        param($node, [string]$name)
        $raw = Get-GcsField $node $name
        if ($null -eq $raw) { return $null }
        return [bool]$raw
    }
    # A reader may report a turn as plain text, or as {text}, or as {blocks} when
    # the page cannot render it. All three become one string here, so the plugin
    # compares text with text and never a PowerShell object rendering.
    $turns = @()
    foreach ($turnNode in @(Get-GcsField $value 'turns')) {
        if ($null -eq $turnNode) { continue }
        if ($turnNode -is [string]) { $turns += [string]$turnNode; continue }
        $asText = [string](Get-GcsField $turnNode 'text')
        if (-not [string]::IsNullOrWhiteSpace($asText)) { $turns += $asText; continue }
        $blocks = @(Get-GcsField $turnNode 'blocks')
        if ($blocks.Count -gt 0) {
            $turns += ((@($blocks) | ForEach-Object { [string]$_ }) -join "`n")
            continue
        }
        $turns += ''
    }
    return [pscustomobject]@{
        turns       = $turns
        answers     = $answers
        streaming   = & $bool $value 'streaming'
        complete    = & $bool $value 'complete'
        pendingTurn = & $bool $value 'pendingTurn'
        nextTurn    = $null -ne (Get-GcsField $value 'nextTurn') ? [int](Get-GcsField $value 'nextTurn') : $null
        composerText = [string](Get-GcsField $value 'composerText')
        deliveryError = [string](Get-GcsField $value 'deliveryError')
    }
}

function Get-GcsDraftState {
    <#
      A page that reports its composer text tells us whether an unsent draft is
      sitting in it. Without that signal we do not guess: `null` means unknown and
      the caller refuses to type over it only when it is known to be non-empty.
    #>
    param([Parameter(Mandatory)]$Model)
    $text = [string]$Model.composerText
    return (-not [string]::IsNullOrWhiteSpace($text))
}

# --- verbs -------------------------------------------------------------------

function Invoke-GcsProbe {
    param([object[]]$Members)
    $workspace = [string]$script:Worktree
    if ([string]::IsNullOrWhiteSpace($workspace)) {
        # A probe with no workspace would have to widen the scope, which this bridge
        # no longer does: it must be told the one workspace the members live in.
        return [ordered]@{
            ok = $false; op = 'probe'; code = 'workspace_not_configured'
            message = '没有带工作区：桥只按明确的工作区绑定成员标签页。'
            members = @(); notes = ''
        }
    }
    $rows = @()
    foreach ($entry in $Members) {
        $name = [string](Get-GcsField $entry 'member')
        $label = [string](Get-GcsField $entry 'label')
        $prefix = [string](Get-GcsField $entry 'urlPrefix')
        $hosts = @(Get-GcsField $entry 'hosts')
        $row = [ordered]@{
            member          = $name
            label           = $label
            urlPrefix       = $prefix
            workspaceId     = $workspace
            bound           = $false
            pageId          = $null
            url             = $null
            conversationKey = $null
            conversationAnchor = $null
            conversationAnchorKind = $null
            draft           = $false
            detail          = ''
            code            = $null
        }
        if ([string]::IsNullOrWhiteSpace($prefix)) {
            $row.detail = '该成员没有配置 urlPrefix'
            $rows += [pscustomobject]$row
            continue
        }
        try {
            $memberConfig = $null
            try { $memberConfig = Get-GcsMemberConfig -Name $name } catch { $memberConfig = $null }
            if (-not $memberConfig) {
                $row.code = 'binding_missing'
                $row.detail = '该成员没有本地绑定（bridge/members.local.json）'
                $rows += [pscustomobject]$row
                continue
            }
            $tab = Resolve-GcsTab -Name $name -Prefix $prefix -Hosts $hosts -Workspace $workspace -Config $memberConfig
            $row.pageId = $tab.pageId
            $row.url = $tab.url
            $row.conversationKey = $tab.conversationKey
            $row.conversationAnchor = $tab.conversationAnchor
            $row.conversationAnchorKind = $tab.conversationAnchorKind
            $row.bound = $true
            $row.detail = '标签页已按本地绑定核对'
            if ([string]::IsNullOrWhiteSpace($memberConfig.readExpression)) {
                $row.detail = '已绑定，但还没有读取表达式'
            }
            else {
                $model = Read-GcsPageModel -Page $tab.pageId -Expression $memberConfig.readExpression
                $row.draft = Get-GcsDraftState -Model $model
                $row.detail = if ($row.draft) { '已绑定 · 输入框里有草稿' } else { '已绑定 · 可读取' }
            }
        }
        catch {
            $row.code = Get-GcsErrorCode -ErrorRecord $_
            $row.detail = Get-GcsErrorText -ErrorRecord $_
        }
        $rows += [pscustomobject]$row
    }
    return [ordered]@{ ok = $true; op = 'probe'; members = $rows; notes = "工作区 $workspace" }
}

function Invoke-GcsRead {
    param([string]$Name, [string]$Prefix, [string]$Pin, [object[]]$Hosts)
    if ([string]::IsNullOrWhiteSpace($Name)) { throw '缺少 member。' }
    if ([string]::IsNullOrWhiteSpace($Prefix)) { throw '缺少 urlPrefix。' }
    $config = Get-GcsMemberConfig -Name $Name
    $tab = Resolve-GcsTab -Name $Name -Prefix $Prefix -Pin $Pin -Hosts $Hosts -Workspace ([string]$script:Worktree) -Config $config
    $model = Read-GcsPageModel -Page $tab.pageId -Expression $config.readExpression
    $conversationKey = $tab.conversationKey
    $answers = @($model.answers | ForEach-Object {
            [ordered]@{ index = $_.index; turn = $_.turn; text = $_.text }
        })
    return [ordered]@{
        ok              = $true
        op              = 'read'
        member          = $Name
        bound           = $true
        pageId          = $tab.pageId
        url             = $tab.url
        workspaceId     = $tab.worktreeId
        conversationKey = $conversationKey
        conversationAnchor = $tab.conversationAnchor
        conversationAnchorKind = $tab.conversationAnchorKind
        draft           = (Get-GcsDraftState -Model $model)
        detail          = '读取完成'
        model           = [ordered]@{
            pageId          = $tab.pageId
            url             = $tab.url
            conversationKey = $conversationKey
            turns           = @($model.turns)
            answers         = $answers
            streaming       = $model.streaming
            complete        = $model.complete
            pendingTurn     = $model.pendingTurn
            composerText    = $model.composerText
            deliveryError   = $model.deliveryError
        }
    }
}

function Invoke-GcsWriteSegment {
    <#
      The write segment itself: draft check, fill, prove the box, click once, prove
      acceptance. It is only ever called inside Enter-GcsActiveGuard, so every page
      call here happens while this exact tab is the active one. Nothing here retries
      a click and nothing falls back to Enter when a send control is configured.
    #>
    param([Parameter(Mandatory)]$Tab, [Parameter(Mandatory)]$Config, [Parameter(Mandatory)][string]$Text)

    $before = Read-GcsPageModel -Page $Tab.pageId -Expression $Config.readExpression
    if (Get-GcsDraftState -Model $before) {
        return [ordered]@{
            ok = $false; op = 'submit'; code = 'draft_present'
            message = '该标签页的输入框里已有未发送的草稿，未输入任何内容。'
        }
    }
    [void](Invoke-GcsCall -Argv @('fill', '--page', $Tab.pageId, '--selector', $Config.composerSelector, '--value-stdin', '--json') -Stdin $Text -What 'orca fill')
    # A page may need its own send control rather than Enter. When the member names
    # one exact control: read the box back to prove it holds exactly what we were
    # asked to send, then click that one control once. Never fall back to Enter - an
    # uncertain state is reported, not guessed. The selector comes from the
    # operator's own config, never from the panel.
    $expected = (([string]$Text) -replace '\s+', ' ').Trim()
    # How many rendered user turns already equal our text. The acceptance proof
    # below compares COUNTS OF EXACT MATCHES, not positions: a virtualised page can
    # drop an old turn while ours arrives, so "the list got longer" is not a fact we
    # may rely on (measured: three members kept the same list length and were still
    # delivered exactly once).
    $beforeMatches = 0
    foreach ($rendered in @($before.turns)) {
        if ((([string]$rendered) -replace '\s+', ' ').Trim() -eq $expected) { $beforeMatches += 1 }
    }
    if (-not [string]::IsNullOrWhiteSpace($Config.sendControlSelector)) {
        $afterFill = Read-GcsPageModel -Page $Tab.pageId -Expression $Config.readExpression
        $actual = (([string]$afterFill.composerText) -replace '\s+', ' ').Trim()
        if ($expected -ne $actual) {
            return [ordered]@{
                ok = $false; op = 'submit'; code = 'composer_mismatch'
                message = '填完之后输入框里的内容与要发送的正文不一致，未点击发送；不退回回车，请人工确认。'
            }
        }
        # A control that cannot receive a click right now (hidden, covered, disabled)
        # is reported instead of clicked: a click that lands nowhere would otherwise
        # look like a successful send.
        $control = Get-GcsSendControlState -Page $Tab.pageId -Selector $Config.sendControlSelector
        if ($control -and $control.present -eq $true -and $control.actionable -ne $true) {
            return [ordered]@{
                ok = $false; op = 'submit'; code = 'send_control_not_actionable'
                message = ('发送控件当前不可点击（' + [string]$control.why + '）；未点击、未回车。文档可见性=' + [string]$control.docVisibility + '，页面焦点=' + [string]$control.hasFocus + '。')
            }
        }
        [void](Invoke-GcsCall -Argv @('click', '--page', $Tab.pageId, '--element', $Config.sendControlSelector, '--json') -What 'orca click')
    }
    else {
        [void](Invoke-GcsCall -Argv @('keypress', '--page', $Tab.pageId, '--key', 'Enter', '--json') -What 'orca keypress')
    }
    # Acceptance must be a NEWLY observed user turn carrying exactly our text.
    # A composer that emptied is not proof: gt-34's click did nothing while a lenient
    # check would have called the old state a send. Only reads happen here - the
    # click is never repeated - and the window is bounded but not aggressive, because
    # a slow page renders the turn seconds later (measured: three members needed more
    # than two seconds). Anything short of one more exact turn is classified, never
    # assumed.
    $composerEmptied = $false
    $foundTurn = $false
    foreach ($delay in @(400, 1200, 3000, 6000)) {
        Start-Sleep -Milliseconds $delay
        $proof = Read-GcsPageModel -Page $Tab.pageId -Expression $Config.readExpression
        $composerNow = (([string]$proof.composerText) -replace '\s+', ' ').Trim()
        if ($composerNow -ne $expected) { $composerEmptied = $true }
        $nowMatches = 0
        foreach ($rendered in @($proof.turns)) {
            if ((([string]$rendered) -replace '\s+', ' ').Trim() -eq $expected) { $nowMatches += 1 }
        }
        if ($nowMatches -gt $beforeMatches) { $foundTurn = $true }
        if ($foundTurn) { break }
    }
    if (-not $foundTurn) {
        if ($composerEmptied) {
            return [ordered]@{
                ok = $false; op = 'submit'; code = 'send_unverified_no_turn'
                message = '输入框里的正文已不在，但页面上没有出现对应的用户回合；未重试、未回车，按未证实处理。'
            }
        }
        return [ordered]@{
            ok = $false; op = 'submit'; code = 'send_not_accepted'
            message = '页面没有接受这次发送：输入框内容未变、也没有出现对应的用户回合；未重试、未回车。'
        }
    }
    $conversationKey = Get-GcsConversationKey -Url $Tab.url -Regex $Config.conversationRegex
    $baseline = @()
    foreach ($answer in @($before.answers)) {
        $identity = Get-GcsAnswerIdentity -Text ([string]$answer.text)
        if ($identity -ne '') { $baseline += $identity }
    }
    # Where our own question already sits among the user turns the page renders.
    # The plugin uses this only as a position; the identity that decides ownership
    # is computed from the exact text it sent.
    $questionText = $expected
    $userTurnIndex = $null
    $renderedTurns = @($before.turns)
    for ($i = 0; $i -lt $renderedTurns.Count; $i++) {
        $candidate = (([string]$renderedTurns[$i]) -replace '\s+', ' ').Trim()
        if ($candidate -eq $questionText) { $userTurnIndex = $i }
    }
    return [ordered]@{
        ok     = $true
        op     = 'submit'
        pageId = $Tab.pageId
        url    = $Tab.url
        anchor = [ordered]@{
            userTurnIndex   = $userTurnIndex
            turnIndex       = $before.nextTurn
            answerCount     = @($before.answers).Count
            baseline        = $baseline
            conversationKey = $conversationKey
        }
    }
}

function Invoke-GcsSubmit {
    param([string]$Name, [string]$Prefix, [string]$Pin, [string]$Text, [bool]$WriteAllowed, [object[]]$Hosts)
    if (-not $WriteAllowed) {
        return [ordered]@{
            ok = $false; op = 'submit'; code = 'write_not_allowed'
            message = '桥没有收到 allowWrite，拒绝向页面输入任何内容。'
        }
    }
    if ([string]::IsNullOrWhiteSpace($Name)) { throw '缺少 member。' }
    if ([string]::IsNullOrWhiteSpace($Prefix)) { throw '缺少 urlPrefix。' }
    if ([string]::IsNullOrWhiteSpace($Text)) { throw '拒绝发送空文本。' }
    $config = Get-GcsMemberConfig -Name $Name
    if ([string]::IsNullOrWhiteSpace($config.composerSelector)) {
        throw '该成员还没有输入框选择器（members.local.json 的 composerSelector）。'
    }
    # The binding is re-proved here, immediately before anything is typed: exact page
    # id, exact workspace, exact conversation. A stale or moved binding stops the write.
    $tab = Resolve-GcsTab -Name $Name -Prefix $Prefix -Pin $Pin -Hosts $Hosts -Workspace ([string]$script:Worktree) -Config $config
    $guard = Enter-GcsActiveGuard -Page $tab.pageId -Scope $tab.worktreeId -Prefix $Prefix -Hosts $Hosts
    if (-not $guard.ok) {
        [void](Exit-GcsActiveGuard -Guard $guard)
        return [ordered]@{
            ok = $false; op = 'submit'; code = $guard.code; message = $guard.message
        }
    }
    $outcome = $null
    $restored = $false
    try {
        $outcome = Invoke-GcsWriteSegment -Tab $tab -Config $config -Text $Text
    }
    finally {
        $restored = Exit-GcsActiveGuard -Guard $guard
    }
    if ($null -eq $outcome) { throw '写操作没有返回结果。' }
    $outcome['active'] = [ordered]@{
        pageId      = $tab.pageId
        scope       = $tab.worktreeId
        priorPageId = $guard.prior
        switched    = [bool]$guard.switched
        restored    = [bool]$restored
    }
    return $outcome
}

function Invoke-GcsVerb {
    param([Parameter(Mandatory)]$Request)
    # One tab listing per request, and only for the workspace this request names.
    $script:TabCache = $null
    $script:TabCacheWorkspace = ''
    $op = [string](Get-GcsField $Request 'op')
    $id = [string](Get-GcsField $Request 'id')
    $worktreeOverride = [string](Get-GcsField $Request 'worktree')

    try {
        switch ($op) {
            'probe' {
                $members = @(Get-GcsField $Request 'members')
                $reply = Invoke-GcsProbe -Members $members
            }
            'read' {
                $reply = Invoke-GcsRead -Name ([string](Get-GcsField $Request 'member')) `
                    -Prefix ([string](Get-GcsField $Request 'urlPrefix')) `
                    -Pin ([string](Get-GcsField $Request 'pageId')) `
                    -Hosts @(Get-GcsField $Request 'hosts')
            }
            'submit' {
                $reply = Invoke-GcsSubmit -Name ([string](Get-GcsField $Request 'member')) `
                    -Prefix ([string](Get-GcsField $Request 'urlPrefix')) `
                    -Pin ([string](Get-GcsField $Request 'pageId')) `
                    -Text ([string](Get-GcsField $Request 'text')) `
                    -WriteAllowed ([bool](Get-GcsField $Request 'allowWrite')) `
                    -Hosts @(Get-GcsField $Request 'hosts')
            }
            default {
                $reply = [ordered]@{ ok = $false; code = 'unknown_op'; message = "不认识的 op：$op" }
            }
        }
    }
    catch {
        $reply = [ordered]@{
            ok      = $false
            op      = $op
            code    = Get-GcsErrorCode -ErrorRecord $_
            message = Get-GcsErrorText -ErrorRecord $_
        }
    }
    $reply['id'] = $id
    return $reply
}

function Write-GcsReply {
    <#
      Answers go back over two channels: one JSON file per request id in the reply
      directory (the channel the plugin reads, because `terminal read` returned no
      lines on the Orca this was validated against), and the same line on stdout so
      the bridge terminal's own preview still shows what happened.
    #>
    param([string]$Id, [Parameter(Mandatory)]$Reply)
    $payload = ($Reply | ConvertTo-Json -Depth 20 -Compress)
    [Console]::Out.WriteLine("@@GCS $Id $payload")
    [Console]::Out.Flush()
}


# The worktree selector the plugin sends with every request; 'all' until one arrives.
$script:WorktreeUsed = $Worktree

function Invoke-GcsServe {
    # One line, once: the parent waits for it before typing any request in.
    $ready = [ordered]@{ ok = $true; op = 'ready'; pid = $PID }
    [Console]::Out.WriteLine('@@GCS ready ' + (ConvertTo-Json -Compress -InputObject $ready))
    [Console]::Out.Flush()
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $trimmed = $line.Trim()
        if ($trimmed -eq '' -or -not $trimmed.StartsWith('{')) { continue }
        $request = $null
        try { $request = $trimmed | ConvertFrom-Json -Depth 20 } catch { continue }
        $op = [string](Get-GcsField $request 'op')
        $id = [string](Get-GcsField $request 'id')
        if ($op -eq 'stop') {
            Write-GcsReply -Id $id -Reply ([ordered]@{ ok = $true; op = 'stop' })
            break
        }
        $worktreeOverride = [string](Get-GcsField $request 'worktree')
        if ($worktreeOverride) { $script:Worktree = $worktreeOverride }

        Write-GcsReply -Id $id -Reply (Invoke-GcsVerb -Request $request)
    }
}

switch ($Verb) {
    'serve' { Invoke-GcsServe }
    'probe' {
        $reply = Invoke-GcsProbe -Members @()
        $reply | ConvertTo-Json -Depth 20
    }
    'read' {
        (Invoke-GcsRead -Name $Member -Prefix $UrlPrefix -Pin $PageId) | ConvertTo-Json -Depth 20
    }
    'submit' {
        (Invoke-GcsSubmit -Name $Member -Prefix $UrlPrefix -Pin $PageId -Text ([Console]::In.ReadToEnd()) -WriteAllowed ([bool]$AllowWrite)) | ConvertTo-Json -Depth 20
    }
}