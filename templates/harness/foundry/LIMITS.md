# Azure AI Foundry — documented, not wired

Last checked in September 2026, not since: Foundry Agent Service supported **Skills in preview**,
authored as `SKILL.md`, versioned per project, exposed as an MCP resource.
No native reading of `AGENTS.md` was found.

What transfers as-is: every mamori skill (`SKILL.md`, portable frontmatter).
What must be adapted: the contract — inject `AGENTS.md` as the agent's
instructions. What has no equivalent: the hook layer (guards, the wiki review rule,
session-age); rely on the platform's own policies and on the `gate` skill.

No `mamori init --harness foundry` yet: the first real Foundry project decides
the adapter's shape.
