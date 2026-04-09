# Baoyu Imagine Integration Plan

Date: 2026-04-02

## Goal
- Move the visual backend closer to the upstream `baoyu-skills` architecture by supporting a real `baoyu-imagine` command execution path.

## Completed
- Added `imagineRunner` config to persisted settings.
- Added runner types and a `baoyu-imagine` runner abstraction.
- Added runtime shell-command execution support.
- Updated `WorkbenchService` so runner mode is preferred when enabled.
- Added a vendored preset helper that targets the public `baoyu-image-gen` CLI contract.
- Added a local vendored `baoyu-image-gen` scaffold with stable `SKILL.md` and `scripts/main.ts` paths.
- Added vendored skill status reporting so the app can tell whether the local script path is only a stub or actually present.
- Expanded vendored status reporting to include `isStub` and directory completeness for `scripts`, `prompts`, and `references`.
- Added a local-checkout importer that copies `baoyu-image-gen` files from a user-provided `baoyu-skills` path into the vendored workspace.
- Expanded the importer to support both `baoyu-image-gen` and `baoyu-imagine`.
- Wired the importer into Electron IPC and the desktop settings UI so the user can trigger vendoring without touching the filesystem manually.
- Cloned the public upstream repo to `/tmp/baoyu-skills-upstream` and imported both vendored skills into the local workspace.
- Confirmed vendored status for both imported skills reports `isStub = false`.
- Switched the default desktop runner preset path to `vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts`.
- Upgraded vendored import to copy the full `scripts/` tree so the runtime dependencies of `baoyu-imagine` are present locally.
- Verified a real local CLI smoke run succeeds with `node --import tsx .../baoyu-imagine/scripts/main.ts --help`.
- Switched the default desktop runner runtime to `node --import tsx`, because local `bun` is not installed on this machine.
- Added an app-level Imagine Runner smoke test so the current saved runner config can be validated from the settings UI.
- Added `google-images` provider support in the app and direct Gemini image request handling.
- Added env mapping from app image-provider settings into upstream `baoyu-imagine` runtime variables.
- Relaxed onboarding/runtime assumptions so Node is sufficient when Bun is not installed.
- Added a settings-level test-image generation path so saved provider configuration can be validated without first creating a full project flow.
- Added tests for:
  - runner command generation
  - settings persistence
  - service preference for runner mode
  - vendored entry status detection
  - local-checkout import into the vendored workspace
  - dual-skill vendored bootstrap state
  - preferred runner preset for `baoyu-imagine`

## Remaining
- Test the actual command against that imported local checkout.
 - Validate a real image-generation run with a configured provider and required env/EXTEND settings.
- Adjust output parsing only after the real upstream command shape is verified.

## Risks
- The current local runner contract is a best-effort abstraction and may not exactly match the real upstream CLI shape.
- Upstream may rely on surrounding repo context, env vars, or prompt/reference files not yet vendored.
- A shell-command path is inherently more brittle than direct provider calls, so the fallback path must stay intact for now.
