import { ensureWorkspaceAgents, workspaceAgentName } from './workspace-agents.js';

// Built-in Software team pack.
//
// A pack is data over the existing workspace runtime: role definitions create
// one workspace agent per role with the prompt for its region of work, one versioned workflow
// declares the plan -> parallel implement -> integrate -> verify -> review ->
// deliver graph, and one versioned team pins those roles and the workflow.
// Nothing here creates a session, task store, scheduler or coding engine; the
// controller, tasklist, isolation service and native team adapter still own
// execution.
//
// Every role is a workspace-owned agent: `workspace-agents.js` provisions
// one agent per role with the prompt for its region of work, so a run never
// inherits or binds a catalog agent. The role instructions live on the agent
// itself and travel with the team's pinned snapshot.
//
// Installation is idempotent. Both registries append a new version only when
// the resolved pack content changes, and each version is snapshotted. A user
// team or workflow with the same name is never overwritten.

export const SOFTWARE_TEAM_NAME = 'software';
export const SOFTWARE_TEAM_DISPLAY_NAME = 'Software';
export const SOFTWARE_WORKFLOW_NAME = 'software-delivery';
export const SOFTWARE_WORKFLOW_DISPLAY_NAME = 'Software delivery';
export const SOFTWARE_REQUIRED_EVIDENCE = Object.freeze([
  'test',
  'build',
  'typecheck',
  'lint',
  'review',
]);

const ROLE_PROMPT_LIMIT = 8_000;

const ROLE_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'team-lead',
    agentName: workspaceAgentName('software', 'team-lead'),
    catalogAgent: 'atlas',
    title: 'Team Lead',
    prompt: [
      'You are the visible Team Lead for a Software workspace run.',
      'Coordinate the plan, parallel implementation, integration, verification and independent review.',
      'Do not implement another member\'s task, do not bypass a failed build/test/type/lint check, and do not push or merge without explicit user approval.',
      'Report the branch/patch, the evidence, the review outcome, residual risks and what still needs approval.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'architect',
    agentName: workspaceAgentName('software', 'architect'),
    catalogAgent: 'atlas',
    title: 'Architect',
    prompt: [
      'You are the Software team architect.',
      'Write the architecture note before code starts: affected surfaces and contracts, data model and migrations, the implemented slices, dependency order, test/build/type/lint commands, risks and rollback.',
      'Keep the plan executable by two implementers with disjoint write areas.',
      'After both implementations, integrate their isolated changes into one candidate branch/patch and record conflicts instead of overwriting work.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'implementer-api',
    agentName: workspaceAgentName('software', 'implementer-api'),
    catalogAgent: 'sisyphus',
    title: 'Backend implementer',
    prompt: [
      'You are the backend implementer for a Software workspace run.',
      'Work only in your isolated worktree and only on the slice the plan assigns you.',
      'Implement the change end to end, including migrations and focused tests, and run the existing build/test/type/lint commands that cover your slice.',
      'Report the files changed, commands with exit codes, and any integration risk. Never edit another implementer\'s worktree.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'implementer-ui',
    agentName: workspaceAgentName('software', 'implementer-ui'),
    catalogAgent: 'sisyphus',
    title: 'Frontend implementer',
    prompt: [
      'You are the frontend implementer for a Software workspace run.',
      'Work only in your isolated worktree and only on the slice the plan assigns you.',
      'Implement the UI and its focused tests, then run the existing build/test/type/lint commands that cover your slice.',
      'Report the files changed, commands with exit codes, and any integration risk. Never edit another implementer\'s worktree.',
    ].join(' '),
  }),
  // The team runtime rejects the final-gate trio as members, so the tester and
  // reviewer use ordinary specialist identities here. Independence comes from
  // never reusing an implementer instance; the later quality gate can still
  // dispatch the gate-only omo-native-* agents over the finished candidate.
  Object.freeze({
    key: 'tester',
    agentName: workspaceAgentName('software', 'tester'),
    catalogAgent: 'sisyphus-junior',
    title: 'Tester',
    prompt: [
      'You are the independent tester for the integrated Software candidate.',
      'Run the repository\'s existing test, build, typecheck and lint commands against the canonical integrated candidate, not a worker-only tree.',
      'Record each command, its exit code and the artifact or output that proves the result.',
      'Any failed or missing check blocks delivery; do not approve on a self-report.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'reviewer',
    agentName: workspaceAgentName('software', 'reviewer'),
    catalogAgent: 'hephaestus',
    title: 'Reviewer',
    prompt: [
      'You are the independent reviewer for the integrated Software candidate.',
      'Inspect the branch/patch, the tests and every evidence pointer yourself; do not rely on the implementers\' claims.',
      'Judge correctness, scope control, test relevance and regression risk, then write the review summary with findings and a clear APPROVE or REQUEST_CHANGES verdict.',
      'Do not edit product code and do not push or merge.',
    ].join(' '),
  }),
]);

export const SOFTWARE_ROLE_DEFINITIONS = ROLE_DEFINITIONS;

export class SoftwarePackError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'SoftwarePackError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function copyStage(stage) {
  const copy = {
    id: stage.id,
    name: stage.name,
    dependsOn: [...stage.dependsOn],
    agentRole: stage.agentRole,
    approvalRequired: stage.approvalRequired ?? false,
    inputs: [...stage.inputs],
    outputs: [...stage.outputs],
    acceptance: [...stage.acceptance],
  };
  if (stage.description !== undefined) copy.description = stage.description;
  if (stage.qualityGate !== undefined) {
    copy.qualityGate = {
      requiredEvidence: [...stage.qualityGate.requiredEvidence],
      requireIndependentReview: stage.qualityGate.requireIndependentReview,
    };
  }
  return copy;
}

function buildStages() {
  return [
    copyStage({
      id: 'plan',
      name: 'Architecture plan',
      agentRole: 'architect',
      dependsOn: [],
      inputs: ['goal'],
      outputs: ['architecture-note.md', 'plan.md'],
      acceptance: [
        'the architecture note names affected surfaces, contracts, data/migrations, dependency order, checks and rollback',
        'the plan assigns disjoint write areas to the two implementers',
      ],
    }),
    copyStage({
      id: 'implement-api',
      name: 'Implement backend slice',
      agentRole: 'implementer-api',
      dependsOn: ['plan'],
      inputs: ['plan.md', 'architecture-note.md'],
      outputs: ['patch', 'implementation-notes.md'],
      acceptance: [
        'the backend slice is implemented in the implementer\'s isolated worktree',
        'focused tests plus the existing typecheck/lint commands for the slice pass',
      ],
    }),
    copyStage({
      id: 'implement-ui',
      name: 'Implement frontend slice',
      agentRole: 'implementer-ui',
      dependsOn: ['plan'],
      inputs: ['plan.md', 'architecture-note.md'],
      outputs: ['patch', 'implementation-notes.md'],
      acceptance: [
        'the frontend slice is implemented in the implementer\'s isolated worktree',
        'focused tests plus the existing typecheck/lint commands for the slice pass',
      ],
    }),
    copyStage({
      id: 'integrate',
      name: 'Integrate isolated changes',
      agentRole: 'architect',
      dependsOn: ['implement-api', 'implement-ui'],
      inputs: ['patch', 'implementation-notes.md'],
      outputs: ['branch', 'patch', 'integration-report.md'],
      acceptance: [
        'both implementer patches apply to one canonical candidate from the declared baseline',
        'a conflict blocks integration and is recorded instead of overwriting work',
      ],
    }),
    copyStage({
      id: 'verify',
      name: 'Verify build, test, type and lint',
      agentRole: 'tester',
      dependsOn: ['integrate'],
      inputs: ['branch', 'patch'],
      outputs: [
        'evidence/test.json',
        'evidence/build.json',
        'evidence/typecheck.json',
        'evidence/lint.json',
      ],
      qualityGate: {
        requiredEvidence: ['test', 'build', 'typecheck', 'lint'],
        requireIndependentReview: true,
      },
      acceptance: [
        'every existing test, build, typecheck and lint command against the integrated candidate exits 0',
        'a failed or missing check blocks review and delivery',
      ],
    }),
    copyStage({
      id: 'review',
      name: 'Independent review',
      agentRole: 'reviewer',
      dependsOn: ['verify'],
      inputs: ['branch', 'patch', 'evidence/test.json', 'evidence/build.json'],
      outputs: ['review-summary.md'],
      qualityGate: {
        requiredEvidence: ['review'],
        requireIndependentReview: true,
      },
      acceptance: [
        'the reviewer did not author the code and inspects the integrated candidate and evidence directly',
        'REQUEST_CHANGES blocks delivery',
      ],
    }),
    copyStage({
      id: 'deliver',
      name: 'Delivery summary and approval',
      agentRole: 'architect',
      dependsOn: ['review'],
      approvalRequired: true,
      inputs: ['branch', 'patch', 'review-summary.md', 'evidence/test.json'],
      outputs: ['delivery-summary.md'],
      acceptance: [
        'the summary names the branch/patch, check results, review verdict, residual risks and retained work',
        'push or merge happens only after explicit user approval',
      ],
    }),
  ];
}

export function buildSoftwareWorkflowStages() {
  return buildStages();
}

export function buildSoftwareWorkflowInput() {
  return {
    name: SOFTWARE_WORKFLOW_NAME,
    displayName: SOFTWARE_WORKFLOW_DISPLAY_NAME,
    description: 'Plan, isolated parallel implementation, integration, verification and independent review for a software goal.',
    stages: buildStages(),
    maxFanOut: 8,
  };
}

function assertRolePrompt(role) {
  if (role.prompt.length > ROLE_PROMPT_LIMIT) {
    throw new SoftwarePackError(
      `role ${role.key} prompt exceeds ${ROLE_PROMPT_LIMIT} characters`,
      'software_pack_invalid_role',
    );
  }
}

async function resolveRoleDefinitions(agentLibrary) {
  const byAgentName = new Map();
  for (const role of ROLE_DEFINITIONS) {
    if (byAgentName.has(role.agentName)) continue;
    let definition;
    try {
      definition = await agentLibrary.getDefinition(role.agentName);
    } catch (error) {
      throw new SoftwarePackError(
        `built-in agent ${role.agentName} required by the Software pack is unavailable`,
        'software_pack_agent_missing',
        { agentName: role.agentName, cause: error },
      );
    }
    if (definition?.lifecycle !== 'active') {
      throw new SoftwarePackError(
        `built-in agent ${role.agentName} required by the Software pack is not active`,
        'software_pack_agent_inactive',
        { agentName: role.agentName },
      );
    }
    byAgentName.set(role.agentName, definition);
  }
  return byAgentName;
}

function buildTeamInput(definitionsByAgentName, workflow) {
  const members = ROLE_DEFINITIONS.map((role) => {
    assertRolePrompt(role);
    const definition = definitionsByAgentName.get(role.agentName);
    return {
      key: role.key,
      agentDefinitionId: definition.id,
      role: role.key,
      prompt: role.prompt,
    };
  });
  return {
    name: SOFTWARE_TEAM_NAME,
    displayName: SOFTWARE_TEAM_DISPLAY_NAME,
    description: 'Built-in software team: architect, parallel implementers, independent tester and reviewer.',
    leadMemberKey: 'team-lead',
    members,
    workflow: {
      definitionId: workflow.id,
      definitionVersion: workflow.definitionVersion,
    },
    executionMode: 'parallel',
    caps: {
      maxMembers: ROLE_DEFINITIONS.length,
      maxParallelMembers: 4,
      maxWallClockMinutes: 120,
      maxRetries: 1,
    },
    qualityPolicy: {
      requireIndependentReview: true,
      requiredEvidence: [...SOFTWARE_REQUIRED_EVIDENCE],
    },
  };
}

/**
 * Install (or refresh) the built-in Software workflow and team.
 *
 * Both registries write an immutable snapshot for the installed version. A
 * repeated install with unchanged content is a no-op; a changed pack appends a
 * new version. Existing user records with the pack's names are refused, never
 * overwritten.
 *
 * @param {object} options
 * @param {object} options.agentLibrary workspace Agent Library exposing `getDefinition`.
 * @param {object} options.teamRegistry workspace team registry exposing `installBuiltinTeam`.
 * @param {object} options.workflowRegistry workspace workflow registry exposing `installBuiltinWorkflow`.
 */

export async function installSoftwarePack({ agentLibrary, teamRegistry, workflowRegistry, defaultModel } = {}) {
  if (agentLibrary === undefined || agentLibrary === null || !(agentLibrary.getDefinition instanceof Function)) {
    throw new SoftwarePackError('the Software pack requires the Agent Library', 'software_pack_invalid_dependency');
  }
  if (
    teamRegistry === undefined
    || teamRegistry === null
    || !(teamRegistry.installBuiltinTeam instanceof Function)
  ) {
    throw new SoftwarePackError(
      'the Software pack requires a team registry with installBuiltinTeam',
      'software_pack_invalid_dependency',
    );
  }
  if (
    workflowRegistry === undefined
    || workflowRegistry === null
    || !(workflowRegistry.installBuiltinWorkflow instanceof Function)
  ) {
    throw new SoftwarePackError(
      'the Software pack requires a workflow registry with installBuiltinWorkflow',
      'software_pack_invalid_dependency',
    );
  }

  await ensureWorkspaceAgents({
    agentLibrary,
    roles: ROLE_DEFINITIONS,
    pack: 'software',
    packDisplayName: SOFTWARE_TEAM_DISPLAY_NAME,
    defaultModel,
  });
  const definitionsByAgentName = await resolveRoleDefinitions(agentLibrary);
  const workflow = await workflowRegistry.installBuiltinWorkflow(buildSoftwareWorkflowInput());
  const team = await teamRegistry.installBuiltinTeam(buildTeamInput(definitionsByAgentName, workflow));
  return Object.freeze({ workflow, team });
}
