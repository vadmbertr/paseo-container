# paseo-container

Run OpenCode (Alan and Mistral) and Mistral Vibe from one
terminal. [paseo-tui](https://github.com/vadmbertr/paseo-tui) connects to
[Paseo](https://paseo.sh) inside the container (Docker locally or Apptainer on
HPC). The agents see the same project mounts and share a XERJ search index, and
[paseo-ecologits](https://github.com/vadmbertr/paseo-ecologits) estimates their
environmental footprint.

## Start the container

With Docker or Apptainer available, copy the example files from this checkout.

```bash
cp dirs.example.txt dirs.txt
cp secrets.example.env secrets.env
chmod 600 secrets.env
```

In `dirs.txt`, map your project directory to `/workspace`, for example
`/home/you/projects:/workspace:rw`. Use absolute host paths and add `:ro` for
read-only mounts. Under Docker, the container runs agents as UID 1000, so that
user needs write access wherever you want agents to edit files. Under
Apptainer, the container runs as your host user directly.

In `secrets.env`, replace `PASEO_PASSWORD=replace_me` with your own password.
Add the provider keys you use and remove unused placeholders.

### Local (Docker)

Build the image, initialize the persistent home and search volume, and open the TUI:

```bash
./build.sh build
./pc init
./pc
```

On an amd64 Docker host, you can use `./build.sh sync` in place of
`./build.sh build` to pull the image published by the repository's
[build workflow](.github/workflows/image.yml).

### HPC (Apptainer)

On an amd64 host with Apptainer (and no Docker), pull the published GHCR image
into `paseo-box.sif`, initialize directories, and open the TUI:

```bash
./build.sh sync
./pc init
./pc
```

`build.sh` stores Apptainer temporary and cache files under `home/.apptainer`
unless `APPTAINER_TMPDIR` or `APPTAINER_CACHEDIR` is already set. Override the
target image path with `PC_SIF` or the OCI image with `PASEO_BOX_IMAGE`.

If your `home/` directory sits on a network filesystem that does not
suit XERJ's database files, set `PC_XERJ_DIR` to a persistent local or scratch
directory to bind into `/home/paseo/.local/share/xerj`. NVIDIA GPUs are enabled
automatically with `--nv` when `/proc/driver/nvidia/gpus` is present (set
`PC_GPU=0` to disable, or `PC_GPU=1` to force). Do not run two active daemons
at the same time against the same shared `home/` from different nodes.

### Native (without a container, e.g. HPC frontends with Nix)

On Linux hosts where neither Docker nor Apptainer can run (for example a
workflow frontend with `unprivileged_userns_clone=0` and no setuid starter),
opt into native user-space mode explicitly with `PC_RUNTIME=native`:

```bash
export PC_RUNTIME=native
export PC_NATIVE_PREFIX="/scratch/$USER/paseo-native"
export PC_HOME="/scratch/$USER/paseo-home"
export PC_XERJ_DIR="/scratch/$USER/paseo-xerj"
export PC_RUNTIME_DIR="/scratch/$USER/paseo-run"
export TMPDIR="/scratch/$USER/tmp"
mkdir -p "$TMPDIR" && chmod 700 "$TMPDIR"

./build.sh sync
./pc init
./pc
```

`build.sh sync` uses Nix (if `/applis/site/nix.sh` or `nix` is available) to
install only the missing host tools (`nodejs_22`, `gh`, `ripgrep`, `zsh`) into
a dedicated Nix profile from a pinned `nixpkgs` revision, then installs Paseo,
OpenCode, Bun, `uv`, Mistral Vibe, XERJ, `paseo-ecologits`, and `paseo-tui`
into `PC_NATIVE_PREFIX` (default `./native`). It never edits `~/.bashrc` or
`~/.profile`.

Important native-mode trade-offs:

- **No container boundary:** Agents run directly as your host user with normal
  host filesystem access; `:ro` flags in `dirs.txt` are not enforced, and there
  are no cgroup/memory or PID-namespace limits. Use native mode only on
  single-user-trust hosts, keep `PASEO_PASSWORD` set, and never bind `0.0.0.0`.
- **Local storage and logout persistence:** On frontends where `systemd-logind`
  has `Linger=no`, `/run/user/$UID` is removed on SSH logout—keep
  `PC_RUNTIME_DIR`, `PC_HOME`, `PC_XERJ_DIR`, `PC_NATIVE_PREFIX`, and `TMPDIR`
  on persistent local scratch (such as `/scratch/$USER/...`, mode `0700`) so
  daemon PID/logs, SQLite state, and sockets stay off NFS and survive logout.
  Because `/scratch` is unbacked, keep project code and data on persistent
  storage (`/summer`, `/bettik`) and back up credentials if needed.
- **Isolated `HOME`:** Native mode sets `HOME="$PC_HOME"` so host dotfiles stay
  untouched. This also hides host `~/.ssh`, so Git over HTTPS uses `GH_TOKEN`
  from `secrets.env`. Native `zsh` does not include the container's
  `/etc/zsh/zshrc` Oh My Zsh setup. Keep each `PC_HOME` dedicated to one
  runtime (do not alternate container and native against the same `PC_HOME`).

### Sign in and open a project

While the container is running, use `./pc login vibe` to set up Mistral Vibe or
`./pc login opencode` to sign in to Mistral Studio on OpenCode.
To use API keys from `secrets.env` without mixing quotas, set `ALAN_API_KEY`,
`MISTRAL_VIBE_API_KEY` (written only to Vibe), and `MISTRAL_STUDIO_API_KEY`
(imported only into OpenCode). Do not set a global `MISTRAL_API_KEY` when using
separate Mistral keys or Vibe OIDC sign-in.

Vibe's online account catalog loads asynchronously, so a `vibe-acp` probe can
answer before it lands and list only Vibe's built-in models. The box pins the
Vibe models it routes to as `[[models]]` presets in the
[seeded Vibe config](config/vibe/config.toml) so they are listed immediately.
They reuse your Vibe sign-in and do not grant access to models your Mistral
account cannot run. When changing the routed models, update
[routes.json](config/paseo/routes.json) and the presets together.

In the TUI, the input box stays focused so you can type right away. Press
**Enter** to send (**ctrl+j** or **Alt+Enter** adds a new line). If you send a
message while a turn is still running, it waits in a queue and runs when the
turn finishes. Press **Esc** twice to stop a running turn and return queued
messages to your input box.

Press **ctrl+p** (**ctrl+k**) to open the command palette, or type `/` in the
input box to browse commands. Use `/new` (**ctrl+x n**) to start an
`Orchestrator` session with the default model and reasoning level, `/sessions`
(**ctrl+x l**) to switch sessions, and **ctrl+tab** to cycle open tabs. Use
`/agents` (**ctrl+x a** or **Shift+Tab**) to switch between `Orchestrator`,
`Build`, and `Plan`, `/models` (**ctrl+x m**, or **F2** for recent models) to
switch models, `/variants` (**ctrl+t**) to change reasoning effort, and
`/permissions` (**ctrl+x p**) to switch between `Ask` and `Full access` or
review pending requests.

Use `/cd [path]` to change the working directory, `/compact` (**ctrl+x c**) to
summarize the conversation in place, and `/btw <question>` to ask a side
question from the current conversation without interrupting or adding to it.
`/terminal` (**ctrl+x t**) opens or closes the right-hand shell (pressing
**ctrl+d** inside the shell closes it automatically), **ctrl+x b** shows or
hides the workspace list, and **ctrl+x ↓** (**ctrl+x d**) opens the bottom
panel for subagents, `!` shell commands, and terminals.

Drag any vertical line between panels with the mouse to resize them. To choose
the terminal shell, launch with `PASEO_TUI_TERMINAL_SHELL=bash ./pc`. Use
`./pc --theme gruvbox-dark` (or `/themes` inside the TUI) to change themes, and
`./pc --opaque` to fill the theme background instead of keeping terminal
transparency.

### Set up GitHub access

Set `GH_EXPECTED_LOGIN` to your GitHub login and `GH_TOKEN` to a token from
that account. Set the `GIT_AUTHOR_*` and `GIT_COMMITTER_*` values for commit
attribution. After creating the container with those settings, open
`./pc shell` and run `gh api --hostname github.com user --jq .login`. Paseo
agents check that the authenticated account matches before using `gh`.

## Choose how agents run

paseo-tui's `/new` command and the `pc-orchestrator` profile start with the
`router` provider and the `orchestrator` agent. By default,
the router runs in `full-access` permissions on writable mounts; use `/permissions`
to switch to `ask`, or **Shift+Tab** / `/agents` to switch between `Orchestrator`,
`Build`, and `Plan`. To pick a harness directly instead of the router, choose **New session with
options…** from the command palette (**ctrl+p**); the dialog preselects that
harness's full-access `Orchestrator` agent and its configured model and
reasoning level.

The router tries the orchestrator candidates in
[routes.json](config/paseo/routes.json) in order and records cooldowns for
providers and quota pools. If the active model fails mid-turn, the router
tries another candidate and passes along a summary of the conversation and
any work already attempted. With `ALAN_API_KEY` set, it can send that context
to a free Alan model for summarization. It can also assemble the handover
locally if Alan is unavailable. Use `/compact` to summarize a session on
demand and `/models` to switch models. Both keep you in the same TUI tab.

From `./pc shell`, use `paseo-router status` to see cooldowns,
`paseo-router doctor` to check routes against the provider catalogs, and
`paseo-router reset [target]` to clear cooldowns. Run
`paseo-router compact <agentId>` to compact a specific session from the shell.

### Delegate by role

The orchestrator handles small changes directly when that is simpler and
delegates substantial or independent work through Paseo on its own. It
respects any approval you require before implementation.

From a Paseo-managed agent,
`paseo-role explorer --mode plan < task.txt` starts a child for code
discovery. Use `fixer-scoped --mode build` for a bounded change with a
focused check, or `fixer --mode build` for broader implementation. For a
second opinion, the route table also lists council seats such as
`council/balanced/mistral`.

`paseo-role` selects a model from the role's candidate list and returns
the child agent ID. A parent running the `Plan` agent can only launch planning children.
If a launch result is unclear, inspect the Paseo session before submitting
the task again. See the [orchestrator instructions](config/paseo/orchestrator.md)
for how roles and permissions fit together. Rebuild and recreate the
container after editing the route table.

## Search project files

Run `./pc index /workspace/my-project` to index or refresh a project. With no
path, `./pc index` indexes all of `/workspace`. To index at startup, set
`PC_XERJ_INDEX=1` when you create the container. Ask the agent to call
`xerj_map` before searching an unfamiliar index and to check results against
the working tree.

## Read emissions estimates

Run `/emissions` in `paseo-tui` to open the EcoLogits report from the
[paseo-ecologits](https://github.com/vadmbertr/paseo-ecologits) plugin. It shows
climate (`gCO2e`), electricity (`Wh`/`kWh`), and freshwater (`mL`/`L`)
estimates by model over the last 24 hours, 7 days, and 30
days. The bounds come from model and hosting assumptions, and coverage depends
on the usage data each harness reports. You can backfill past OpenCode requests
with `paseo-ecologits-backfill`. See the
[paseo-ecologits documentation](https://github.com/vadmbertr/paseo-ecologits)
for details.

## Stop or update the container

Closing the TUI leaves Paseo running. Use `./pc stop` to stop it,
`./pc status` to check its health, and `./pc logs` to follow its logs.
`./pc --help` lists the remaining commands and environment settings.

After rebuilding or syncing the image, or changing the mount or credential
files, restart the container so it picks up the changes. The project mounts,
`home/`, and XERJ data persist.

```bash
# Docker
./pc stop && docker rm "${PC_NAME:-paseo}" && ./pc

# Apptainer
./build.sh sync && ./pc restart && ./pc
```

The [Dockerfile](Dockerfile) pins Paseo and installs the latest stable `paseo-tui` release.
Use `--build-arg PASEO_TUI_VERSION=v0.1.3` to select an exact release, or
`docker build --no-cache -t paseo-box:local .` to refresh a cached local build.
