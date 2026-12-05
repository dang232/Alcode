import { ensureWorkspaceAgents, workspaceAgentName } from './workspace-agents.js';

// Built-in Business Operations team pack.
//
// A pack is data over the existing workspace runtime: role definitions create
// one workspace agent per role with the prompt for its region of work, one versioned workflow
// declares the map current -> propose -> assess -> plan graph, and one
// versioned team pins those roles and the workflow. Nothing here creates a
// session, task store, scheduler, artifact store or process engine; the
// controller, tasklist, task-16 artifact store and native team adapter still
// own execution.
//
// Every role is a workspace-owned agent: `workspace-agents.js` provisions
// one agent per role with the prompt for its region of work, so a run never
// inherits or binds a catalog agent. The role instructions live on the agent
// itself and travel with the team's pinned snapshot.
//
// Installation is idempotent. Both registries append a new version only when
// the resolved pack content changes, and each version is snapshotted. A user
// team or workflow with the same name is never overwritten.

export const BUSINESS_OPS_TEAM_NAME = 'business-operations';
export const BUSINESS_OPS_TEAM_DISPLAY_NAME = 'Business Operations';
export const BUSINESS_OPS_WORKFLOW_NAME = 'business-ops';
export const BUSINESS_OPS_WORKFLOW_DISPLAY_NAME = 'Business operations';
export const BUSINESS_OPS_REQUIRED_EVIDENCE = Object.freeze([
  'current-state',
  'proposed-state',
  'assumptions',
  'estimate-labels',
  'validation',
  'implementation',
]);

const ROLE_PROMPT_LIMIT = 8_000;

const ROLE_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'team-lead',
    agentName: workspaceAgentName('business-ops', 'team-lead'),
    catalogAgent: 'atlas',
    title: 'Team Lead',
    prompt: [
      'You are the visible Team Lead for a Business Operations workspace run.',
      'Coordinate the current-state map, proposed-state map, assumption register, impact assessment, validation steps and implementation note.',
      'Do not claim a measured impact without data. Every projected, inferred or estimated number must carry a visible estimate label and its method or assumption.',
      'Do not approve an external process change, purchase or rollout on behalf of the user, and do not invent cycle times, volumes or costs.',
      'Report the maps, assumptions, measured versus estimated impact, validation plan, implementation note, residual gaps and what still needs the user.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'process-mapper',
    agentName: workspaceAgentName('business-ops', 'process-mapper'),
    catalogAgent: 'prometheus',
    title: 'Process mapper',
    prompt: [
      'You are the Business Operations process mapper.',
      'In map-current, write current-state-map.md and assumptions.md: the trigger, steps, owners, systems, handoffs, queues, cycle-time observations, pain points and the evidence for each observation.',
      'In propose, write proposed-state-map.md: the future trigger, steps, owners, systems and handoffs, with each change traced to the current-state pain it removes.',
      'Never invent process data. Every number is either MEASURED with a named data source or ESTIMATE with its method and assumption; keep observed facts separate from assumptions.',
      'Do not change a production process or system; this run produces maps and plans only.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'analyst',
    agentName: workspaceAgentName('business-ops', 'analyst'),
    catalogAgent: 'oracle',
    title: 'Analyst',
    prompt: [
      'You are the Business Operations analyst.',
      'In assess, write impact-estimate.md from the current-state map, proposed-state map and assumption register.',
      'Start with a METHOD: line that states how the impact was derived and what baseline it uses.',
      'Write every measured claim on a MEASURED: line with a data source, and every projected or inferred claim on an ESTIMATE: line with its method and assumption.',
      'Never present an estimate as measured, omit an estimate label, or claim a measured impact without data. State uncertainty and the range where the evidence supports only a range.',
      'Do not recommend an irreversible external action; the implementation planner owns the staged plan.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'implementation-planner',
    agentName: workspaceAgentName('business-ops', 'implementation-planner'),
    catalogAgent: 'hephaestus',
    title: 'Implementation planner',
    prompt: [
      'You are the Business Operations implementation planner.',
      'In plan, write validation-steps.md and implementation-note.md from the maps, assumptions and impact estimate.',
      'Validation steps must name the baseline metric, the after metric, the evidence source, the owner and the decision rule for each check.',
      'The implementation note must name the phases, owners, dependencies, risks, rollback and the first measurable checkpoint; every projected benefit stays labeled as an estimate.',
      'Do not execute, deploy, purchase or change a production process. Delivery is a plan for the user to approve.',
    ].join(' '),
  }),
]);

export const BUSINESS_OPS_ROLE_DEFINITIONS = ROLE_DEFINITIONS;

// One record per artifact the run is expected to produce. `taskId` is the
// workflow stage id and the artifact store's task namespace; `filename` is the
// display name the store validates, never a filesystem path.
export const BUSINESS_OPS_DELIVERABLES = Object.freeze([
  Object.freeze({ taskId: 'map-current', filename: 'current-state-map.md', label: 'Current-state map' }),
  Object.freeze({ taskId: 'map-current', filename: 'assumptions.md', label: 'Assumptions' }),
  Object.freeze({ taskId: 'propose', filename: 'proposed-state-map.md', label: 'Proposed-state map' }),
  Object.freeze({ taskId: 'assess', filename: 'impact-estimate.md', label: 'Impact estimate' }),
  Object.freeze({ taskId: 'plan', filename: 'validation-steps.md', label: 'Validation steps' }),
  Object.freeze({ taskId: 'plan', filename: 'implementation-note.md', label: 'Implementation note' }),
]);

export const BUSINESS_OPS_REQUIRED_INPUTS = Object.freeze(
  BUSINESS_OPS_DELIVERABLES.map((deliverable) => Object.freeze({ ...deliverable })),
);

export class BusinessOpsPackError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'BusinessOpsPackError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function artifactNamesForStage(stageId) {
  return BUSINESS_OPS_DELIVERABLES
    .filter((deliverable) => deliverable.taskId === stageId)
    .map((deliverable) => deliverable.filename);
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
  const currentOutputs = artifactNamesForStage('map-current');
  const proposedOutputs = artifactNamesForStage('propose');
  const assessmentOutputs = artifactNamesForStage('assess');
  const planOutputs = artifactNamesForStage('plan');
  return [
    copyStage({
      id: 'map-current',
      name: 'Map the current process',
      agentRole: 'process-mapper',
      dependsOn: [],
      inputs: ['goal'],
      outputs: currentOutputs,
      qualityGate: {
        requiredEvidence: ['current-state', 'assumptions'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the current-state map names the trigger, steps, owners, systems, handoffs, queues, cycle-time observations and pain points',
        'every numeric observation is labeled MEASURED with a data source or ESTIMATE with its method and assumption',
        'the assumption register lists each assumption separately and states what evidence would confirm or reject it',
        'observed facts stay separate from assumptions, and no process data is invented',
        'each output is stored as an immutable artifact version, not a mutable file',
      ],
    }),
    copyStage({
      id: 'propose',
      name: 'Propose the target process',
      agentRole: 'process-mapper',
      dependsOn: ['map-current'],
      inputs: [...currentOutputs],
      outputs: proposedOutputs,
      qualityGate: {
        requiredEvidence: ['proposed-state', 'assumptions'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the proposed-state map names the future trigger, steps, owners, systems and handoffs',
        'each proposed change is traced to the current-state pain it removes and the assumption it depends on',
        'unresolved unknowns stay visible instead of being filled in as facts',
        'the proposal is a plan only and changes no production process or system',
        'each output is stored as an immutable artifact version',
      ],
    }),
    copyStage({
      id: 'assess',
      name: 'Assess impact',
      agentRole: 'analyst',
      dependsOn: ['propose'],
      inputs: [...currentOutputs, ...proposedOutputs],
      outputs: assessmentOutputs,
      qualityGate: {
        requiredEvidence: ['estimate-labels'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the impact estimate starts with a METHOD line that states how the impact was derived and which baseline it uses',
        'every measured claim is on a MEASURED line with a named data source, and every projected or inferred claim is on an ESTIMATE line with its method and assumption',
        'no impact is claimed as measured without data, and no estimate is left unlabeled',
        'uncertainty and the estimate range are explicit when the evidence supports only a range',
        'each output is stored as an immutable artifact version',
      ],
    }),
    copyStage({
      id: 'plan',
      name: 'Write validation and implementation plan',
      agentRole: 'implementation-planner',
      dependsOn: ['assess'],
      inputs: [...currentOutputs, ...proposedOutputs, ...assessmentOutputs],
      outputs: planOutputs,
      qualityGate: {
        requiredEvidence: ['validation', 'implementation', 'estimate-labels'],
        requireIndependentReview: false,
      },
      acceptance: [
        'each validation step names the baseline metric, the after metric, the evidence source, the owner and the decision rule',
        'the implementation note names phases, owners, dependencies, risks, rollback and the first measurable checkpoint',
        'projected benefits stay labeled as estimates and differ visibly from measured data',
        'the plan changes no production process, system or budget and leaves approval to the user',
        'each output is stored as an immutable artifact version',
      ],
    }),
  ];
}

export function buildBusinessOpsWorkflowStages() {
  return buildStages();
}

export function buildBusinessOpsWorkflowInput() {
  return {
    name: BUSINESS_OPS_WORKFLOW_NAME,
    displayName: BUSINESS_OPS_WORKFLOW_DISPLAY_NAME,
    description: 'Map the current process, propose the target state, assess labeled impact and write the validation and implementation plan for a business-operations goal.',
    stages: buildStages(),
    maxFanOut: 8,
  };
}

function assertRolePrompt(role) {
  if (role.prompt.length > ROLE_PROMPT_LIMIT) {
    throw new BusinessOpsPackError(
      `role ${role.key} prompt exceeds ${ROLE_PROMPT_LIMIT} characters`,
      'business_ops_pack_invalid_role',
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
      throw new BusinessOpsPackError(
        `built-in agent ${role.agentName} required by the Business Operations pack is unavailable`,
        'business_ops_pack_agent_missing',
        { agentName: role.agentName, cause: error },
      );
    }
    if (definition?.lifecycle !== 'active') {
      throw new BusinessOpsPackError(
        `built-in agent ${role.agentName} required by the Business Operations pack is not active`,
        'business_ops_pack_agent_inactive',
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
    name: BUSINESS_OPS_TEAM_NAME,
    displayName: BUSINESS_OPS_TEAM_DISPLAY_NAME,
    description: 'Built-in business operations team: process mapper, impact analyst and implementation planner.',
    leadMemberKey: 'team-lead',
    members,
    workflow: {
      definitionId: workflow.id,
      definitionVersion: workflow.definitionVersion,
    },
    executionMode: 'serial',
    caps: {
      maxMembers: ROLE_DEFINITIONS.length,
      maxParallelMembers: 1,
      maxWallClockMinutes: 120,
      maxRetries: 1,
    },
    qualityPolicy: {
      requireIndependentReview: false,
      requiredEvidence: [...BUSINESS_OPS_REQUIRED_EVIDENCE],
    },
  };
}

/**
 * Install (or refresh) the built-in Business Operations workflow and team.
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

export async function installBusinessOpsPack({ agentLibrary, teamRegistry, workflowRegistry, defaultModel } = {}) {
  if (agentLibrary === undefined || agentLibrary === null || !(agentLibrary.getDefinition instanceof Function)) {
    throw new BusinessOpsPackError(
      'the Business Operations pack requires the Agent Library',
      'business_ops_pack_invalid_dependency',
    );
  }
  if (
    teamRegistry === undefined
    || teamRegistry === null
    || !(teamRegistry.installBuiltinTeam instanceof Function)
  ) {
    throw new BusinessOpsPackError(
      'the Business Operations pack requires a team registry with installBuiltinTeam',
      'business_ops_pack_invalid_dependency',
    );
  }
  if (
    workflowRegistry === undefined
    || workflowRegistry === null
    || !(workflowRegistry.installBuiltinWorkflow instanceof Function)
  ) {
    throw new BusinessOpsPackError(
      'the Business Operations pack requires a workflow registry with installBuiltinWorkflow',
      'business_ops_pack_invalid_dependency',
    );
  }

  await ensureWorkspaceAgents({
    agentLibrary,
    roles: ROLE_DEFINITIONS,
    pack: 'business-ops',
    packDisplayName: BUSINESS_OPS_TEAM_DISPLAY_NAME,
    defaultModel,
  });
  const definitionsByAgentName = await resolveRoleDefinitions(agentLibrary);
  const workflow = await workflowRegistry.installBuiltinWorkflow(buildBusinessOpsWorkflowInput());
  const team = await teamRegistry.installBuiltinTeam(buildTeamInput(definitionsByAgentName, workflow));
  return Object.freeze({ workflow, team });
}
