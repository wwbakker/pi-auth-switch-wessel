# pi-auth-profiles

Save and switch between named credential profiles in [pi](https://github.com/badlogic/pi-mono) without leaving your session — and have each directory remember the profile you last used there.

## Install

```bash
pi install npm:pi-auth-profiles
```

Or for a single run:

```bash
pi -e npm:pi-auth-profiles
```

## Usage

### Save the current credentials as a profile

```
/auth-save work
```

Copies `~/.pi/agent/auth.json` → `~/.pi/agent/auth.json.work`.

### Switch to a saved profile

```
/auth-switch personal
/auth-switch personal --once   # switch, but do not remember it for this directory
/auth-switch                   # interactive picker
```

Copies the selected profile back to `auth.json`, refreshes pi's credential/model state in-memory, and remembers the choice for the current directory. Your session context, ACM state, and conversation history are completely unaffected — no restart needed.

### Set the default profile

```
/auth-default personal
/auth-default            # show it, or pick one interactively
/auth-default --clear
```

The default is used in every directory that has no profile of its own.

### Forget the profile for this directory

```
/auth-forget
```

The directory falls back to the default again.

### List saved profiles

```
/auth-list
```

Shows every profile with its providers, which one is active, which is the default, what this directory resolves to, and all directory mappings.

### Delete a profile

```
/auth-delete work
```

Removes the profile file after confirmation, plus any default, directory mapping, or model memory that pointed at it.

## Per-directory profiles

```
/auth-default personal          # everything uses "personal" …
cd ~/work/project && pi
/auth-switch work               # … except here
```

From then on, starting pi in `~/work/project` (or any subdirectory) switches to `work` before your first prompt; starting it anywhere else uses `personal`. The switch happens in the `session_start` handler, which pi awaits, so credentials are in place before the session accepts input.

Resolution order for a directory:

1. an exact mapping for that directory,
2. the nearest mapped ancestor directory,
3. the default profile,
4. otherwise: leave the current credentials alone.

The extension also remembers which model you were using under each profile and restores it when switching back and when starting a *fresh* session, provided the model is still in the catalog. Resumed and forked sessions keep the model stored in the session file — the remembered model never overrides it; you only get a warning when that model's provider has no credentials under the profile now in effect.

## How it works

```
~/.pi/agent/
├── auth.json              ← active credentials (what pi reads)
├── auth.json.work         ← saved profile
├── auth.json.personal     ← saved profile
├── .auth-profile          ← name of the profile currently in auth.json
├── auth-profiles.json     ← default, directory mappings, model memory
└── ...
```

Profiles are full copies of `auth.json`. Switching writes the profile over `auth.json` (via a temp file + atomic rename) and then calls `ctx.modelRegistry.refresh({ allowNetwork: false })`.

pi's `AuthStorage` re-reads `auth.json` by itself whenever the file revision changes, so no explicit `reload()` exists (or is needed) any more. What does need the nudge is the composed provider/availability snapshot, which `ModelRegistry.refresh()` rebuilds.

- **Same provider, different accounts** (e.g., two Anthropic subscriptions): seamless switch, session continues.
- **Different providers** (e.g., Anthropic → OpenAI): auth switches, the remembered model for that profile is restored if possible, and otherwise you get a warning to pick a model with `/model`.

`auth-profiles.json` lives in the agent directory, never in the project, so a repository you clone cannot nominate which credentials pi should use. Directory keys are stored as real paths (symlinks resolved), which is how pi reports `ctx.cwd`.

The agent directory is resolved the same way pi resolves it: `PI_CODING_AGENT_DIR` if set, otherwise `~/.pi/agent`.

## Notes

- `auth.json` is global to your machine. Two pi sessions open in different directories share it, so the one that starts (or switches) last wins. The extension only rewrites the file when the wanted profile differs from the one currently in it.
- Profile files and `auth-profiles.json` are stored with mode `0600` (owner read/write only)
- Tab completion works on `/auth-switch`, `/auth-default`, and `/auth-delete`
- OAuth tokens in saved profiles may expire — pi handles refresh automatically on next use
- Requires pi ≥ 0.84 (`@earendil-works/pi-coding-agent`)

## Development

```bash
npm install
npm test          # vitest
npm run typecheck # tsc --noEmit
```
