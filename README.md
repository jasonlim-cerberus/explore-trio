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

## Trio on Linux

The Linux launcher opens three interactive terminals in a tmux session with a shared prompt underneath. It works over SSH. It requires Python 3.9+, tmux 3.2+, and the `claude`, `codex`, and `agy` executables on your PATH.

From a private terminal, sign in to each service with the same Google identity. In Claude's browser flow choose your Claude subscription. For Codex, follow the ChatGPT device sign-in link. Antigravity starts its own sign-in flow inside the CLI. Finish that flow and exit the CLI before starting the workspace. Each service manages its own plan and usage limits.

```sh
./trio --login claude
./trio --login codex
./trio --login agy
./trio -d ~/your-project
```

For Codex API-key login in the hosted workspace, choose **5** in the private SSH login menu and enter the key at the hidden prompt. This saves the key in the shared Trio Codex profile. Option **3** selects ChatGPT sign-in.

Claude and Codex store their Trio profiles under `~/.trio/profiles/`. Antigravity uses its native user profile. New sessions open with the shared prompt selected after the three CLIs show their text inputs. Type a message and press Enter to send it to all three. If a provider requires sign-in or a first-run decision, complete it in that pane. The shared composer holds delivery while a selected provider is starting.

| In the shared prompt | Action |
| --- | --- |
| `:to codex agy` | Send subsequent messages to those two panes |
| `:to all` | Restore all three recipients |
| `:vary <question>` | Send a different starting point to each selected provider for one question. See [the research note](PERSONA-DIVERSITY.md). |
| `:multi` | Compose multiple lines, ending with a period on its own line |
| `:quit` | Close this workspace and its agents |

Click a pane to use that agent directly. With the keyboard, press Ctrl+B and then an arrow to move between panes. Ctrl+B followed by D detaches and leaves the agents running. The launcher prints the exact command for reattaching. Use `./trio --detach` to start a workspace in the background.

### Shared SSH workspace on this VM

Run `ssh -t trio-access@HOST`, using the VM's reachable SSH hostname or address for `HOST`. Enter the shared account password. Choose **1** to open or rejoin the workspace, or **2–4** for a provider's sign-in flow. All connections to this account share the same live terminal, project directory, and provider logins. Use Ctrl+B followed by D to detach, then Q to disconnect. SSH, the browser socket, and the Trio workspace service start at boot. Project files and saved profiles survive a reboot. The service creates a fresh shared terminal and checks every 15 seconds for a missing session. Detaching keeps existing agent processes running. Using `:quit` closes those processes and the service then starts a fresh workspace. Check the supervisor with `systemctl status trio-workspace`.

The host owner can read the generated password in `~/.config/trio/access-password` as `opc`. To rotate the password, use `sudo passwd trio-access` and update the owner's saved copy. The SSH account launches `/opt/trio/bin/trio-connect` and works in `/home/trio-access/workspace`.

### Browser access on this VM

Open [Explore Trio](https://explore-trio.vercel.app/), and enter the workspace password. The Vercel function connects to the VM through an HTTPS proxy that requires a client certificate. For direct access over SSH, see the [Vercel and VM setup](web/README.md).

The macOS interface and Quad mode are described below.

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
