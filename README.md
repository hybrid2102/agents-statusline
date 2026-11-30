# Agent Statusline

[![CI](https://github.com/hybrid2102/agents-statusline/actions/workflows/ci.yml/badge.svg)](https://github.com/hybrid2102/agents-statusline/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/hybrid2102/agents-statusline)](https://github.com/hybrid2102/agents-statusline/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 18+](https://img.shields.io/badge/node-%E2%89%A518-339933)

A terminal status line for **Claude Code, Codex CLI, GitHub Copilot CLI, and Antigravity CLI**.
See your active model, context, Git state and available usage at a glance.

![Three examples of the status line](docs/preview.svg)

## Why this one

Most status lines show everything they can. This one follows two rules:

1. **Every segment must lead to a decision.** Session duration or lines changed are
   interesting, but you would read them and then do nothing about it, so they are not shown.
2. **Colour means "look here".** When all is well the line is grey, apart from the budget
   light. Yellow and red appear only on what needs your attention, so they are noticed
   when they show up.

The segments answer five questions, left to right:

| Question | Segments |
| --- | --- |
| Whose budget is this? | 👤 account |
| Am I working in the right place? | 🔖 session · 📁 project · 🌿 branch |
| Which levers decide how much I consume? | 🤖 model · effort · advisor |
| How heavy is the next message? | 🧠 context · ❄ cold cache |
| Can I push harder? | 🟢 5h · 7d budget |

## Reading the line

### The budget light 🟢 🟡 🔴

Claude Code and Codex commonly report 5-hour and 7-day rolling windows. For each one the
line shows how much you have used, **where you will land at the reset if you keep this
pace**, and how long until the reset.

```
🟢 5h 20%→40% (2h30m) · 7d 25%→51% (3d13h)
```

The projection is `used ÷ fraction of the window elapsed`: 20% used half-way through the
5-hour window projects to 40%. The light follows the window in the worst shape:

| Light | Projection at reset | Meaning |
| --- | --- | --- |
| 🟢 | below 70% | You have room: push harder |
| 🟡 | 70% to 100% | You are on track: keep going |
| 🔴 | 100% or more | At this pace the budget runs out before the reset: slow down |

The colour goes by the projection, not by how much you have used: 50% of the weekly budget
gone after two days is red (projection 175%), even though "50%" alone would not look
worrying. In the first 10% of a window the projection is too noisy to mean anything, so the
line shows usage only and judges it more cautiously. When the CLI supplies a session cost
without usage windows, the line shows that cost.

Antigravity supplies quota by bucket. The line shows each available percentage, projects
weekly buckets, and shows reset times when available. Copilot supplies AI credits or legacy
premium requests for the current session. For account-wide Copilot usage, enable `quota`
in Copilot's `/statusline` picker.

### Context 🧠

`🧠 111k 11%` is the size of the context, which is what every message costs, followed by the
share of the window it fills. It turns **yellow past 200k tokens or 70%** and **red past
90%**: the moments to consider `/compact` or `/clear`. With a 1M-token window the percentage
alone would stay low long after messages have become expensive, so the token count comes
first.

`❄ 310k` appears when the prompt cache has gone cold, typically after a break: the next
message will resend those 310k tokens at full price. With a large context, that is a good
moment to `/clear` or `/compact` rather than carry on.

### Git 🌿

`🌿 main *9 ↑2` shows the branch, the number of changed files and the commits to push or
pull, all in grey, because that is the normal state of work. **Red** is reserved for what
blocks you: conflicts (`!2`), an operation left half-way (`REBASE`, `MERGE`, `PICK`,
`REVERT`, `BISECT`) and a deleted upstream. In a worktree its name follows the branch
(`🌳 hotfix`).

### Everything else

- **📁 project**, with the sub-folder if you are working inside one (`acme-web/src/…/api`)
  and `+N` for extra folders added to the session.
- **🤖 model · effort · advisor**, where the CLI supplies them. Claude Code's advisor
  (`advisor opus`) comes from `advisorModel` in its settings files. **⚡** marks fast mode
  in Claude Code and Codex.
- **👤 account**, always first: the part of your e-mail before the `@`, plus the profile folder when it is
  not the standard `.claude`. With several profiles open in different windows, this is how
  you tell whose budget you are spending.
- **🆕 v1.3.0**, at the end of the line, when a newer release is out. Claude Code adds the
  `/statusline-update` command (see [Updating](#updating)).

### Narrow terminals

The line adapts to the terminal width by **compressing every segment before dropping any**.
Each one has a few forms, from the full text to the most compact: the reset times and then
one of the two windows leave the budget, the advisor and then the effort leave the model,
long branch, session and folder names are cut with `…`. The least important segments
compress first, and a warning (red, yellow, ⚡, ❄) stays as long as its segment does.

Only when everything is at its most compact and the line still does not fit are segments
dropped, least important first; the budget is the last to go. Room freed by a drop goes back
to the most important segments, and a dropped segment that fits again in its compact form
returns.

```
🟢 5h 20%→40% (2h30m) · 7d 25%→51% (3d13h)     full
🟢 5h 20%→40% · 7d 25%→51%                     no reset times
🟢 7d 25%→51% (3d13h)                          only the window that decides the light
🟢 7d 25%→51%                                  most compact
```

## Install

### Windows

1. Download `statusline-for-claude-code-vX.Y.Z.zip` from the
   [latest release](https://github.com/hybrid2102/agents-statusline/releases/latest)
   and unzip it anywhere.
2. Double-click **`install.bat`**.
3. Restart Claude Code.

The installer:

- checks that Node.js 18 or later is available, and warns if git is not;
- copies `statusline.mjs` to `%USERPROFILE%\.claude`;
- sets the `statusLine` key in `settings.json`, **changing nothing else** (other settings,
  and options such as `padding`, are kept) after writing a timestamped backup;
- if several Claude Code profiles exist, asks which ones to configure;
- **never silently replaces a newer or hand-edited script** with an older package, so
  carrying an old copy of the zip to another machine does no harm;
- adds the `/statusline-update` command to each profile it configures;
- finishes with a test run on sample data, so you see the line before restarting.

Running it again is safe: it notices that everything is in place and changes nothing.

| Parameter | Effect |
| --- | --- |
| `-Provider Claude\|Codex\|Copilot\|Antigravity` | Choose the CLI to configure. Defaults to Claude. |
| `-ConfigDir <folder>` | Use this configuration directory, e.g. `"$HOME\.claude-work"` |
| `-ScriptDir <folder>` | Install the script somewhere other than `~\.claude` |
| `-Force` | Replace an installed script even if it is newer or was edited |
| `-NonInteractive` | Never prompt. Configure the default Claude profile and keep a newer script. |

Exit code `0` means success, `1` a missing prerequisite or a failed test run, and `2` a
configuration that could not be updated.

### macOS and Linux

With [PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/installing-powershell)
(`pwsh`) installed, the same installer works: unzip the release and run

```sh
sh install.sh
```

It takes the same parameters, e.g. `sh install.sh -ConfigDir ~/.claude-work`.

### Codex, Copilot and Antigravity

Pass `-Provider Codex`, `-Provider Copilot` or `-Provider Antigravity` to `install.bat` or
`install.sh`. Run the installer once per CLI. They can all point to the same `statusline.mjs`
in `~/.claude` or a shared directory chosen with `-ScriptDir`.

| CLI | Default configuration | Activation |
| --- | --- | --- |
| Codex CLI 0.171.0+ | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` | Enable **Custom status line** in `/experimental`, restart Codex, then use `/statusline` → **Choose a status line provider** → **Agent Statusline**. |
| GitHub Copilot CLI | `$COPILOT_HOME/settings.json` or `~/.copilot/settings.json` | Restart Copilot CLI. If you previously hid the `custom` item, enable it in `/statusline`. |
| Antigravity CLI | `~/.gemini/antigravity-cli/settings.json` | Restart `agy`. If you previously disabled the status line, run `/statusline enable`. |

For a manual setup, download the same script as shown below. In Copilot and Antigravity,
set `statusLine.type` to `command` and use `node "/absolute/path/statusline.mjs" --provider copilot`
or `node "/absolute/path/statusline.mjs" --provider antigravity` as `statusLine.command`
(on Windows in Antigravity, omit the quotes around the path: `node C:/Users/you/.claude/statusline.mjs --provider antigravity`).
In Codex, register it on the host running the connected app server and then select it in
the TUI.

```sh
codex mcp add agents-statusline -- node "/absolute/path/statusline.mjs" --codex-mcp
```

[Codex provider guide](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/skills/src/assets/samples/create-statusline/SKILL.md) · [Copilot CLI settings](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference) · [Antigravity CLI status line](https://antigravity.google/docs/cli/statusline/)

### Manual install

To set up Claude Code by hand, download the script into your Claude profile.

```sh
mkdir -p ~/.claude
curl -fsSLo ~/.claude/statusline.mjs \
  https://github.com/hybrid2102/agents-statusline/releases/latest/download/statusline.mjs
```

Then add this to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/statusline.mjs"
  }
}
```

For the `/statusline-update` command, save this as
`~/.claude/skills/statusline-update/SKILL.md`:

```markdown
---
name: statusline-update
description: Update the Claude Code status line to its latest release
disable-model-invocation: true
allowed-tools: Bash(node ~/.claude/statusline.mjs --update)
---

!`node ~/.claude/statusline.mjs --update`

Above is the report of the status line's self-update, followed by a check of each CLI's configuration. Tell the user in one or two sentences whether it was updated, and from which version to which. If it lists changes, summarize them in a few bullet points. Then report the configuration check: name the CLIs that are fine in one line, and list what was repaired and what the user still has to do. Run no other command.
```

### Several profiles

If you use separate Claude Code profiles (for example `~/.claude` for personal use and
`~/.claude-work` for work, selected with `CLAUDE_CONFIG_DIR`), the script is installed
**once** and every profile points to it, so an update is a single file.

On Windows, `claude-profile.bat` starts Claude Code on an alternative profile: double-click
it and type the name (`work` for `.claude-work`), or run `claude-profile.bat work`. It lists
the existing profiles and asks for confirmation before a mistyped name creates a new, empty
one.

### Orca

[Orca](https://github.com/stablyai/orca) reads the 5-hour and 7-day windows from the status
line to show your usage, and installs a status line of its own that prints nothing in the
terminal. It steps aside when you already have one, so this one takes its place without a
conflict. Inside an Orca terminal it passes the usage windows, session ID and active model
ID to Orca from a background process. Reports are spaced by 15 seconds per pane, with an
exception for the first usage report after a model-only update.
Outside Orca nothing changes. Nothing needs configuring; the line looks the same.

To switch an existing install from Orca's status line to this one, run the installer again,
or point `statusLine.command` in `settings.json` back at `statusline.mjs`.

For Codex, Copilot and Antigravity, configure the footer in the CLI you launch in the
Orca terminal. Orca's own account usage and lifecycle integrations run alongside it.
The custom footer for Codex is a Codex CLI feature. Orca's structured Codex pane uses
its own interface.

## Requirements

- **Node.js 18 or later.**
- **git** on the `PATH`, optional: without it only the branch segment disappears.
- **A terminal that renders emoji and ANSI colours**: Windows Terminal, iTerm2, most Linux
  terminals. The legacy Windows console host cannot draw emoji.

## Updating

When a new release is out, the line shows the version. In Claude Code, type
**`/statusline-update`** in Claude Code: the script downloads the release and checks it
against the release's `SHA256SUMS.txt` and its own version line. It then runs the new
version once on sample data, keeps the old one as `statusline.mjs.bak-<version>`, and
swaps it in. Claude tells you what changed. The new version shows from the next refresh,
with no restart.

The same works from any terminal:

```sh
node ~/.claude/statusline.mjs --update
```

Restart Codex after updating so it reloads the MCP server process.

### Checking every CLI

The update ends with a check of each CLI's configuration, which you can also run on its
own:

```sh
node ~/.claude/statusline.mjs --doctor            # check and repair
node ~/.claude/statusline.mjs --doctor --dry-run  # check only
```

It covers every Claude Code profile in your home folder (and its `/statusline-update`
command), Codex, Copilot and Antigravity. It repairs, after a timestamped backup, only the
status line command and the `/statusline-update` skill, and only where the command already
runs this script or one that no longer exists. Everything else is reported for you to act
on: a CLI not configured yet (run the installer), a status line turned off, the Codex
provider or feature, a command running a different `statusline.mjs`. If `skills/` is a link
into another repository, the report says where the rewritten skill lives.

The check for new releases runs at most **once a day**, in a background process, so the
line never waits for the network. To turn it off, set `STATUSLINE_NO_UPDATE_CHECK=1`, for
example in the `env` section of `settings.json`; `/statusline-update` keeps working.

Running `install.bat` from a newer release still works as well. Each release is listed in
the [changelog](CHANGELOG.md).

## Troubleshooting

**The line is empty.** Run the script by hand with a minimal input; it should print a line:

```sh
echo '{"model":{"display_name":"test"}}' | node ~/.claude/statusline.mjs
```

**A segment is missing or looks wrong.** Create an empty file named `statusline.debug` in
your profile folder (`~/.claude`). From the next refresh, each input Claude Code sends is
saved to `claude-statusline-input.json` in your temp folder (`%TEMP%` on Windows). Delete
`statusline.debug` when you are done. Attaching that file to an
[issue](https://github.com/hybrid2102/agents-statusline/issues/new/choose) is
the fastest way to get a fix; remove anything you would rather not publish first.

**The line shows `⚠ statusline: …`.** The script hit an error, but kept showing the folder
and model rather than disappearing. Please report the message.

## Privacy

The status line reads the client-supplied session state and `git status`. For Claude Code
it also reads the account name and advisor setting from the active profile. The daily
GitHub release check sends no session data. Inside [Orca](#orca), Claude Code's two usage
windows, session ID and model ID are sent to the local Orca process. See
[SECURITY.md](SECURITY.md) for details.

## Contributing

Issues and pull requests are welcome; [CONTRIBUTING.md](CONTRIBUTING.md) explains the
principles the line follows and how to run the tests.

## License

[MIT](LICENSE)
