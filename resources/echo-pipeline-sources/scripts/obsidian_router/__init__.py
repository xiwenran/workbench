"""obsidian_router — Wave 1 schema, router contract, and LLM-backed routers.

Public surface:
  schema.py      — StandardSourceObject dataclass + enums
  route.py       — router logic (pure judgment, no API calls, no file writes)
  validate.py    — layer × shape matrix validation
  doubao_router.py — Doubao-backed router (requires ARK_API_KEY env var)
  claude_router.py — Claude-backed router (requires ANTHROPIC_API_KEY env var)
"""
