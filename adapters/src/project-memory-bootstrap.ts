import {
  projectBootstrapMcpTargets,
  runProjectBootstrapMcp,
  type ProjectBootstrapMcpHost,
  type ProjectBootstrapAction,
} from './project-bootstrap.ts';
import {
  parseProjectInstructionHosts,
  projectInstructionTargets,
  runProjectInstructionBootstrap,
  type ProjectInstructionAction,
  type ProjectInstructionHost,
} from './project-instructions.ts';

export type ProjectMemoryBootstrapAction = 'plan' | ProjectBootstrapAction;

type HostResult = {
  host: ProjectInstructionHost;
  instruction_path: string;
  instruction_result: string;
  mcp_path: string | null;
  mcp_result: string;
};

/** Parse the instruction manager's host list into the statically supported set. */
export function parseProjectMemoryBootstrapHosts(value: string): ProjectInstructionHost[] {
  return parseProjectInstructionHosts(value) as ProjectInstructionHost[];
}

/** Returns hosts with a Threadforge-managed project MCP configuration. */
export function projectMemoryBootstrapMcpHosts(hosts: ProjectInstructionHost[]): ProjectBootstrapMcpHost[] {
  return hosts.filter((host): host is ProjectBootstrapMcpHost => Object.hasOwn(projectBootstrapMcpTargets, host));
}

/**
 * Configure advisory project instructions and, where supported, a project MCP
 * entry. This is an orchestrator over the existing file managers, not a
 * cross-file transaction; every per-host result and fallback remains explicit.
 */
export async function runProjectMemoryBootstrap(
  action: ProjectMemoryBootstrapAction,
  projectRoot: string,
  hosts: string[],
  command?: string,
  args?: string[],
): Promise<Record<string, unknown>> {
  if (action !== 'plan' && action !== 'install' && action !== 'update' && action !== 'uninstall') {
    throw new Error('project memory bootstrap action must be plan, install, update, or uninstall');
  }
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 17 ||
      hosts.some((host) => typeof host !== 'string' || host.includes(','))) {
    throw new Error('select 1-17 project memory bootstrap hosts as separate IDs');
  }
  const selected = parseProjectMemoryBootstrapHosts(hosts.join(','));
  const mcpHosts = projectMemoryBootstrapMcpHosts(selected);
  const manualFallbackHosts = selected.filter((host) => !Object.hasOwn(projectBootstrapMcpTargets, host));
  if ((action === 'uninstall' || mcpHosts.length === 0) && (command !== undefined || args !== undefined)) {
    throw new Error('MCP executable arguments are not valid for this host selection or action');
  }

  let instructionPlan: Record<string, unknown>;
  let mcpPlan: Record<string, unknown> | undefined;
  try {
    instructionPlan = await runProjectInstructionBootstrap('plan', projectRoot, selected);
    if (action !== 'uninstall' && mcpHosts.length > 0) {
      mcpPlan = await runProjectBootstrapMcp('plan', projectRoot, mcpHosts, command, args);
    }
  } catch {
    throw new Error('project memory bootstrap preflight failed; no files were changed');
  }

  if (action === 'plan') {
    return resultEnvelope(action, 'planned', selected, manualFallbackHosts, instructionPlan, mcpPlan, false);
  }

  if (action === 'uninstall') {
    const [instructions, mcp] = await Promise.all([
      safeRun(() => runProjectInstructionBootstrap('uninstall', projectRoot, selected)),
      mcpHosts.length > 0
        ? safeRun(() => runProjectBootstrapMcp('uninstall', projectRoot, mcpHosts))
        : Promise.resolve({ status: 'not_applicable', hosts: [] }),
    ]);
    const status = hasFailure(instructions) || hasFailure(mcp) ? 'partial' : 'complete';
    return resultEnvelope(action, status, selected, manualFallbackHosts, instructions, mcp, true);
  }

  const instructions = await safeRun(() => runProjectInstructionBootstrap(action as ProjectInstructionAction, projectRoot, selected));
  if (hasFailure(instructions)) {
    const mcp = mcpHosts.length > 0
      ? { status: 'not_attempted', failure_code: 'instruction_bootstrap_incomplete', hosts: [] }
      : { status: 'not_applicable', hosts: [] };
    return resultEnvelope(action, 'partial', selected, manualFallbackHosts, instructions, mcp, true);
  }

  const mcp = mcpHosts.length > 0
    ? await safeRun(() => runProjectBootstrapMcp(action, projectRoot, mcpHosts, command, args))
    : { status: 'not_applicable', hosts: [] };
  const status = hasFailure(mcp) ? 'partial' : 'complete';
  return resultEnvelope(action, status, selected, manualFallbackHosts, instructions, mcp, true);
}

function resultEnvelope(
  action: ProjectMemoryBootstrapAction,
  status: string,
  selected: ProjectInstructionHost[],
  manualFallbackHosts: ProjectInstructionHost[],
  instructions: Record<string, unknown>,
  mcp: Record<string, unknown> | undefined,
  mutatesFiles: boolean,
): Record<string, unknown> {
  const instructionTargets = Array.isArray(instructions.targets) ? instructions.targets as Array<Record<string, unknown>> : [];
  const instructionByHost = new Map<string, Record<string, unknown>>();
  for (const target of instructionTargets) {
    const groupedHosts = Array.isArray(target.hosts) ? target.hosts : [];
    for (const host of groupedHosts) if (typeof host === 'string') instructionByHost.set(host, target);
  }

  const mcpHosts = Array.isArray(mcp?.hosts) ? mcp.hosts as Array<Record<string, unknown>> : [];
  const mcpByHost = new Map<string, Record<string, unknown>>();
  for (const entry of mcpHosts) if (typeof entry.host === 'string') mcpByHost.set(entry.host, entry);

  const hosts: HostResult[] = selected.map((host) => {
    const instruction = instructionByHost.get(host);
    const mcpEntry = mcpByHost.get(host);
    return {
      host,
      instruction_path: projectInstructionTargets[host],
      instruction_result: typeof instruction?.result === 'string'
        ? instruction.result
        : action === 'plan' ? 'planned' : 'unavailable',
      mcp_path: Object.hasOwn(projectBootstrapMcpTargets, host)
        ? projectBootstrapMcpTargets[host as ProjectBootstrapMcpHost]
        : null,
      mcp_result: mcpEntry
        ? (typeof mcpEntry.result === 'string' ? mcpEntry.result : 'planned')
        : manualFallbackHosts.includes(host)
          ? 'manual_mcp_or_portable_skill_fallback'
          : typeof mcp?.status === 'string' && mcp.status !== 'not_applicable'
            ? mcp.status
            : 'not_requested',
    };
  });

  return {
    schema_version: action === 'plan' ? 'threadforge.project-memory-bootstrap-plan.v1' : 'threadforge.project-memory-bootstrap-result.v1',
    action,
    status,
    hosts,
    instruction_bootstrap: instructions,
    project_mcp_bootstrap: mcp ?? { status: 'not_applicable', hosts: [] },
    manual_mcp_or_portable_skill_fallback_hosts: manualFallbackHosts,
    mutates_files: mutatesFiles,
    atomic: false,
    partial_changes_possible: mutatesFiles && status === 'partial',
    host_discovery_verified: false,
    retrieval_verified: false,
    context_retrieved: false,
    automatic_context_injection_enabled: false,
    host_trust_changed: false,
    permissions_changed: false,
    telemetry_enabled: false,
    guidance_only: true,
    execution_authorized: false,
    limitations: [
      'The plan validates the requested host set and MCP command but does not inspect existing host configuration files.',
      'The instruction and MCP managers apply independently; a later conflict can leave earlier successful file changes in place.',
      'Host discovery, prompt-time retrieval, actual context use, and task efficacy are not verified by file configuration.',
      'Hosts listed in manual_mcp_or_portable_skill_fallback_hosts require their documented manual MCP or portable-skill setup.',
    ],
  };
}

async function safeRun(run: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  try {
    return await run();
  } catch {
    return { status: 'failed', failure_code: 'configuration_conflict_or_unavailable', hosts: [] };
  }
}

function hasFailure(result: Record<string, unknown>): boolean {
  return result.status === 'partial' || result.status === 'failed' || result.status === 'not_attempted';
}
