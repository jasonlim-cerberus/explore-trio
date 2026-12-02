<p align="center"><img src="assets/logo.svg" width="120" alt="Trio logo"></p>

# Trio and Quad

One macOS window that runs several coding agents side by side and sends the same prompt to all of them.

- **Trio**: Claude Code, Codex and Antigravity in three panes.
- **Quad**: the same three, plus four more panes for private open models (Kimi, DeepSeek, Inkling, GLM). These four run on [Tinfoil](https://tinfoil.sh) inside a trusted execution environment (TEE), a sealed enclave built so that the company hosting the model cannot read your prompts or the answers. The extra panes start hidden and each one starts its model only when you show it.

Both are the same app. Quad is a mode of Trio, and a Trio window can be turned into a Quad window without losing its conversations.

![Trio: Claude Code, Codex and Antigravity side by side under one prompt bar](assets/screenshots/trio-dark.png)

Quad, with all seven panes showing in the grid layout:

![Quad: the three agents on top and four private Tinfoil TEE models below](assets/screenshots/quad-grid.png)

Light theme:

![Trio in the light theme](assets/screenshots/trio-light.png)

The screenshots were taken in the app's dry-run mode, so each pane shows a placeholder line where the live agent would be.

## What it does

- A real text box at the top (or bottom) of the window. Type once, press Enter, and the prompt goes to every selected agent.
- Each agent runs in its own terminal pane (xterm.js + node-pty), so you can also click into a pane and use the agent directly.
- Hide, show, reorder and resize panes. Vertical and horizontal splits; Quad adds grid and hybrid splits.
- Save and load the conversation IDs of a window as a short text block, so you can close a window and resume the same conversations later.
- Attach images and files by paste, drag and drop, or the Attach button.
- `{model}` in a prompt becomes the name of each agent. `{ids}` becomes the session IDs of the window.
- Light and dark themes. Name a window with Cmd+T.

## Requirements

- macOS
- Node.js and npm
- Python 3 (for the launcher script)
- The agent CLIs you want to use, on your `PATH`: `claude`, `codex`, `agy`
- Quad only: a Tinfoil account, and a launcher on your `PATH` named `foil` that accepts `-m kimi`, `-m deepseek`, `-m inkling` or `-m glm` and starts a coding agent on that model through Tinfoil's TEE endpoint. This launcher is not part of this repository.

## Install

```sh
git clone https://github.com/notrichardren/trio.git
cd trio
npm install
```

## Run

```sh
./trio                 # Trio window in the current directory
./quad                 # Quad window
./trio -d ~/code/app   # choose the working directory
./trio "fix the tests" # start with a first prompt
./trio --resume-latest # resume the conversations saved last
./trio --help          # every option
```

`trio` and `quad` are symlinks to `trio_cli.py`. Put them on your `PATH` if you like.

## Global shortcuts: Option+T and Option+Q

With [Hammerspoon](https://www.hammerspoon.org) you can open a window from anywhere on the Mac:

| Keys | Action |
|---|---|
| Option+T | New Trio window |
| Option+Q | New Quad window |

Copy [`hammerspoon/trio.lua`](hammerspoon/trio.lua) into `~/.hammerspoon/init.lua`, set `TRIO_DIR` in it to where you cloned this repository, and reload Hammerspoon.

## Warning: the agents run with permission prompts turned off

Trio starts the agents with these flags:

- Claude Code: `--permission-mode auto`
- Codex: `--yolo`
- Antigravity: `--dangerously-skip-permissions`

It also marks the working directory as trusted in each agent's config file, so that no trust prompt blocks the first message. Use it only in directories where you accept that. The flags are set in `app/main.cjs`.

## Settings

Environment variables:

| Variable | Meaning | Default |
|---|---|---|
| `TRIO_STATE_DIR` | Where layout, saved session IDs and attachments are kept | `~/.trio` |
| `TRIO_CLAUDE_BIN` | Claude Code command | `claude` |
| `TRIO_CODEX_BIN` | Codex command | `codex` |
| `TRIO_AGY_BIN` | Antigravity command | `agy` |
| `TRIO_FOIL_BIN` | Launcher for Quad's open-model panes | `foil` |

`--account work` and `--account alt` run Claude Code with `CLAUDE_CONFIG_DIR` set to `~/.claude-work` or `~/.claude-alt`, for people who keep more than one Claude Code login.

## Shortcuts inside a window

| Keys | Action |
|---|---|
| Enter | Send to the selected agents |
| Shift+Enter or Option+Enter | New line |
| Option+Shift+Enter | Send now, ahead of queued messages |
| Cmd+1 / 2 / 3 | Focus an agent pane |
| Cmd+L | Focus the prompt bar |
| Cmd+Shift+1 / 2 / 3 | Hide or show a pane |
| Cmd+D | Change the split |
| Cmd+S / Cmd+O | Save or load conversation IDs |
| Cmd+R | Reload the window, same conversations |
| Cmd+Shift+R | New window, new conversations |
| Cmd+Option+Q | Turn a Trio window into a Quad window |
| Cmd+Shift+T | Light or dark theme |
| Cmd+T | Name the window |

## Layout of the code

- `app/main.cjs`: the Electron main process. Starts the agents, tracks their session IDs, saves state.
- `app/preload.cjs`: the bridge between the window and the main process.
- `renderer/`: the window itself (prompt bar, panes, styles).
- `trio_cli.py`: the command line launcher.
- `hammerspoon/trio.lua`: the Option+T and Option+Q global shortcuts.
- `assets/`: logo and screenshots.
