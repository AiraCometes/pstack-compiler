# pstack-compiler

Compiles upstream pstack Markdown playbooks into deterministic, statically linked playbooks and exposes them to T3 Code agents through an MCP controller.

## Components

- `src/parser/markdown.ts` — upstream Markdown scanner (frontmatter, headings, numbered/bullet steps, code-fence exclusion, SHA-256, git HEAD)
- `src/compiler/extract.ts` — agent extraction with scanner hydration plus deterministic guide-aware fallback
- `src/compiler/verify.ts` — Fail-Closed IR verification
- `src/codegen/emit.ts` — static-linking codegen for compiled playbooks and manifest
- `src/runtime/engine.ts` — shared boundary, envelope, shell gate, retry, and state helpers
- `src/mcp/controller.ts` — deterministic step-state machine used by T3 UI chats
- `src/mcp/server.ts` — stdio MCP server exposing `pstack_list_playbooks`, `pstack_start`, `pstack_submit`, `pstack_status`
- `src/runtime/t3-adapter.ts` — T3 Workflow adapter (optional legacy host)
- `src/cli.ts` — `sync`, `compile`, `dry-run`, `run`, `update-t3pstack`

## Local setup for T3 Code chat

1. Compile playbooks into the MCP data directory:

```sh
bun src/cli.ts compile --upstream <t3-pstack-plugin-dir> --out <compiled-dir>
```

2. Register the MCP server with T3 Code so all harnesses (Claude Code, Codex, Antigravity, Pi) receive the same tools:

- command: `node` (or an absolute Node/Bun executable)
- args: `<path-to-repo>/src/mcp/server.ts`
- env: `PSTACK_COMPILED_DIR=<compiled-dir>` (suggested: `~/.local/share/pstack-compiler/compiled`)
- optional env: `PSTACK_STATE_ROOT=<persistent-state-dir>`

3. In a T3 UI chat using `poteto-mode`:

- `poteto-mode` selects the playbook (LLM routing is allowed).
- After selecting, the agent must call `pstack_start(playbook, task, cwd)` instead of executing the playbook manually.
- Execute only the returned step, then call `pstack_submit(runId, envelope)`.
- The controller reveals the next step only after validation, and enforces Git boundary locks/reverts, shell gates, SKIP validation, retries, transition limits, and pinned compiled-playbook snapshots.

### Important handoff boundary

The MCP server deterministically controls everything after `pstack_start` is called. Whether the chat agent calls `pstack_start` instead of executing a selected playbook manually depends on the agent following the MCP tool description/instructions (or a T3/t3-pstack system instruction that mandates it). Without that handoff, chat execution is not under deterministic control.

### Updating t3-pstack while keeping the handoff instruction

Do not edit installed `poteto-mode/SKILL.md` copies: the t3-pstack installer overwrites them on update. Instead run:

```sh
bun src/cli.ts update-t3pstack
```

This command keeps a local mirror of `chhoumann/t3-pstack`, syncs it to upstream, injects a marked block into the mirror's `poteto-mode/SKILL.md` (idempotent, removed/reinserted on every update), ensures every T3 Codex provider instance has `-c plugins.t3-pstack@t3-pstack.enabled=true` in its launch arguments (or in a `T3CODE_CODEX_LAUNCH_ARGS` environment override), and runs the upstream t3-pstack installer with `--source <mirror>`. All harnesses therefore receive the patched skill with consistent installer digests. Use `--no-install` to only refresh and patch the local mirror. After the installer runs, `update-t3pstack` also sets `[plugins."t3-pstack@t3-pstack"] enabled = true` in each detected Codex `config.toml`. This keeps the plugin active for provider instances such as Magpie's `magpie-codex`, which regenerates `config.launchArgs` and removes custom flags on restart. If T3 Code is running while this command edits `settings.json`, restart T3 Code afterward; if the UI or Magpie drops the Codex launch-args field, the Codex config setting still keeps the plugin enabled.

For a local mirror source, the installer writes the plugin from the patched mirror rather than from the unmodified upstream checkout, so Claude Code, Codex, Antigravity, and other detected homes stay aligned.

## MCP tools

- `pstack_list_playbooks` — list compiled playbook ids and trigger descriptions
- `pstack_start` — create a run pinned to the compiled playbook snapshot and return only the first step
- `pstack_submit` — validate the current step envelope, run boundary/shell gates, persist the artifact, and return the next step or final result
- `pstack_status` — inspect the current step or final result

## Verification

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```
