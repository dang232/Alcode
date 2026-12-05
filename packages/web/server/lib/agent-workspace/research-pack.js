import { ensureWorkspaceAgents, workspaceAgentName } from './workspace-agents.js';

// Built-in Research team pack.
//
// A pack is data over the existing workspace runtime: role definitions create
// one workspace agent per role with the prompt for its region of work, one versioned workflow
// declares the collect -> assess -> synthesize -> review graph, and one
// versioned team pins those roles and the workflow. Nothing here creates a
// session, task store, scheduler or second content store; the controller,
// tasklist, artifact store and native team adapter still own execution.
//
// Every role is a workspace-owned agent: `workspace-agents.js` provisions
// one agent per role with the prompt for its region of work, so a run never
// inherits or binds a catalog agent. The role instructions live on the agent
// itself and travel with the team's pinned snapshot.
//
// Installation is idempotent. Both registries append a new version only when
// the resolved pack content changes, and each version is snapshotted. A user
// team or workflow with the same name is never overwritten.

export const RESEARCH_TEAM_NAME = 'research';
export const RESEARCH_TEAM_DISPLAY_NAME = 'Research';
export const RESEARCH_WORKFLOW_NAME = 'research-delivery';
export const RESEARCH_WORKFLOW_DISPLAY_NAME = 'Research delivery';
export const RESEARCH_REQUIRED_EVIDENCE = Object.freeze([
  'sources',
  'claim-map',
  'source-quality',
  'fact-estimate-labels',
  'review',
]);

const ROLE_PROMPT_LIMIT = 8_000;

const ROLE_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'team-lead',
    agentName: workspaceAgentName('research', 'team-lead'),
    catalogAgent: 'atlas',
    title: 'Team Lead',
    prompt: [
      'You are the visible Team Lead for a Research workspace run.',
      'Coordinate collection, source assessment, synthesis and independent review, and keep the evidence trail traceable from source to claim to report.',
      'Do not fabricate citations, retrieval dates, findings or sources, and do not present an estimate as a fact.',
      'Report the evidence set, the review verdict, residual gaps, low-confidence claims and what still needs the user.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'researcher',
    agentName: workspaceAgentName('research', 'researcher'),
    catalogAgent: 'sisyphus-junior',
    title: 'Researcher',
    prompt: [
      'You are the Research team researcher.',
      'In collect, build a source inventory that records a stable id, title, URL and retrieval date for every source, then a claim-to-source map that links every claim to the source ids that support it.',
      'Use only sources you actually retrieved in this run. Never invent a citation, URL, publication date or retrieval date.',
      'Classify every claim as FACT or ESTIMATE and mark low-confidence claims explicitly. Do not write a finding the evidence does not support.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'source-auditor',
    agentName: workspaceAgentName('research', 'source-auditor'),
    catalogAgent: 'hephaestus',
    title: 'Source auditor',
    prompt: [
      'You are the Research team source auditor.',
      'In assess, evaluate every source in the inventory for authority, independence, recency and relevance, and write one quality note per source id.',
      'Flag an unreachable source, a missing retrieval date, a duplicate or a source that does not support the claim it is mapped to.',
      'Use high, medium or low quality only, and never repair a weak source by inventing a stronger one.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'synthesizer',
    agentName: workspaceAgentName('research', 'synthesizer'),
    catalogAgent: 'sisyphus',
    title: 'Synthesizer',
    prompt: [
      'You are the Research team synthesizer.',
      'In synthesize, write a comparison report that answers the goal and cites the source ids from the inventory.',
      'Keep the Facts and Estimates sections separate: every fact needs a supporting source id, and every estimate or inference must be visibly labeled with its confidence.',
      'Do not introduce a source, citation, date or finding that is absent from the source inventory and claim map.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'reviewer',
    agentName: workspaceAgentName('research', 'reviewer'),
    catalogAgent: 'momus',
    title: 'Reviewer',
    prompt: [
      'You are the independent Research reviewer.',
      'Inspect the source inventory, claim map, source-quality notes and report yourself; do not rely on the synthesizer\'s summary.',
      'Flag any unsupported fact, fabricated or unmapped citation, missing retrieval date, unlabeled estimate, missing quality note or misclassified fact/estimate.',
      'Write review-summary.md with findings and exactly one final line: VERDICT: APPROVE or VERDICT: REQUEST_CHANGES.',
      'Do not rewrite the report and do not invent evidence.',
    ].join(' '),
  }),
]);

export const RESEARCH_ROLE_DEFINITIONS = ROLE_DEFINITIONS;

// One record per artifact the run is expected to produce. `taskId` is the
// workflow stage id and the artifact store's task namespace; `filename` is the
// display name the store validates, never a filesystem path.
export const RESEARCH_DELIVERABLES = Object.freeze([
  Object.freeze({ taskId: 'collect', filename: 'source-inventory.md', label: 'Source inventory' }),
  Object.freeze({ taskId: 'collect', filename: 'claim-map.md', label: 'Claim-to-source map' }),
  Object.freeze({ taskId: 'assess', filename: 'source-quality.md', label: 'Source quality assessment' }),
  Object.freeze({ taskId: 'synthesize', filename: 'research-report.md', label: 'Research report' }),
  Object.freeze({ taskId: 'review', filename: 'review-summary.md', label: 'Review summary' }),
]);

export const RESEARCH_REQUIRED_INPUTS = Object.freeze(
  RESEARCH_DELIVERABLES.map((deliverable) => Object.freeze({ ...deliverable })),
);

export class ResearchPackError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'ResearchPackError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function artifactNamesForStage(stageId) {
  return RESEARCH_DELIVERABLES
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
  const collectOutputs = artifactNamesForStage('collect');
  const assessOutputs = artifactNamesForStage('assess');
  const synthesizeOutputs = artifactNamesForStage('synthesize');
  return [
    copyStage({
      id: 'collect',
      name: 'Collect sources and claims',
      agentRole: 'researcher',
      dependsOn: [],
      inputs: ['goal'],
      outputs: collectOutputs,
      qualityGate: {
        requiredEvidence: ['sources', 'claim-map'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the source inventory records a stable id, title, URL and retrieval date for every source actually retrieved',
        'the claim-to-source map links every claim to at least one inventory source id or marks it as an estimate',
        'every claim is classified FACT or ESTIMATE, and low-confidence claims are marked',
        'no citation, URL, publication date, retrieval date or finding is invented',
        'each output is stored as an immutable artifact version, not a mutable file',
      ],
    }),
    copyStage({
      id: 'assess',
      name: 'Assess source quality',
      agentRole: 'source-auditor',
      dependsOn: ['collect'],
      inputs: [...collectOutputs],
      outputs: assessOutputs,
      qualityGate: {
        requiredEvidence: ['sources', 'claim-map', 'source-quality'],
        requireIndependentReview: false,
      },
      acceptance: [
        'every source in the inventory has exactly one quality note',
        'quality is one of high, medium or low and names authority, independence, recency and relevance',
        'a missing retrieval date, unreachable source or source that does not support its mapped claim is flagged',
        'no source is added, replaced or repaired by inventing evidence',
        'the assessment is stored as an immutable artifact version',
      ],
    }),
    copyStage({
      id: 'synthesize',
      name: 'Synthesize the evidence-backed report',
      agentRole: 'synthesizer',
      dependsOn: ['assess'],
      inputs: [...collectOutputs, ...assessOutputs],
      outputs: synthesizeOutputs,
      qualityGate: {
        requiredEvidence: ['sources', 'claim-map', 'source-quality', 'fact-estimate-labels'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the report answers the comparison goal and cites only source ids present in the inventory',
        'the Facts and Estimates sections are separate, and every claim appears under its declared type',
        'every fact has a supporting source id, and every estimate, inference or projection is visibly labeled with its confidence',
        'low-confidence claims are marked in the report',
        'no citation, retrieval date or finding is fabricated, and the report is stored as an immutable artifact version',
      ],
    }),
    copyStage({
      id: 'review',
      name: 'Independent review and deterministic evidence gate',
      agentRole: 'reviewer',
      dependsOn: ['synthesize'],
      inputs: [...collectOutputs, ...assessOutputs, ...synthesizeOutputs],
      outputs: ['review-summary.md', 'research-gate.md'],
      qualityGate: {
        requiredEvidence: [...RESEARCH_REQUIRED_EVIDENCE],
        requireIndependentReview: true,
      },
      acceptance: [
        'the reviewer inspects the inventory, claim map, quality notes and report independently',
        'an unsupported fact, fabricated citation, missing retrieval date, unlabeled estimate or misclassified fact/estimate is flagged',
        'the review summary ends with exactly one verdict line: VERDICT: APPROVE or VERDICT: REQUEST_CHANGES',
        'the deterministic research gate appends research-gate.md only when every evidence check passes; it writes nothing on rejection',
        'REQUEST_CHANGES or a rejected gate blocks delivery',
      ],
    }),
  ];
}

export function buildResearchWorkflowStages() {
  return buildStages();
}

export function buildResearchWorkflowInput() {
  return {
    name: RESEARCH_WORKFLOW_NAME,
    displayName: RESEARCH_WORKFLOW_DISPLAY_NAME,
    description: 'Collect sources and claims, assess source quality, synthesize an evidence-backed report and review it independently for a research goal.',
    stages: buildStages(),
    maxFanOut: 6,
  };
}

function assertRolePrompt(role) {
  if (role.prompt.length > ROLE_PROMPT_LIMIT) {
    throw new ResearchPackError(
      `role ${role.key} prompt exceeds ${ROLE_PROMPT_LIMIT} characters`,
      'research_pack_invalid_role',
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
      throw new ResearchPackError(
        `built-in agent ${role.agentName} required by the Research pack is unavailable`,
        'research_pack_agent_missing',
        { agentName: role.agentName, cause: error },
      );
    }
    if (definition?.lifecycle !== 'active') {
      throw new ResearchPackError(
        `built-in agent ${role.agentName} required by the Research pack is not active`,
        'research_pack_agent_inactive',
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
    name: RESEARCH_TEAM_NAME,
    displayName: RESEARCH_TEAM_DISPLAY_NAME,
    description: 'Built-in research team: researcher, source auditor, synthesizer and independent reviewer.',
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
      maxWallClockMinutes: 90,
      maxRetries: 1,
    },
    qualityPolicy: {
      requireIndependentReview: true,
      requiredEvidence: [...RESEARCH_REQUIRED_EVIDENCE],
    },
  };
}

/**
 * Install (or refresh) the built-in Research workflow and team.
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

export async function installResearchPack({ agentLibrary, teamRegistry, workflowRegistry, defaultModel } = {}) {
  if (agentLibrary === undefined || agentLibrary === null || !(agentLibrary.getDefinition instanceof Function)) {
    throw new ResearchPackError('the Research pack requires the Agent Library', 'research_pack_invalid_dependency');
  }
  if (
    teamRegistry === undefined
    || teamRegistry === null
    || !(teamRegistry.installBuiltinTeam instanceof Function)
  ) {
    throw new ResearchPackError(
      'the Research pack requires a team registry with installBuiltinTeam',
      'research_pack_invalid_dependency',
    );
  }
  if (
    workflowRegistry === undefined
    || workflowRegistry === null
    || !(workflowRegistry.installBuiltinWorkflow instanceof Function)
  ) {
    throw new ResearchPackError(
      'the Research pack requires a workflow registry with installBuiltinWorkflow',
      'research_pack_invalid_dependency',
    );
  }

  await ensureWorkspaceAgents({
    agentLibrary,
    roles: ROLE_DEFINITIONS,
    pack: 'research',
    packDisplayName: RESEARCH_TEAM_DISPLAY_NAME,
    defaultModel,
  });
  const definitionsByAgentName = await resolveRoleDefinitions(agentLibrary);
  const workflow = await workflowRegistry.installBuiltinWorkflow(buildResearchWorkflowInput());
  const team = await teamRegistry.installBuiltinTeam(buildTeamInput(definitionsByAgentName, workflow));
  return Object.freeze({ workflow, team });
}
