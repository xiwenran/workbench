# Content Workbench State Spec

Date: 2026-04-02

## Why This Exists
- This document records the current state of the macOS personal content workbench so future AI sessions do not need to reconstruct product intent from code alone.
- The goal is continuity: preserve product direction, implementation boundaries, and unfinished edges while development continues incrementally.

## Product Intent
- Build a personal `macOS-only` content workbench inspired by `baoyu-skills`.
- The app should feel like a long-term editorial workstation, not a bag of utilities.
- Every piece of content is a project with durable on-disk artifacts.
- The UI direction is now explicitly a `three-column workbench`, not a hero-style dashboard:
  - left rail for navigation and project access
  - center for the active workflow step
  - right rail for preview and status
- The onboarding direction is now explicitly `ordinary-user first`:
  - hide engineering concepts from the main setup flow
  - use plain-language setup steps
  - let the app auto-detect local runtime dependencies whenever possible

## Architectural Decisions
- `packages/core` is the source of truth for workflow logic.
- The Electron main process should remain a bridge and native integration layer, not a place where workflow logic grows.
- The renderer must focus on workflow UX, previews, and configuration.
- The renderer should avoid large top-of-page marketing-like headers; structure should stay tool-like and operational.
- The project model is hybrid:
  - SQLite for fast indexing
  - project folders for transparency and direct access

## Current Visual Backend Strategy
- The visual backend now supports two paths:
  1. `Imagine Runner`
     - Intended to align with the upstream `baoyu-imagine` direction.
     - Current command compatibility is modeled against the publicly documented `baoyu-image-gen` contract.
     - Triggered through saved runner config.
     - Preferred over direct image-provider generation when enabled.
  2. `Image Provider`
     - Direct provider-backed generation through the internal image provider factory.
     - Used as fallback when the runner is disabled or unavailable.

## What Is Implemented
- Project creation and indexing
- Markdown/text/URL ingest
- Markdown normalization
- Translation workflow with provider abstraction
- HTML export
- Visual prompt creation
- Visual preview artifact creation
- Image generation artifact creation
- Runner abstraction for `baoyu-imagine`-style command execution
- Vendored `baoyu-image-gen` directory scaffold with stable local paths
- Vendored skill availability exposed through bootstrap state and desktop UI
- Vendored skill diagnostics include stub detection and layout completeness checks
- Local-checkout import support for both `baoyu-image-gen` and `baoyu-imagine` assets into `vendor/baoyu-skills`
- Desktop settings UI entry point for importing a local `baoyu-skills` checkout and refreshing vendored status
- A real upstream checkout has already been imported into the local vendor tree for both `baoyu-image-gen` and `baoyu-imagine`
- Vendored import now copies the full `scripts/` subtree, including `types.ts` and provider modules
- A real CLI smoke test now works locally via `node --import tsx .../baoyu-imagine/scripts/main.ts --help`
- The desktop app now exposes an Imagine Runner smoke test via settings so runtime and vendored wiring can be validated before provider setup
- Image provider settings now support both OpenAI-style and Google Gemini-style image backends
- Runner execution now injects provider settings into upstream-compatible env vars so `baoyu-imagine` can use app-managed credentials and model settings
- Onboarding/runtime checks now accept Node as a valid runner runtime when Bun is unavailable
- The settings UI can now issue a direct test-image generation run using the saved image-provider configuration

## What Is Not Yet Complete
- The repository still began from a compatibility placeholder, but the current working tree now contains imported upstream files for both `baoyu-image-gen` and `baoyu-imagine`.
- The command contract for the real upstream `baoyu-imagine` tool has not been validated in a live local environment.
- A help/smoke invocation works, but full image generation with real provider credentials and EXTEND/env configuration is still not validated end-to-end.
- Secrets are not stored in macOS Keychain yet.

## Guardrails For Future Work
- Do not collapse project artifacts into opaque database-only storage.
- Do not hardwire UI logic directly to upstream script details.
- Keep the runner abstraction stable so a real vendored upstream tool can replace the placeholder path cleanly.
- Do not remove the fallback image provider path until the runner path is proven reliable in practice.
