#Requires -Modules @{ ModuleName = 'Pester'; ModuleVersion = '5.5.0' }

# These tests run the real installer in a child process of the same PowerShell edition,
# against throwaway folders: -ScriptDir and -ConfigDir keep it away from the real profile,
# and -NonInteractive makes every question take its safe default.

BeforeAll {
    $script:Installer = Join-Path (Split-Path $PSScriptRoot -Parent) 'install.ps1'
    $script:Source = Join-Path (Split-Path $PSScriptRoot -Parent) 'statusline.mjs'
    $script:Shell = (Get-Process -Id $PID).Path
    # the installer's test run would otherwise start a check against GitHub, which could
    # still be writing into TestDrive when Pester removes it
    $env:STATUSLINE_NO_UPDATE_CHECK = '1'

    function Invoke-Installer([string]$ScriptDir, [string]$ConfigDir, [switch]$Force, [string]$Provider = 'Claude') {
        $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-File', $script:Installer,
            '-ScriptDir', $ScriptDir, '-ConfigDir', $ConfigDir, '-NonInteractive', '-Provider', $Provider)
        if ($Force) { $arguments += '-Force' }
        $output = & $script:Shell @arguments *>&1 | Out-String
        [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
    }

    function Read-SettingFile([string]$ConfigDir) {
        Get-Content -Raw -LiteralPath (Join-Path $ConfigDir 'settings.json') | ConvertFrom-Json
    }

    function Get-Backup([string]$ConfigDir) {
        @(Get-ChildItem -LiteralPath $ConfigDir -Filter 'settings.json.bak-*')
    }

    # the package script with its version line replaced
    function Write-VersionedScript([string]$Path, [string]$Version, [string]$Extra = '') {
        $text = (Get-Content -Raw -LiteralPath $script:Source) -replace '(?m)^// version: .*$', "// version: $Version"
        [System.IO.File]::WriteAllText($Path, $text + $Extra, (New-Object System.Text.UTF8Encoding($false)))
    }
}

Describe 'install.ps1' {
    BeforeEach {
        $scriptDir = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        $configDir = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $scriptDir, $configDir | Out-Null
        $installed = Join-Path $scriptDir 'statusline.mjs'
    }

    Context 'on a clean machine' {
        It 'installs the script and points settings.json at it with an absolute path' {
            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 0 -Because $run.Output
            (Get-FileHash $installed).Hash | Should -Be (Get-FileHash $script:Source).Hash

            $settings = Read-SettingFile $configDir
            $settings.statusLine.type | Should -Be 'command'
            $resolved = (Resolve-Path $installed).Path -replace '\\', '/'
            $expected = if ([System.IO.Path]::DirectorySeparatorChar -eq '/') {
                "node '" + $resolved.Replace("'", "'\''") + "'"
            } else {
                'node "' + $resolved + '"'
            }
            $settings.statusLine.command | Should -Be $expected
            Get-Backup $configDir | Should -HaveCount 0
        }

        It 'installs the /statusline-update command, pre-approved for that command only' {
            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 0 -Because $run.Output
            $run.Output | Should -Match '/statusline-update command installed'

            $skill = Get-Content -Raw -LiteralPath (Join-Path $configDir 'skills\statusline-update\SKILL.md')
            $resolved = (Resolve-Path $installed).Path -replace '\\', '/'
            $update = if ([System.IO.Path]::DirectorySeparatorChar -eq '/') {
                "node '" + $resolved.Replace("'", "'\''") + "' --update"
            } else {
                'node "' + $resolved + '" --update'
            }
            $skill | Should -Match '(?m)^name: statusline-update$'
            $skill | Should -Match ([regex]::Escape("allowed-tools: Bash($update) PowerShell($update)"))
            $skill | Should -Match ([regex]::Escape("!``$update``"))
            $skill | Should -Match 'disable-model-invocation: true'
            $skill | Should -Not -Match "`r"
        }

        It 'renders the full sample even if the calling terminal is narrow' {
            $previousColumns = $env:COLUMNS
            try {
                $env:COLUMNS = '60'
                $run = Invoke-Installer $scriptDir $configDir
                $run.ExitCode | Should -Be 0 -Because $run.Output
                $run.Output | Should -Match 'Opus \(sample\)'
                Test-Path -LiteralPath (Join-Path $configDir 'settings.json') | Should -BeTrue
            } finally {
                $env:COLUMNS = $previousColumns
            }
        }

        It 'keeps synthetic usage out of the Orca pane that runs the installer' {
            $savedEnvironment = @{}
            foreach ($name in @('ORCA_PANE_KEY', 'TMPDIR', 'TEMP', 'TMP')) {
                $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name)
                [Environment]::SetEnvironmentVariable($name, $TestDrive)
            }
            try {
                $run = Invoke-Installer $scriptDir $configDir
                $run.ExitCode | Should -Be 0 -Because $run.Output
                @(Get-ChildItem -LiteralPath $TestDrive -Filter 'claude-statusline-orca-*') | Should -HaveCount 0
            } finally {
                foreach ($name in $savedEnvironment.Keys) {
                    [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name])
                }
            }
        }
    }

    Context 'when selecting another JSON-based CLI' {
        It 'points <Client> at the shared script and preserves footer and hook settings' -TestCases @(
            @{ Client = 'Copilot'; Flag = 'copilot' }
            @{ Client = 'Antigravity'; Flag = 'antigravity' }
        ) {
            param($Client, $Flag)
            $original = '{"footer":{"showCustom":false},"hooks":{"Stop":[]},"statusLine":{"padding":2,"command":"old"}}'
            Set-Content -LiteralPath (Join-Path $configDir 'settings.json') -Value $original -NoNewline

            $run = Invoke-Installer $scriptDir $configDir -Provider $Client
            $run.ExitCode | Should -Be 0 -Because $run.Output
            $settings = Read-SettingFile $configDir
            if ($Client -eq 'Antigravity' -and [System.IO.Path]::DirectorySeparatorChar -eq '\') {
                $settings.statusLine.command | Should -Not -Match '"'
                $settings.statusLine.command | Should -Match '^node [^\s"]+\.mjs --provider antigravity$'
            } else {
                $settings.statusLine.command | Should -Match ('^node .*statusline\.mjs["''] --provider ' + $Flag + '$')
            }
            $settings.statusLine.type | Should -Be 'command'
            $settings.statusLine.padding | Should -Be 2
            $settings.footer.showCustom | Should -BeFalse
            $settings.hooks.Stop | Should -HaveCount 0
            Test-Path (Join-Path $configDir 'skills') | Should -BeFalse
            $backups = Get-Backup $configDir
            $backups | Should -HaveCount 1
            Get-Content -Raw -LiteralPath $backups[0].FullName | Should -Be $original

            $repeated = Invoke-Installer $scriptDir $configDir -Provider $Client
            $repeated.ExitCode | Should -Be 0 -Because $repeated.Output
            Get-Backup $configDir | Should -HaveCount 1
        }
    }

    Context 'when registering the Codex MCP server' {
        It 'backs up an existing config in a relative profile after Set-Location' -Skip:(-not (Get-Command codex -CommandType Application -ErrorAction SilentlyContinue)) {
            $original = '# existing Codex settings'
            $configFile = Join-Path $configDir 'config.toml'
            Set-Content -LiteralPath $configFile -Value $original -Encoding ascii -NoNewline
            $launcher = Join-Path $TestDrive 'install-from-new-location.ps1'
            Set-Content -LiteralPath $launcher -Encoding ascii -Value @'
param($Installer, $ProfileParent, $RelativeProfile, $ScriptDir)
Set-Location -LiteralPath $ProfileParent
& $Installer -Provider Codex -ConfigDir $RelativeProfile -ScriptDir $ScriptDir -NonInteractive
exit $LASTEXITCODE
'@

            $profileLeaf = Split-Path $configDir -Leaf
            $output = & $script:Shell -NoProfile -ExecutionPolicy Bypass -NonInteractive -File $launcher `
                $script:Installer $TestDrive $profileLeaf $scriptDir *>&1 | Out-String
            $LASTEXITCODE | Should -Be 0 -Because $output
            $backups = @(Get-ChildItem -LiteralPath $configDir -Filter 'config.toml.bak-*')
            $backups | Should -HaveCount 1
            Get-Content -Raw -LiteralPath $backups[0].FullName | Should -Be $original
            Get-Content -Raw -LiteralPath $configFile | Should -Match '\[mcp_servers\.agents-statusline\]'
        }
    }

    Context 'with an existing settings.json' {
        It 'changes only statusLine, keeps its other options and writes a backup' {
            # Path and PATH differ only in case: Windows PowerShell 5.1 ConvertFrom-Json
            # rejects that, which is why the installer lets node edit the file
            $original = @'
{
  "model": "opus",
  "env": { "Path": "a", "PATH": "b" },
  "statusLine": { "type": "command", "command": "node old.mjs", "padding": 1 }
}
'@
            Set-Content -LiteralPath (Join-Path $configDir 'settings.json') -Value $original -NoNewline

            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 0 -Because $run.Output
            $run.Output | Should -Match 'replaced the previous status line \(node old\.mjs\)'

            $text = Get-Content -Raw -LiteralPath (Join-Path $configDir 'settings.json')
            $text | Should -Match '"Path": "a"'
            $text | Should -Match '"PATH": "b"'
            $text | Should -Match '"model": "opus"'
            $text | Should -Match '"padding": 1'
            $text | Should -Not -Match 'old\.mjs'

            $backups = Get-Backup $configDir
            $backups | Should -HaveCount 1
            Get-Content -Raw -LiteralPath $backups[0].FullName | Should -Be $original
        }

        It 'shortens a long previous command, such as the one Orca installs, and keeps any pipe in it' {
            $long = 'sh -c "a | b" ' + ('x' * 300)
            $settings = @{ statusLine = @{ type = 'command'; command = $long } } | ConvertTo-Json
            Set-Content -LiteralPath (Join-Path $configDir 'settings.json') -Value $settings

            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 0 -Because $run.Output
            $run.Output | Should -Match 'replaced the previous status line \(sh -c "a \| b" x+\.\.\.\)'
            $run.Output | Should -Not -Match ('x' * 120)
        }

        It 'leaves everything untouched on a second run' {
            Invoke-Installer $scriptDir $configDir | Out-Null
            $settingsFile = Join-Path $configDir 'settings.json'
            $before = Get-Content -Raw -LiteralPath $settingsFile

            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 0
            $run.Output | Should -Match 'already configured'
            $run.Output | Should -Match 'already up to date'
            $run.Output | Should -Match '/statusline-update already in place'
            Get-Content -Raw -LiteralPath $settingsFile | Should -Be $before
            Get-Backup $configDir | Should -HaveCount 0
        }

        It 'refuses to touch a settings.json that is not valid JSON, and says so in the exit code' {
            $settingsFile = Join-Path $configDir 'settings.json'
            Set-Content -LiteralPath $settingsFile -Value '{ "model": ' -NoNewline

            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 2
            $run.Output | Should -Match 'not a valid JSON object'
            Get-Content -Raw -LiteralPath $settingsFile | Should -Be '{ "model": '
        }
    }

    Context 'with a script already installed' {
        It 'keeps a newer installed script' {
            Write-VersionedScript $installed '99.0.0'
            $before = (Get-FileHash $installed).Hash

            $run = Invoke-Installer $scriptDir $configDir
            $run.ExitCode | Should -Be 0 -Because $run.Output
            $run.Output | Should -Match 'NEWER \(99\.0\.0\)'
            (Get-FileHash $installed).Hash | Should -Be $before
        }

        It 'keeps a script of the same version that was edited by hand' {
            Write-VersionedScript $installed ((Select-String -LiteralPath $script:Source -Pattern '^// version: (.+)$').Matches[0].Groups[1].Value) '// local tweak'
            $before = (Get-FileHash $installed).Hash

            $run = Invoke-Installer $scriptDir $configDir
            $run.Output | Should -Match 'edited by hand'
            (Get-FileHash $installed).Hash | Should -Be $before
        }

        It 'replaces a newer script when forced' {
            Write-VersionedScript $installed '99.0.0'
            $run = Invoke-Installer $scriptDir $configDir -Force
            $run.ExitCode | Should -Be 0 -Because $run.Output
            (Get-FileHash $installed).Hash | Should -Be (Get-FileHash $script:Source).Hash
        }

        It 'upgrades an older script, and one that predates version lines' {
            Write-VersionedScript $installed '0.9.0'
            (Invoke-Installer $scriptDir $configDir).Output | Should -Match 'was 0\.9\.0'
            (Get-FileHash $installed).Hash | Should -Be (Get-FileHash $script:Source).Hash

            Set-Content -LiteralPath $installed -Value 'console.log("old")'
            (Invoke-Installer $scriptDir $configDir).Output | Should -Match 'unversioned'
            (Get-FileHash $installed).Hash | Should -Be (Get-FileHash $script:Source).Hash
        }
    }
}
