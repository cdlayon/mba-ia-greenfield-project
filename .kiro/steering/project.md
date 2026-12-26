---
inclusion: always
---

# StreamTube — project instructions (Kiro port of CLAUDE.md)

This repository's AI foundation was authored for Claude Code. For Kiro the same foundation is ported as follows (single source of truth stays in the original files — they are included here, not duplicated):

| Claude Code | Kiro equivalent |
|-------------|-----------------|
| `CLAUDE.md` (root) | this steering file (`inclusion: always`) |
| `nestjs-project/CLAUDE.md` | `.kiro/steering/nestjs-project.md` (`fileMatch: nestjs-project/**`) |
| `.claude/rules/*.md` (`paths:` frontmatter) | `.kiro/steering/rule-*.md` (`inclusion: fileMatch` with the same globs) |
| `.claude/skills/<name>/SKILL.md` | `.kiro/skills/<name>/SKILL.md` (Agent Skills standard; invoke with `/<name>`) |
| `.claude/agents/*.md` (read-only sub-agents) | `.kiro/agents/*.md` (`tools: ["read"]`) |
| `.mcp.json` (postgres) + context7 | `.kiro/settings/mcp.json` (postgres + context7) |
| `.claude/settings.json` UserPromptSubmit hook ("Identify and activate relevant skills") | `.kiro/hooks/activate-skills.json` |

Workflow (same as Claude Code): `/research` → `/plan-context` → `/plan-validate` ↔ `/plan-resolve` (until `status: clean`) → `/plan-build` → (`/plan-test-specs`) → `/implement`.

Wherever a skill says `AskUserQuestion`, ask the user in chat. Wherever it says "dispatch sub-agent X", invoke the Kiro custom agent with the same name from `.kiro/agents/`.

#[[file:CLAUDE.md]]
