#Requires -Version 5.1
<#
.SYNOPSIS
    Installs or updates Agent Statusline for a selected CLI.

.DESCRIPTION
    Copies statusline.mjs to a single shared location (by default ~/.claude) and points the
    selected CLI at it, so there is only one file to update. For Codex this registers a
    global MCP server. The default is to configure Claude Code.

    It runs on Windows (Windows PowerShell 5.1 or PowerShell 7) and, with PowerShell 7, on
    macOS and Linux: install.bat and install.sh start it.

    For clients using settings.json, only the command and type inside statusLine are
    changed. The installer backs up an existing configuration file before editing it.

.PARAMETER ConfigDir
    The configuration directory for the selected CLI. Claude Code offers its profiles
    when this is omitted. The other CLIs use their standard configuration directory.

.PARAMETER ScriptDir
    Where statusline.mjs is installed. Defaults to "$HOME\.claude".

.PARAMETER Force
    Overwrite an installed script even if it is newer than, or was edited after, the one
    being installed.

.PARAMETER NonInteractive
    Never prompt. With several profiles only the default one is configured, and a newer
    installed script is kept unless -Force is given.

.PARAMETER Provider
    The CLI to configure: Claude, Copilot, Antigravity or Codex. Defaults to Claude.

.EXAMPLE
    .\install.ps1

.EXAMPLE
    .\install.ps1 -ConfigDir "$HOME\.claude-work" -NonInteractive

.NOTES
    This file must stay ASCII-only: Windows PowerShell 5.1 reads a .ps1 without a BOM
    in the system code page, and any accented character would be mangled.
#>
[CmdletBinding()]
param(
    [string]$ConfigDir,
    [string]$ScriptDir = (Join-Path $HOME '.claude'),
    [switch]$Force,
    [switch]$NonInteractive,
    [ValidateSet('Claude', 'Copilot', 'Antigravity', 'Codex')]
    [string]$Provider = 'Claude'
)

$ErrorActionPreference = 'Stop'

# powershell -NonInteractive makes Read-Host throw instead of prompting, so it counts too
$script:Interactive = -not $NonInteractive -and [Environment]::UserInteractive -and
    -not ([Environment]::GetCommandLineArgs() | Where-Object { $_ -like '-NonI*' })

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Line([string]$Text = '', [string]$Color = 'Gray') {
    Write-Host $Text -ForegroundColor $Color
}

function Read-YesNo([string]$Prompt, [bool]$Default) {
    if (-not $script:Interactive) { return $Default }
    $hint = if ($Default) { '(Y/n)' } else { '(y/N)' }
    $answer = Read-Host "  $Prompt $hint"
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return $answer -match '^[Yy]'
}

# Runs node with text written explicitly to its stdin. A plain pipe fails when the
# installer starts from a context with no stdin of its own, and the test run would then
# report a failure that is not there. The text must stay ASCII: Windows PowerShell 5.1
# offers no way to choose the encoding of a child's stdin.
function Invoke-SetupProcess([string]$Stdin, [string[]]$Arguments = @(), [string]$Executable = (Get-Command node).Source) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName               = $Executable
    $psi.Arguments              = ($Arguments | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '
    $psi.UseShellExecute        = $false
    $psi.RedirectStandardInput  = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError  = $true
    $psi.StandardOutputEncoding = $utf8NoBom
    $psi.StandardErrorEncoding  = $utf8NoBom
    # Sample usage belongs to the installer, never to the Orca pane that runs it.
    $psi.EnvironmentVariables.Remove('ORCA_PANE_KEY')
    $psi.EnvironmentVariables['STATUSLINE_NO_UPDATE_CHECK'] = '1'
    # The sample checks the full footer even when the calling terminal is narrow.
    $psi.EnvironmentVariables['COLUMNS'] = '0'
    $proc = [System.Diagnostics.Process]::Start($psi)
    $proc.StandardInput.Write($Stdin)
    $proc.StandardInput.Close()
    # stderr is drained in parallel: read one after the other, a full pipe deadlocks both
    $errTask = $proc.StandardError.ReadToEndAsync()
    $out = $proc.StandardOutput.ReadToEnd()
    $proc.WaitForExit()
    [pscustomobject]@{ ExitCode = $proc.ExitCode; Out = $out.Trim(); Err = $errTask.Result.Trim() }
}

# The "// version: X.Y.Z" line at the top of the script. $null when the file does not
# exist, [version]'0.0' when it predates version lines or the line cannot be parsed.
function Get-ScriptVersion([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $match = Select-String -LiteralPath $Path -Pattern '^// version: (\d+\.\d+\.\d+)' | Select-Object -First 1
    if ($match) { return [version]$match.Matches[0].Groups[1].Value }
    return [version]'0.0'
}

function Register-CodexStatusline([string]$Directory, [string]$ScriptPath) {
    $codex = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $codex) {
        Write-Line '  Codex CLI was not found on PATH. Install Codex CLI 0.171.0 or later.' 'Red'
        return $false
    }

    $previousHome = $env:CODEX_HOME
    try {
        $resolvedDirectory = (Resolve-Path -LiteralPath $Directory).Path
        $env:CODEX_HOME = $resolvedDirectory
        $list = Invoke-SetupProcess '' @('mcp', 'list', '--json') $codex.Source
        if ($list.ExitCode -ne 0) {
            Write-Line '    ERROR: codex mcp list could not read the MCP configuration.' 'Red'
            return $false
        }
        $existing = ConvertFrom-Json $list.Out | Where-Object { $_.name -eq 'agents-statusline' }
        if ($existing) {
            $transport = $existing.transport
            if ($transport.type -eq 'stdio' -and $transport.command -eq 'node' -and
                $transport.args.Count -eq 2 -and $transport.args[0] -ceq $ScriptPath -and
                $transport.args[1] -eq '--codex-mcp') {
                Write-Line '    MCP server already registered' 'DarkGray'
                if (-not $existing.enabled) { Write-Line '    The MCP server is disabled in Codex.' 'Yellow' }
                return $true
            }
            Write-Line '    ERROR: an MCP server named agents-statusline already has a different configuration.' 'Red'
            return $false
        }

        $configFile = Join-Path $resolvedDirectory 'config.toml'
        if (Test-Path -LiteralPath $configFile -PathType Leaf) {
            $backup = "$configFile.bak-$((Get-Date).ToString('yyyyMMdd-HHmmss-fffffff'))"
            [System.IO.File]::Copy($configFile, $backup)
            Write-Line "    backup: $(Split-Path $backup -Leaf)" 'DarkGray'
        }
        $result = Invoke-SetupProcess '' @('mcp', 'add', 'agents-statusline', '--', 'node', $ScriptPath, '--codex-mcp') $codex.Source
        if ($result.ExitCode -ne 0) {
            Write-Line '    ERROR: codex mcp add could not register the MCP server.' 'Red'
            return $false
        }
        Write-Line '    MCP server registered' 'Green'
        return $true
    } catch {
        Write-Line '    ERROR: could not read or update the Codex configuration.' 'Red'
        return $false
    } finally {
        $env:CODEX_HOME = $previousHome
    }
}

Write-Line
Write-Line "  Agent Statusline - $Provider setup" 'Cyan'
Write-Line '  -----------------------------------' 'Cyan'
Write-Line

$source = Join-Path $PSScriptRoot 'statusline.mjs'
$target = Join-Path $ScriptDir 'statusline.mjs'

# --- prerequisites ------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $source)) {
    Write-Line '  ERROR: statusline.mjs is not next to this installer.' 'Red'
    Write-Line '  Keep all the files of the package together in one folder.' 'Red'
    exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Line '  ERROR: Node.js is not installed, or not on the PATH.' 'Red'
    Write-Line '  Install it from https://nodejs.org and run this installer again.' 'Red'
    exit 1
}
# The script relies on syntax and Unicode regex classes older releases do not have. Better
# to stop here than to leave an empty status line with no explanation.
$nodeVersion = (Invoke-SetupProcess 'console.log(process.versions.node)' @('-')).Out
if ([int]($nodeVersion -split '\.')[0] -lt 18) {
    Write-Line "  ERROR: Node.js $nodeVersion is too old; version 18 or later is required." 'Red'
    Write-Line '  Update it from https://nodejs.org and run this installer again.' 'Red'
    exit 1
}
Write-Line "  Node.js $nodeVersion : $((Get-Command node).Source)" 'DarkGray'

if (Get-Command git -ErrorAction SilentlyContinue) {
    Write-Line "  Git: $((Get-Command git).Source)" 'DarkGray'
} else {
    Write-Line '  Note: git is not on the PATH. Everything works, except the branch segment.' 'Yellow'
}

# --- which profiles -----------------------------------------------------------------

$defaultProfile = Join-Path $HOME '.claude'
if ($ConfigDir) {
    $targets = @($ConfigDir)
} elseif ($Provider -eq 'Copilot') {
    $targets = @(if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' })
} elseif ($Provider -eq 'Antigravity') {
    $targets = @(Join-Path (Join-Path $HOME '.gemini') 'antigravity-cli')
} elseif ($Provider -eq 'Codex') {
    $targets = @(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' })
} else {
    $profiles = @(
        Get-ChildItem -Path $HOME -Directory -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like '.claude*' } |
            Sort-Object Name
    )
    if ($profiles.Count -le 1) {
        $targets = @($defaultProfile)
    } elseif (-not $script:Interactive) {
        $targets = @($defaultProfile)
        Write-Line "  Several profiles found; configuring only $defaultProfile (use -ConfigDir for the others)." 'Yellow'
    } else {
        Write-Line
        Write-Line '  Several Claude Code profiles found in your home folder:' 'Yellow'
        for ($i = 0; $i -lt $profiles.Count; $i++) {
            Write-Line ('    [{0}] {1}' -f ($i + 1), $profiles[$i].Name)
        }
        Write-Line '    [A] all of them' 'DarkGray'
        $choice = Read-Host '  Which one should be configured? (Enter = 1)'
        if ([string]::IsNullOrWhiteSpace($choice)) { $choice = '1' }
        if ($choice -match '^[Aa]') {
            $targets = @($profiles | ForEach-Object { $_.FullName })
        } else {
            $n = 0
            if (-not [int]::TryParse($choice, [ref]$n) -or $n -lt 1 -or $n -gt $profiles.Count) {
                Write-Line '  Not a valid choice.' 'Red'
                exit 1
            }
            $targets = @($profiles[$n - 1].FullName)
        }
    }
}

# --- the script, in its shared location ---------------------------------------------

if (-not (Test-Path -LiteralPath $ScriptDir)) {
    New-Item -ItemType Directory -Path $ScriptDir | Out-Null
}

Write-Line
$newVersion = Get-ScriptVersion $source
$oldVersion = Get-ScriptVersion $target
if ([System.IO.Path]::GetFullPath($source) -ieq [System.IO.Path]::GetFullPath($target)) {
    # run from inside the install folder: nothing to copy
    Write-Line "  The script is already in place: $target" 'DarkGray'
} elseif ($null -ne $oldVersion -and (Get-FileHash -LiteralPath $source).Hash -eq (Get-FileHash -LiteralPath $target).Hash) {
    Write-Line "  Script already up to date (version $newVersion)" 'DarkGray'
} else {
    # Never silently replace a newer script, or one edited by hand, with the one in this
    # package: carrying an old copy of the package to another machine must be harmless.
    $copy = $true
    if (-not $Force -and $null -ne $oldVersion -and $oldVersion -gt $newVersion) {
        Write-Line "  The installed script is NEWER ($oldVersion) than this package ($newVersion)." 'Yellow'
        $copy = Read-YesNo 'Replace it with the older one?' $false
    } elseif (-not $Force -and $null -ne $oldVersion -and $oldVersion -eq $newVersion) {
        Write-Line "  The installed script has the same version ($oldVersion) but different content:" 'Yellow'
        Write-Line '  it has probably been edited by hand.' 'Yellow'
        $copy = Read-YesNo 'Replace it?' $false
    }
    if ($copy) {
        Copy-Item -LiteralPath $source -Destination $target -Force
        $from = if ($null -eq $oldVersion) { 'new install' }
                elseif ($oldVersion -eq [version]'0.0') { 'replacing an unversioned script' }
                else { "was $oldVersion" }
        Write-Line "  Installed: $target (version $newVersion, $from)" 'Green'
    } else {
        Write-Line '  Installed script left unchanged.' 'DarkGray'
    }
}

# --- a test run with sample data ----------------------------------------------------

Write-Line
Write-Line "  Test run with $Provider sample data:" 'Cyan'

$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
# Built with ConvertTo-Json: written by hand, Windows backslashes went unescaped and the
# payload was not valid JSON.
$payload = @{
    model          = @{ display_name = 'Opus (sample)' }
    effort         = @{ level = 'high' }
    workspace      = @{ current_dir = $HOME; project_dir = $HOME }
    context_window = @{
        used_percentage     = 11
        context_window_size = 1000000
        current_usage       = @{ input_tokens = 0; cache_creation_input_tokens = 0; cache_read_input_tokens = 111000 }
    }
    rate_limits    = @{
        five_hour = @{ used_percentage = 20; resets_at = $now + 150 * 60 }
        seven_day = @{ used_percentage = 25; resets_at = $now + 84 * 3600 }
    }
} | ConvertTo-Json -Depth 10 -Compress
# stdin must stay ASCII (see Invoke-SetupProcess): an accented home folder becomes a \uXXXX
# escape, which JSON reads back as the same character
$payload = [regex]::Replace($payload, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })

$sampleArgs = @($target)
$expected = 'Opus (sample)'
switch ($Provider) {
    'Copilot' {
        $sampleArgs += @('--provider', 'copilot')
        $payload = '{"model":{"display_name":"Copilot sample"},"username":"sample-copilot"}'
        $expected = 'sample-copilot'
    }
    'Antigravity' {
        $sampleArgs += @('--provider', 'antigravity')
        $payload = '{"model":{"display_name":"Gemini sample"},"email":"sample-antigravity@example.com"}'
        $expected = 'sample-antigravity'
    }
    'Codex' {
        $sampleArgs += '--codex-mcp'
        $payload = '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"ui://agents-statusline/footer","_meta":{"com.openai/codex-statusline-state":{"thread":{"model":{"display_name":"Codex sample"}}}}}}'
        $expected = 'Codex sample'
    }
}
$sample = Invoke-SetupProcess $payload $sampleArgs
if ($sample.ExitCode -ne 0 -or -not $sample.Out.Contains($expected)) {
    Write-Line "  The installed script did not render the $Provider sample." 'Red'
    if ($sample.Err) { Write-Line "  $($sample.Err)" 'Red' }
    exit 1
}
if ($Provider -eq 'Codex') { Write-Line '  Codex MCP returned the sample footer.' }
else { Write-Line "  $($sample.Out)" }
Write-Line

# --- the statusLine setting of each profile -----------------------------------------

# settings.json is edited by node, not by PowerShell: ConvertFrom-Json in Windows
# PowerShell 5.1 rejects keys that differ only in case (common under "env"), and
# ConvertTo-Json would reformat the whole file. node reads and writes it the way Claude
# Code itself does, and touches only statusLine.
# Result on stdout: invalid | unchanged | added|<backup> | replaced|<backup>|<previous command>
$settingsEditor = @'
const fs = require('fs');
const [file, command] = process.argv.slice(2);
let text = '';
try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
let settings = {};
if (text.trim()) {
  try { settings = JSON.parse(text); } catch { console.log('invalid'); process.exit(0); }
}
if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) { console.log('invalid'); process.exit(0); }
const current = settings.statusLine && typeof settings.statusLine === 'object' && !Array.isArray(settings.statusLine)
  ? settings.statusLine : null;
if (current && current.type === 'command' && current.command === command) { console.log('unchanged'); process.exit(0); }
let backup = '';
if (text) {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const base = `${file}.bak-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  for (let suffix = 0; ; suffix++) {
    backup = suffix ? `${base}-${suffix}` : base;
    try { fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}
settings.statusLine = { ...(current || {}), type: 'command', command };
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
console.log(current ? `replaced|${backup}|${current.command || ''}` : `added|${backup}`);
'@

# An absolute path with forward slashes works whichever shell Claude Code runs the command
# with: "~" is expanded by bash, but not by cmd.exe nor by every PowerShell version.
$resolvedTarget = (Resolve-Path -LiteralPath $target).Path
$scriptPath = $resolvedTarget -replace '\\', '/'
if ([System.IO.Path]::DirectorySeparatorChar -eq '/') {
    # All JSON-based CLIs run commands with sh on Unix. Protect shell metacharacters in the path.
    $command = "node '" + $scriptPath.Replace("'", "'\''") + "'"
} else {
    $command = 'node "' + $scriptPath + '"'
}
if ($Provider -in @('Copilot', 'Antigravity')) {
    if ([System.IO.Path]::DirectorySeparatorChar -eq '\' -and $Provider -eq 'Antigravity') {
        # Antigravity CLI on Windows runs statusLine.command through cmd /c with Go's
        # argument escaping, which turns embedded quotes into literal \" for node.
        $antigravityPath = $scriptPath
        if ($antigravityPath -match '[\s&^%!()]') {
            try {
                $shortDir = (New-Object -ComObject Scripting.FileSystemObject).GetFolder([System.IO.Path]::GetDirectoryName($resolvedTarget)).ShortPath
                if ($shortDir) {
                    $antigravityPath = ($shortDir -replace '\\', '/') + '/' + [System.IO.Path]::GetFileName($resolvedTarget)
                }
            } catch {
                Write-Verbose "Could not resolve 8.3 short path: $_"
            }
        }
        if ($antigravityPath -notmatch '[\s&^%!()]') {
            $command = 'node ' + $antigravityPath
        } else {
            Write-Line '  Note: Antigravity CLI on Windows cannot run quoted paths; use -ScriptDir without spaces if the status line fails.' 'Yellow'
        }
    }
    $command += ' --provider ' + $Provider.ToLowerInvariant()
}

# The /statusline-update command, as a skill in each profile. The !`...` line runs before
# Claude sees the prompt, so the update itself involves no model decision: Claude only
# reports the result. allowed-tools pre-approves exactly that command, for whichever shell
# Claude Code uses; disable-model-invocation keeps Claude from starting it on its own.
$updateCommand = "$command --update"
$skill = @"
---
name: statusline-update
description: Update the Claude Code status line to its latest release
disable-model-invocation: true
allowed-tools: Bash($updateCommand) PowerShell($updateCommand)
---

!``$updateCommand``

Above is the report of the status line's self-update, followed by a check of each CLI's configuration. Tell the user in one or two sentences whether it was updated, and from which version to which. If it lists changes, summarize them in a few bullet points. Then report the configuration check: name the CLIs that are fine in one line, and list what was repaired and what the user still has to do. Run no other command.
"@ -replace "`r`n", "`n"

$failures = 0
foreach ($profileDir in $targets) {
    Write-Line
    Write-Line "  Profile: $profileDir" 'Cyan'

    if (-not (Test-Path -LiteralPath $profileDir)) {
        New-Item -ItemType Directory -Path $profileDir | Out-Null
        Write-Line '    folder created' 'DarkGray'
    }

    if ($Provider -eq 'Codex') {
        if (-not (Register-CodexStatusline $profileDir $scriptPath)) { $failures++ }
        continue
    }

    $result = Invoke-SetupProcess $settingsEditor @('-', (Join-Path $profileDir 'settings.json'), $command)
    if ($result.ExitCode -ne 0) {
        Write-Line "    ERROR while editing settings.json: $($result.Err)" 'Red'
        $failures++
        continue
    }
    $parts = $result.Out -split '\|'
    switch ($parts[0]) {
        'invalid' {
            Write-Line '    ERROR: settings.json is not a valid JSON object; left untouched.' 'Red'
            $failures++
        }
        'unchanged' {
            Write-Line '    already configured, left untouched' 'DarkGray'
        }
        default {
            if ($parts[0] -eq 'replaced' -and $Provider -eq 'Claude') {
                # Orca's own status line is a shell command of a few thousand characters
                $previous = ($parts[2..($parts.Count - 1)] -join '|')
                if ($previous.Length -gt 100) { $previous = $previous.Substring(0, 97) + '...' }
                Write-Line "    replaced the previous status line ($previous)" 'Yellow'
            }
            if ($parts[1]) { Write-Line "    backup: $(Split-Path $parts[1] -Leaf)" 'DarkGray' }
            Write-Line '    configured' 'Green'
        }
    }

    if ($Provider -ne 'Claude') { continue }

    $skillDir = Join-Path (Join-Path $profileDir 'skills') 'statusline-update'
    $skillFile = Join-Path $skillDir 'SKILL.md'
    if ((Test-Path -LiteralPath $skillFile) -and [System.IO.File]::ReadAllText($skillFile) -eq $skill) {
        Write-Line '    /statusline-update already in place' 'DarkGray'
    } else {
        if (-not (Test-Path -LiteralPath $skillDir)) {
            New-Item -ItemType Directory -Path $skillDir -Force | Out-Null
        }
        [System.IO.File]::WriteAllText($skillFile, $skill, $utf8NoBom)
        Write-Line '    /statusline-update command installed' 'Green'
    }
}

if ($failures -gt 0) {
    Write-Line "  Done, but $failures profile(s) could not be configured - see above." 'Yellow'
    Write-Line
    exit 2
}
if ($Provider -eq 'Codex') {
    Write-Line '  Done. Enable Custom status line in /experimental, restart Codex CLI, then select Agent Statusline in /statusline.' 'Green'
} else {
    $client = if ($Provider -eq 'Claude') { 'Claude Code' } else { "$Provider CLI" }
    Write-Line "  Done. Restart $client to see it." 'Green'
}
Write-Line
# explicit, so that a caller using & sees 0 rather than whatever $LASTEXITCODE held before
exit 0
