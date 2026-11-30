# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.0] - 2026-11-30

### Added

- `node statusline.mjs --doctor` checks the configuration of every supported CLI that uses
  the status line: each Claude Code profile (with its `/statusline-update` command), Codex,
  Copilot and Antigravity. It repairs, with a timestamped backup, only `statusLine.command`
  and the `/statusline-update` skill, and only when the command points at this script or at
  one that no longer exists. It never configures a CLI from scratch, never turns the line
  on or off, and only reports on Codex. `--doctor --dry-run` changes nothing. Profiles
  sharing `settings.json` or `skills/` through links are checked once, and other agent CLIs
  found on the `PATH` are named as not supported.
- `/statusline-update` (and `--update`) ends with the check of the version now installed,
  so a release that changes a CLI's expected command repairs it on update.

### Changed

- The `/statusline-update` prompt asks Claude to report the configuration check as well.

## [2.0.3] - 2026-11-30

### Fixed

- Added `name: statusline-update` to the `/statusline-update` skill frontmatter installed by
  `install.ps1` (and documented in `README.md`) so clients that require an explicit skill
  name (such as Mistral) load it properly.

## [2.0.2] - 2026-11-30

### Fixed

- `git status --porcelain --branch` now runs with `LC_ALL=C` so non-English locales on Linux
  no longer break branch names, ahead/behind counts, or `[gone]` detection.
- On Unix, the installer now uses single quotes for Claude Code's `statusLine.command` (and
  `/statusline-update` skill) as well as Copilot and Antigravity, protecting shell
  metacharacters in the script path.
- Resolved the PSScriptAnalyzer empty-catch warning in `install.ps1`.

## [2.0.1] - 2026-11-29

### Fixed

- On Windows, the Antigravity CLI installer now writes `statusLine.command` without double
  quotes around the script path (using the parent folder's 8.3 short path when needed), so
  Antigravity CLI's `cmd /c` escaping does not pass literal quotes to Node.js.

## [2.0.0] - 2026-11-29

### Added

- **Codex CLI, GitHub Copilot CLI, and Antigravity CLI** use the same status line as Claude Code.
  Codex connects through its MCP footer provider. Copilot and Antigravity pass status JSON to
  the script. The installer accepts `-Provider` to configure a client explicitly.
- The Claude Code integration with Orca also reports session and model IDs so Orca can
  attribute quota readings and follow model changes. The first quota reading is sent
  as soon as it is available, even after a model-only update.

### Fixed

- The installer checks its sample at a fixed width and uses the resolved Codex profile path
  for configuration backups.
- Codex footer text is shortened at Unicode code point boundaries.

Existing Claude Code installations can upgrade with `/statusline-update`. To enable another
CLI, run the installer with its `-Provider` option.

## [1.4.0] - 2026-11-14

### Added

- **The installer runs on macOS and Linux**: `sh install.sh` starts `install.ps1` with
  PowerShell 7, with the same options and checks as on Windows. It also recognises profiles
  named without a dash, such as `~/.claude2`, and a `settings.json` shared between profiles
  through a link is edited in place, link included.
- **Orca**: inside an [Orca](https://github.com/stablyai/orca) terminal the 5h and 7d
  windows are passed on to Orca, which reads them from the status line to show usage. Orca
  installs its own status line only when none is set, so with this one in place it used to
  get nothing. Only `rate_limits` is sent, to `127.0.0.1`, at most every 15 seconds per pane
  and from a background process; outside Orca nothing changes.

### Fixed

- The installer printed the whole previous status line command when it replaced one (a few
  thousand characters for Orca's), and cut it at the first `|`. It is now shortened to one
  line.

## [1.3.0] - 2026-11-13

### Added

- **Advisor**: the model set with `/advisor` shows in the engine segment (`🤖 Opus 5.5 ·
  high · advisor opus`). Claude Code does not put it in the status line input, so it is read
  from `advisorModel` in the project or profile settings; a per-session `--advisor` flag
  leaves no trace there and is not shown.

### Changed

- The account (👤) is now the first segment, and the last one dropped on a narrow terminal.
- **A narrow terminal compresses the line instead of emptying it.** Every segment has several
  forms, from full to most compact (budget without reset times, then one window; model
  without advisor, then effort; branch, session and folder names cut with `…`), and all
  of them compress before any segment is dropped. Room freed by a drop goes back to the most
  important segments. At 110 columns a busy line (long branch, worktree, advisor, update)
  now keeps all eight segments, where it used to keep five.

## [1.2.0] - 2026-09-24

### Added

- **`/statusline-update`**, a Claude Code command that installs the latest release from
  inside a session. The script downloads the release and refuses it unless it matches the
  release's `SHA256SUMS.txt` and version, and runs correctly on sample data. It keeps the
  previous version as a backup, and Claude then tells you what changed. The installer adds
  the command to each profile it configures. The same update is available from a terminal
  as `node statusline.mjs --update`.
- **`🆕 v1.3.0 /statusline-update`** at the end of the line when a newer release is out.
  A background process checks GitHub at most once a day, so the line never waits for the
  network; `STATUSLINE_NO_UPDATE_CHECK=1` turns the check off. It is the first segment to
  shorten and the first to go on a narrow terminal.
- `node statusline.mjs --version` prints the installed version.

This release has to be installed with `install.bat` once more. From then on,
`/statusline-update` takes care of it.

## [1.1.1] - 2026-09-24

### Fixed

- The time to reset of each budget window is shown in parentheses, `5h 20%→40% (2h30m)`,
  instead of after a `↺` symbol: several terminal fonts draw the symbol wider than its
  column, so it overlapped the digits that followed.

## [1.1.0] - 2026-09-23

### Changed

- Segments are separated by a plain two-space gap instead of a dimmed `│`: each segment
  already opens with its own emoji, and the line gains a column per segment before it has
  to shorten anything.

## [1.0.0] - 2026-09-23

First public release.

### Added

- **Budget light.** For both rate-limit windows (5 hours and 7 days), the status line
  projects where usage will be at reset if the current pace holds, and sums it up in one
  light: green to push harder, yellow to keep going, red to slow down. Each window shows
  usage, projection and time to reset. Pay-as-you-go accounts see the session cost instead.
- **Context size in tokens**, yellow past 200k tokens or 70% and red past 90%, with a
  warning when the prompt cache has gone cold and the next message will resend the whole
  context at full price.
- **Git state** with branch, worktree, pending changes and distance from upstream in grey,
  and red reserved for what blocks: conflicts, an operation left half-way (rebase, merge,
  cherry-pick, revert, bisect) and a deleted upstream.
- **Model, effort and output style** in one segment, with fast mode highlighted.
- **Account and profile**, to tell apart windows running on different Claude Code profiles.
- **Width-aware layout**: when the terminal is narrow, segments are shortened before any is
  dropped, and the budget is the last to go.
- **Windows installer** (`install.bat` / `install.ps1`) that configures one or several
  profiles, edits only the `statusLine` key of `settings.json` with a timestamped backup,
  refuses to replace a newer or hand-edited script without confirmation, and finishes with
  a test run. Supports `-ConfigDir`, `-ScriptDir`, `-Force` and `-NonInteractive`.
- **`claude-profile.bat`** to start Claude Code on an alternative profile, with a
  confirmation before a mistyped name creates an empty one.

[Unreleased]: https://github.com/hybrid2102/agents-statusline/compare/v2.0.3...HEAD
[2.0.3]: https://github.com/hybrid2102/agents-statusline/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/hybrid2102/agents-statusline/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/hybrid2102/agents-statusline/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/hybrid2102/agents-statusline/compare/v1.4.0...v2.0.0
[1.4.0]: https://github.com/hybrid2102/agents-statusline/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/hybrid2102/agents-statusline/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/hybrid2102/agents-statusline/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/hybrid2102/agents-statusline/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/hybrid2102/agents-statusline/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/hybrid2102/agents-statusline/releases/tag/v1.0.0
