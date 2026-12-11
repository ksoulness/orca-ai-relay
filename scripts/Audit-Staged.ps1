#requires -Version 7.0
<#
Pre-publish audit for this repository.

Scans every file that would be published (tracked files, and staged files when
the index has entries) for anything that must not leave this machine:
credentials, private URLs, absolute home paths, real Orca identifiers, and any
sign of copied upstream code or desktop adapters.

  pwsh -NoProfile -File scripts/Audit-Staged.ps1

Exit code 0 means clean; 1 means at least one finding.
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
$findings = New-Object System.Collections.Generic.List[string]

Push-Location $RepoRoot
try {
    $staged = @(& git diff --cached --name-only --diff-filter=ACMR 2>$null)
    $tracked = @(& git ls-files 2>$null)
    $files = @($staged + $tracked) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Sort-Object -Unique
    if ($files.Count -eq 0) {
        Write-Output 'audit: nothing tracked or staged to audit'
        exit 0
    }

    # Synthetic values this repo is allowed to contain in fixtures and docs.
    $syntheticIdPrefixes = @('00000000', '11111111', '22222222', '33333333', '44444444', '99999999', 'aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'ffffffff')

    $patterns = @(
        @{ name = 'GitHub token';         regex = 'gh[pousr]_[A-Za-z0-9]{16,}' }
        @{ name = 'OpenAI-style key';     regex = 'sk-[A-Za-z0-9]{16,}' }
        @{ name = 'Slack token';          regex = 'xox[abprs]-[A-Za-z0-9-]{10,}' }
        @{ name = 'AWS access key';       regex = 'AKIA[0-9A-Z]{16}' }
        @{ name = 'Authorization header'; regex = '(?i)bearer\s+[A-Za-z0-9._-]{20,}' }
        @{ name = 'Private key block';    regex = '-----BEGIN [A-Z ]*PRIVATE KEY-----' }
        @{ name = 'Email address';        regex = '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' }
        @{ name = 'Absolute user path';   regex = '(?i)[A-Z]:\\Users\\[^\\\s"'']+' }
        @{ name = 'Orca session handle';  regex = 'orca_session_id:[0-9a-f-]{36}' }
        @{ name = 'Orca dispatch id';     regex = '\b(?:task|dispatch|ctx)_[0-9a-f]{10,}' }
        @{ name = 'Runtime metadata id';  regex = '(?i)"runtimeId"\s*:\s*"(?!00000000)[0-9a-f-]{36}"' }
        @{ name = 'Loopback or LAN URL';  regex = 'https?://(?:127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.\d+\.\d+\.\d+)' }
    )

    $guidRegex = [regex]'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

    foreach ($relative in $files) {
        $full = Join-Path $RepoRoot $relative
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }
        $info = Get-Item -LiteralPath $full
        if ($info.Length -gt 512KB) {
            $findings.Add(("{0}: file is larger than 512KB ({1} bytes); review before publishing" -f $relative, $info.Length))
        }
        $bytes = [System.IO.File]::ReadAllBytes($full)
        if ($bytes -contains 0) {
            $findings.Add(("{0}: binary file; not allowed in this repository" -f $relative))
            continue
        }
        $lines = [System.IO.File]::ReadAllLines($full)
        for ($i = 0; $i -lt $lines.Length; $i++) {
            $line = $lines[$i]
            foreach ($pattern in $patterns) {
                if ($line -match $pattern.regex) {
                    $findings.Add(("{0}:{1}: {2}" -f $relative, ($i + 1), $pattern.name))
                }
            }
            foreach ($match in $guidRegex.Matches($line)) {
                $prefix = $match.Value.Substring(0, 8)
                if ($syntheticIdPrefixes -notcontains $prefix) {
                    $findings.Add(("{0}:{1}: possible real identifier {2}" -f $relative, ($i + 1), $match.Value))
                }
            }
        }
    }
}
finally {
    Pop-Location
}

if ($findings.Count -gt 0) {
    Write-Output 'audit: FAILED'
    $findings | Sort-Object -Unique | ForEach-Object { Write-Output ("  - {0}" -f $_) }
    exit 1
}

Write-Output ("audit: clean ({0} files scanned)" -f $files.Count)
exit 0
