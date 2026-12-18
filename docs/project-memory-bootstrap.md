# Integrated project memory bootstrap

The adapter CLI's `bootstrap memory` command sets up Threadforge's fixed advisory project-instruction block and, for hosts with a managed project-MCP adapter, a project-scoped MCP entry. Host selection is explicit; the command does not auto-detect agents or copy project facts, task state, procedures, traces, or credentials.

Start with a non-mutating plan:

```powershell
npm.cmd --prefix adapters run adapter -- bootstrap memory plan `
  --project-root <absolute-project-root> `
  --hosts qoder,codex-cli `
  --command <threadforge-executable> `
  --arg mcp --arg serve --arg --project-root --arg <same-project-root>
```

After reviewing the target config paths, install or update:

```powershell
npm.cmd --prefix adapters run adapter -- bootstrap memory install `
  --project-root <absolute-project-root> `
  --hosts qoder,codex-cli `
  --command <threadforge-executable> `
  --arg mcp --arg serve --arg --project-root --arg <same-project-root>

npm.cmd --prefix adapters run adapter -- bootstrap memory update `
  --project-root <absolute-project-root> `
  --hosts qoder,codex-cli `
  --command <threadforge-executable> `
  --arg mcp --arg serve --arg --project-root --arg <same-project-root>
```

The executable args are restricted to the standard `mcp serve --project-root <same-root>` command. The manager adds its ownership marker, refuses unowned conflicts, and preserves unrelated settings. Existing per-host managers write their own configuration files independently; the combined operation is **not atomic**. If the instruction phase is incomplete, MCP setup is not attempted. If a later MCP write fails, the earlier successful instruction update remains; the command reports `status: partial`, returns exit code 1, and identifies each result. Uninstall attempts both selected managers and likewise reports partial failures. Review the receipt before retrying.

Hosts with instruction support but no managed project-MCP config can still install advisory guidance without MCP arguments:

```powershell
npm.cmd --prefix adapters run adapter -- bootstrap memory install `
  --project-root <absolute-project-root> `
  --hosts deepseek-harness,goose,cline
```

Those hosts are listed in `manual_mcp_or_portable_skill_fallback_hosts`; configure their documented MCP path manually or use an approved portable skill. The receipt does not claim that the host discovered the instruction, loaded MCP, retrieved context, or used memory. Install does not set up host-native mode prompts/commands/skills or task-plan gates.

The versioned receipts are [`threadforge.project-memory-bootstrap-plan.v1`](../schema/project-memory-bootstrap-plan-v1.schema.json) and [`threadforge.project-memory-bootstrap-result.v1`](../schema/project-memory-bootstrap-result-v1.schema.json). They always report `automatic_context_injection_enabled=false`, `context_retrieved=false`, `host_trust_changed=false`, `permissions_changed=false`, and `execution_authorized=false`. MCP availability is not tool authorization. Task/claim/handoff authority remains local and is not synchronized across clones.

See the separate [project instruction manager](instruction-bootstrap.md) and [project MCP manager](platform-bootstrap.md) for host-specific file paths and limitations.
