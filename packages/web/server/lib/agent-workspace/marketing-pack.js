import { ensureWorkspaceAgents, workspaceAgentName } from './workspace-agents.js';

// Built-in Marketing team pack.
//
// A pack is data over the existing workspace runtime: role definitions create
// one workspace agent per role with the prompt for its region of work, one versioned workflow
// declares the discover -> draft -> review -> approve -> deliver graph, and one
// versioned team pins those roles and the workflow. Nothing here creates a
// session, task store, scheduler, artifact store or publishing integration; the
// controller, tasklist, artifact store and native team adapter still own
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

export const MARKETING_TEAM_NAME = 'marketing';
export const MARKETING_TEAM_DISPLAY_NAME = 'Marketing';
export const MARKETING_WORKFLOW_NAME = 'marketing-delivery';
export const MARKETING_WORKFLOW_DISPLAY_NAME = 'Marketing delivery';
export const MARKETING_REQUIRED_EVIDENCE = Object.freeze([
  'sources',
  'estimate-labels',
  'review',
  'approval',
]);

const ROLE_PROMPT_LIMIT = 8_000;

const ROLE_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'team-lead',
    agentName: workspaceAgentName('marketing', 'team-lead'),
    catalogAgent: 'atlas',
    title: 'Team Lead',
    prompt: [
      'You are the visible Team Lead for a Marketing workspace run.',
      'Coordinate discovery, drafting, independent review, explicit approval and delivery packaging.',
      'Do not fabricate market data, statistics, prices or sources; mark every estimate and assumption visibly.',
      'Do not publish, post, send, upload, schedule or spend budget without an explicit human decision.',
      'Report the deliverables, source coverage, review verdict, approval receipt, residual gaps and what still needs the user.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'strategist',
    agentName: workspaceAgentName('marketing', 'strategist'),
    catalogAgent: 'prometheus',
    title: 'Marketing strategist',
    prompt: [
      'You are the Marketing strategist.',
      'In discover, write the market brief, source inventory with retrieval dates, competitor matrix, audience profiles and positioning.',
      'Every factual claim needs a source link; anything inferred, projected or unknown must carry a visible estimate or assumption marker. Never invent market data or statistics.',
      'Separate observed facts from assumptions, and keep the source inventory traceable to each claim.',
      'In approve, write approval-record.md only from the user\'s explicit decision. An agent cannot self-approve. Record the approver, the decision, the timestamp and the artifact versions approved.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'copywriter',
    agentName: workspaceAgentName('marketing', 'copywriter'),
    catalogAgent: 'sisyphus-junior',
    title: 'Copywriter',
    prompt: [
      'You are the Marketing copywriter.',
      'In draft, produce the copy draft, campaign plan, content calendar, creative brief, SEO plan, budget assumptions and KPIs from the discovered brief.',
      'Every statistic, price or benchmark needs a source link or a visible estimate/assumption label.',
      'Keep every claim traceable to the market brief and positioning. Do not publish, post, send or schedule anything, and do not invent sources.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'designer-content-producer',
    agentName: workspaceAgentName('marketing', 'designer-content-producer'),
    catalogAgent: 'multimodal-looker',
    title: 'Designer and content producer',
    prompt: [
      'You are the Marketing designer and content producer.',
      'In deliver, assemble delivery-package.md from the approved artifacts: list every deliverable with its task, version and content hash, repeat the review verdict and approval receipt, and state that nothing was published, posted, sent, uploaded or scheduled.',
      'Do not create new claims, do not rewrite reviewed copy, and do not publish anything.',
      'If review or approval is missing, block delivery and report exactly what is missing.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'reviewer',
    agentName: workspaceAgentName('marketing', 'reviewer'),
    catalogAgent: 'momus',
    title: 'Reviewer',
    prompt: [
      'You are the independent Marketing reviewer.',
      'Inspect the brief, source inventory, competitor matrix, audience, positioning and every draft deliverable yourself.',
      'Flag any unsupported statistic, fabricated or unreachable source, missing retrieval date, unlabeled estimate or missing deliverable.',
      'Write review-summary.md with findings and exactly one final line: VERDICT: APPROVE or VERDICT: REQUEST_CHANGES.',
      'Do not rewrite the content and do not publish anything.',
    ].join(' '),
  }),
]);

export const MARKETING_ROLE_DEFINITIONS = ROLE_DEFINITIONS;

// One record per artifact the run is expected to produce. `taskId` is the
// workflow stage id and the artifact store's task namespace; `filename` is the
// display name the store validates, never a filesystem path.
export const MARKETING_DELIVERABLES = Object.freeze([
  Object.freeze({ taskId: 'discover', filename: 'market-brief.md', label: 'Market brief' }),
  Object.freeze({ taskId: 'discover', filename: 'source-inventory.md', label: 'Source inventory' }),
  Object.freeze({ taskId: 'discover', filename: 'competitor-matrix.md', label: 'Competitor matrix' }),
  Object.freeze({ taskId: 'discover', filename: 'audience.md', label: 'Audience profiles' }),
  Object.freeze({ taskId: 'discover', filename: 'positioning.md', label: 'Positioning' }),
  Object.freeze({ taskId: 'draft', filename: 'copy-draft.md', label: 'Copy draft' }),
  Object.freeze({ taskId: 'draft', filename: 'campaign-plan.md', label: 'Campaign plan' }),
  Object.freeze({ taskId: 'draft', filename: 'content-calendar.md', label: 'Content calendar' }),
  Object.freeze({ taskId: 'draft', filename: 'creative-brief.md', label: 'Creative brief' }),
  Object.freeze({ taskId: 'draft', filename: 'seo-plan.md', label: 'SEO plan' }),
  Object.freeze({ taskId: 'draft', filename: 'budget-assumptions.md', label: 'Budget assumptions' }),
  Object.freeze({ taskId: 'draft', filename: 'kpis.md', label: 'KPIs' }),
  Object.freeze({ taskId: 'review', filename: 'review-summary.md', label: 'Review summary' }),
  Object.freeze({ taskId: 'approve', filename: 'approval-record.md', label: 'Approval record' }),
  Object.freeze({ taskId: 'deliver', filename: 'delivery-package.md', label: 'Delivery package' }),
]);

export const MARKETING_REQUIRED_INPUTS = Object.freeze(
  MARKETING_DELIVERABLES
    .filter((deliverable) => deliverable.taskId !== 'deliver')
    .map((deliverable) => Object.freeze({ ...deliverable })),
);

export class MarketingPackError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'MarketingPackError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function artifactNamesForStage(stageId) {
  return MARKETING_DELIVERABLES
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
  const discoverOutputs = artifactNamesForStage('discover');
  const draftOutputs = artifactNamesForStage('draft');
  return [
    copyStage({
      id: 'discover',
      name: 'Discover market and sources',
      agentRole: 'strategist',
      dependsOn: [],
      inputs: ['goal'],
      outputs: discoverOutputs,
      qualityGate: {
        requiredEvidence: ['sources'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the market brief states the objective, audience, market context and the separate fact/estimate boundary',
        'every factual claim names a source link; anything inferred or projected carries a visible estimate or assumption marker',
        'the source inventory records each source with a retrieval date, and no market data or statistic is fabricated',
        'the competitor matrix, audience profiles and positioning are present as separate deliverables',
        'each output is stored as an immutable artifact version, not a mutable file',
      ],
    }),
    copyStage({
      id: 'draft',
      name: 'Draft campaign and content',
      agentRole: 'copywriter',
      dependsOn: ['discover'],
      inputs: ['market-brief.md', 'source-inventory.md', 'positioning.md'],
      outputs: draftOutputs,
      qualityGate: {
        requiredEvidence: ['sources', 'estimate-labels'],
        requireIndependentReview: false,
      },
      acceptance: [
        'the copy draft, campaign plan, content calendar, creative brief, SEO plan, budget assumptions and KPIs are present',
        'every statistic, price or benchmark has a source link or a visible estimate/assumption label',
        'claims stay traceable to the market brief and positioning, and no source is invented',
        'budget figures are labeled assumptions and are not presented as actuals',
        'nothing is published, posted, sent or scheduled',
        'each output is stored as an immutable artifact version',
      ],
    }),
    copyStage({
      id: 'review',
      name: 'Independent review',
      agentRole: 'reviewer',
      dependsOn: ['draft'],
      inputs: [...discoverOutputs, ...draftOutputs],
      outputs: ['review-summary.md'],
      qualityGate: {
        requiredEvidence: ['sources', 'review'],
        requireIndependentReview: true,
      },
      acceptance: [
        'the reviewer inspects the brief, sources and every draft deliverable independently',
        'an unsupported statistic, fabricated source, missing retrieval date, unlabeled estimate or missing deliverable is flagged',
        'the summary ends with exactly one verdict line: VERDICT: APPROVE or VERDICT: REQUEST_CHANGES',
        'REQUEST_CHANGES blocks approval and delivery',
      ],
    }),
    copyStage({
      id: 'approve',
      name: 'Explicit user approval',
      agentRole: 'strategist',
      dependsOn: ['review'],
      approvalRequired: true,
      inputs: ['review-summary.md', ...discoverOutputs, ...draftOutputs],
      outputs: ['approval-record.md'],
      qualityGate: {
        requiredEvidence: ['review', 'approval'],
        requireIndependentReview: true,
      },
      acceptance: [
        'approval is an explicit user decision; an agent cannot self-approve',
        'the approval record names the approver, decision, timestamp and approved artifact versions',
        'a rejected or pending approval blocks delivery, and no publish/post/send action is performed',
      ],
    }),
    copyStage({
      id: 'deliver',
      name: 'Delivery package',
      agentRole: 'designer-content-producer',
      dependsOn: ['approve'],
      inputs: ['review-summary.md', 'approval-record.md', ...discoverOutputs, ...draftOutputs],
      outputs: ['delivery-package.md'],
      qualityGate: {
        requiredEvidence: ['sources', 'estimate-labels', 'review', 'approval'],
        requireIndependentReview: true,
      },
      acceptance: [
        'the package lists every deliverable with its task, version and content hash',
        'the package repeats the review verdict, the approval receipt and the source inventory',
        'the package states that nothing was published, posted, sent, uploaded or scheduled',
        'external publishing requires a separate explicit human action and credentials that this pack never holds',
      ],
    }),
  ];
}

export function buildMarketingWorkflowStages() {
  return buildStages();
}

export function buildMarketingWorkflowInput() {
  return {
    name: MARKETING_WORKFLOW_NAME,
    displayName: MARKETING_WORKFLOW_DISPLAY_NAME,
    description: 'Discover sources, draft campaign content, review independently, record explicit approval and assemble a delivery package for a marketing goal.',
    stages: buildStages(),
    maxFanOut: 8,
  };
}

function assertRolePrompt(role) {
  if (role.prompt.length > ROLE_PROMPT_LIMIT) {
    throw new MarketingPackError(
      `role ${role.key} prompt exceeds ${ROLE_PROMPT_LIMIT} characters`,
      'marketing_pack_invalid_role',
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
      throw new MarketingPackError(
        `built-in agent ${role.agentName} required by the Marketing pack is unavailable`,
        'marketing_pack_agent_missing',
        { agentName: role.agentName, cause: error },
      );
    }
    if (definition?.lifecycle !== 'active') {
      throw new MarketingPackError(
        `built-in agent ${role.agentName} required by the Marketing pack is not active`,
        'marketing_pack_agent_inactive',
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
    name: MARKETING_TEAM_NAME,
    displayName: MARKETING_TEAM_DISPLAY_NAME,
    description: 'Built-in marketing team: strategist, copywriter, designer/content producer and independent reviewer.',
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
      requiredEvidence: [...MARKETING_REQUIRED_EVIDENCE],
    },
  };
}

/**
 * Install (or refresh) the built-in Marketing workflow and team.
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

export async function installMarketingPack({ agentLibrary, teamRegistry, workflowRegistry, defaultModel } = {}) {
  if (agentLibrary === undefined || agentLibrary === null || !(agentLibrary.getDefinition instanceof Function)) {
    throw new MarketingPackError('the Marketing pack requires the Agent Library', 'marketing_pack_invalid_dependency');
  }
  if (
    teamRegistry === undefined
    || teamRegistry === null
    || !(teamRegistry.installBuiltinTeam instanceof Function)
  ) {
    throw new MarketingPackError(
      'the Marketing pack requires a team registry with installBuiltinTeam',
      'marketing_pack_invalid_dependency',
    );
  }
  if (
    workflowRegistry === undefined
    || workflowRegistry === null
    || !(workflowRegistry.installBuiltinWorkflow instanceof Function)
  ) {
    throw new MarketingPackError(
      'the Marketing pack requires a workflow registry with installBuiltinWorkflow',
      'marketing_pack_invalid_dependency',
    );
  }

  await ensureWorkspaceAgents({
    agentLibrary,
    roles: ROLE_DEFINITIONS,
    pack: 'marketing',
    packDisplayName: MARKETING_TEAM_DISPLAY_NAME,
    defaultModel,
  });
  const definitionsByAgentName = await resolveRoleDefinitions(agentLibrary);
  const workflow = await workflowRegistry.installBuiltinWorkflow(buildMarketingWorkflowInput());
  const team = await teamRegistry.installBuiltinTeam(buildTeamInput(definitionsByAgentName, workflow));
  return Object.freeze({ workflow, team });
}
