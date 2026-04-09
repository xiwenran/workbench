# Vendored Baoyu Image Gen Notes

This directory is a local compatibility placeholder for the upstream `jimliu/baoyu-skills`
image generation path.

## Important Reality Check
- Publicly indexed skill documentation currently exposes `baoyu-image-gen`.
- Earlier product discussion referenced `baoyu-imagine` as the newer direction.
- Until the actual upstream files are vendored locally and verified, this workspace treats:
  - `baoyu-image-gen` as the public, documented command contract
  - `imagineRunner` as the product-facing abstraction name

## Expected Public Contract
The current runner integration assumes a command shape compatible with:

```bash
npx -y bun vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts \
  --promptfiles <prompt-file> \
  --image <output-file> \
  --json
```

## Current Status
- The command contract above is implemented in the local runner abstraction.
- The actual upstream script file is not yet vendored into this repo.
- This folder exists so future work can drop the real files in-place without changing
  the desktop app's runner preset structure.
