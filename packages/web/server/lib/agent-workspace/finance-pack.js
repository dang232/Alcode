import { ensureWorkspaceAgents, workspaceAgentName } from './workspace-agents.js';

// Built-in Finance team pack.
//
// A pack is data over the existing workspace runtime: role definitions create
// one workspace agent per role with the prompt for its region of work, one versioned workflow
// declares the validate -> analyse -> model -> verify -> review graph, and one
// versioned team pins those roles and the workflow. Nothing here creates a
// session, task store, artifact store or calculation engine; the controller,
// tasklist, task-16 artifact store and `finance-calc.js` still own execution
// and arithmetic.
//
// Every role is a workspace-owned agent: `workspace-agents.js` provisions
// one agent per role with the prompt for its region of work, so a run never
// inherits or binds a catalog agent. The role instructions live on the agent
// itself and travel with the team's pinned snapshot.
//
// Installation is idempotent. Both registries append a new version only when
// the resolved pack content changes, and each version is snapshotted. A user
// team or workflow with the same name is never overwritten.

export const FINANCE_TEAM_NAME = 'finance';
export const FINANCE_TEAM_DISPLAY_NAME = 'Finance';
export const FINANCE_WORKFLOW_NAME = 'finance-analysis';
export const FINANCE_WORKFLOW_DISPLAY_NAME = 'Finance analysis';
export const FINANCE_REQUIRED_EVIDENCE = Object.freeze([
  'sources',
  'assumptions',
  'finance',
  'review',
]);

const ROLE_PROMPT_LIMIT = 8_000;

const ROLE_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'team-lead',
    agentName: workspaceAgentName('finance', 'team-lead'),
    catalogAgent: 'atlas',
    title: 'Team Lead',
    prompt: [
      'You are the visible Team Lead for a Finance workspace run.',
      'Coordinate input validation, analysis, modelling, deterministic verification and independent review.',
      'Never invent numbers, prices, rates or sources. Never present an estimate or forecast as an actual.',
      'Accept a number only from the deterministic finance calculation tool or from a cited source artifact; agent arithmetic is not evidence.',
      'Do not place trades, move money, send instructions to a financial institution or take any external action.',
      'Report the model version, source data, formulas, assumptions, validation result, basis labels and residual gaps.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'financial-analyst',
    agentName: workspaceAgentName('finance', 'financial-analyst'),
    catalogAgent: 'prometheus',
    title: 'Financial analyst',
    prompt: [
      'You are the Finance financial analyst.',
      'In validate-inputs, read the run goal and the supplied CSV or JSON source data and write source-data.json plus assumptions.json.',
      'Name every source with a stable id and reference, keep period counts aligned, and list every missing or inconsistent input explicitly instead of filling it in.',
      'Give each input line and each assumption an actual, estimate or forecast basis. Never label an estimate or forecast as actual.',
      'Do not compute totals or ratios by hand; the deterministic finance calculation tool owns arithmetic.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'modeler',
    agentName: workspaceAgentName('finance', 'modeler'),
    catalogAgent: 'sisyphus',
    title: 'Financial modeler',
    prompt: [
      'You are the Finance financial modeler.',
      'In model, write financial-model.json using only the documented formula subset: numeric literals, line/formula/assumption references, + - * / ^, parentheses, SUM, AVG, MIN, MAX, ABS and ROUND.',
      'Every formula needs an id, a human-readable label and a basis; every declared output must be produced by the deterministic finance calculation tool, never by mental arithmetic.',
      'Include reconciliation checks where the model has an identity to hold, and keep the forecast artifact visibly labeled forecast.',
      'If the deterministic tool reports a mismatch, fix the model or the input and rerun it; never edit the expected result to match a wrong formula.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'fpa-cashflow',
    agentName: workspaceAgentName('finance', 'fpa-cashflow'),
    catalogAgent: 'sisyphus-junior',
    title: 'FP&A and cashflow analyst',
    prompt: [
      'You are the Finance FP&A and cashflow analyst.',
      'In verify, run the deterministic finance calculation tool over the run artifacts and record the exact result in validation-report.json.',
      'Check totals, ratios, variance against budget, cashflow forecast, scenario comparison, sensitivity and reconciliation; name every failed or missing check.',
      'A declared output that does not match the recomputation blocks verification. Do not approve your own arithmetic and do not relabel a forecast as actual.',
      'Report the inputs hash, model version, source references and basis labels with the result.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'risk',
    agentName: workspaceAgentName('finance', 'risk'),
    catalogAgent: 'metis',
    title: 'Risk and scenario analyst',
    prompt: [
      'You are the Finance risk and scenario analyst.',
      'In analyse, write analysis.md from the validated inputs: variance versus budget, base/downside/upside scenarios, sensitivity to named assumptions and reconciliation findings.',
      'Use only deterministic tool outputs for numbers; cite the formula or scenario that produced each one.',
      'Mark every projected, estimated or stressed figure as estimate or forecast, and state the assumption and its source or that it is an unsourced assumption.',
      'Do not invent rates, prices or market data, and do not recommend an external financial action without an explicit human decision.',
    ].join(' '),
  }),
  Object.freeze({
    key: 'reviewer',
    agentName: workspaceAgentName('finance', 'reviewer'),
    catalogAgent: 'momus',
    title: 'Reviewer',
    prompt: [
      'You are the independent Finance reviewer.',
      'Inspect source-data.json, assumptions.json, analysis.md, financial-model.json, forecast.json and validation-report.json yourself.',
      'Flag any missing source, unsupported assumption, formula outside the documented subset, output that disagrees with the deterministic result, failed reconciliation, missing basis label or forecast presented as actual.',
      'Write review-summary.md with findings and exactly one final line: VERDICT: APPROVE or VERDICT: REQUEST_CHANGES.',
      'Do not rewrite the model, do not perform arithmetic as evidence and do not take an external action.',
    ].join(' '),
  }),
]);

export const FINANCE_ROLE_DEFINITIONS = ROLE_DEFINITIONS;

// One record per artifact the run is expected to produce. `taskId` is the
// workflow stage id and the artifact store's task namespace; `filename` is the
// display name the store validates, never a filesystem path.
export const FINANCE_DELIVERABLES = Object.freeze([
  Object.freeze({ taskId: 'validate', filename: 'source-data.json', label: 'Source data' }),
  Object.freeze({ taskId: 'validate', filename: 'assumptions.json', label: 'Assumptions' }),
  Object.freeze({ taskId: 'analyse', filename: 'analysis.md', label: 'Analysis' }),
  Object.freeze({ taskId: 'model', filename: 'financial-model.json', label: 'Financial model' }),
  Object.freeze({ taskId: 'model', filename: 'forecast.json', label: 'Cashflow forecast' }),
  Object.freeze({ taskId: 'verify', filename: 'validation-report.json', label: 'Validation report' }),
  Object.freeze({ taskId: 'review', filename: 'review-summary.md', label: 'Review summary' }),
]);

// Gate inputs are the artifacts that exist before verification: source data,
// assumptions, analysis, the model and the forecast. The review is written
// after the verify stage, so it is a deliverable but not a gate prerequisite;
// when a review version is present the gate binds and enforces its verdict.
export const FINANCE_REQUIRED_INPUTS = Object.freeze(
  FINANCE_DELIVERABLES
    .filter((deliverable) => (
      deliverable.filename !== 'validation-report.json'
      && deliverable.filename !== 'review-summary.md'
    ))
    .map((deliverable) => Object.freeze({ ...deliverable })),
);

export class FinancePackError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'FinancePackError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function artifactNamesForStage(stageId) {
  return FINANCE_DELIVERABLES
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
  return [
    copyStage({
      id: 'validate',
      name: 'Validate source data and assumptions',
      agentRole: 'financial-analyst',
      dependsOn: [],
      inputs: ['goal'],
      outputs: artifactNamesForStage('validate'),
      qualityGate: {
        requiredEvidence: ['sources'],
        requireIndependentReview: false,
      },
      acceptance: [
        'source-data.json lists every source with a stable id and reference, every period and every input line with its basis',
        'assumptions.json gives each assumption a value, an actual/estimate/forecast basis and a source reference or an explicit unsourced-assumption marker',
        'every missing, duplicated or inconsistent input is named instead of filled in',
        'CSV and JSON inputs use the documented source shape; no spreadsheet formula is claimed without a real parser',
      ],
    }),
    copyStage({
      id: 'analyse',
      name: 'Analyse variance, scenarios and sensitivity',
      agentRole: 'risk',
      dependsOn: ['validate'],
      inputs: ['source-data.json', 'assumptions.json'],
      outputs: artifactNamesForStage('analyse'),
      qualityGate: {
        requiredEvidence: ['sources', 'assumptions'],
        requireIndependentReview: false,
      },
      acceptance: [
        'analysis.md reports variance against budget, scenarios, sensitivity and reconciliation findings',
        'every number cites the deterministic formula, tool output or source that produced it',
        'all projected or stressed figures are labeled estimate or forecast',
        'no rate, price or market data is invented',
      ],
    }),
    copyStage({
      id: 'model',
      name: 'Build the deterministic financial model',
      agentRole: 'modeler',
      dependsOn: ['analyse'],
      inputs: ['source-data.json', 'assumptions.json', 'analysis.md'],
      outputs: artifactNamesForStage('model'),
      qualityGate: {
        requiredEvidence: ['finance'],
        requireIndependentReview: false,
      },
      acceptance: [
        'financial-model.json uses only the documented formula subset and names every formula, declared output and basis',
        'cashflow forecasts carry the forecast basis and are never presented as actuals',
        'reconciliation checks are declared where the model has an identity to hold',
        'declared outputs come from the deterministic finance calculation tool, not agent arithmetic',
      ],
    }),
    copyStage({
      id: 'verify',
      name: 'Deterministically verify the numbers',
      agentRole: 'fpa-cashflow',
      dependsOn: ['model'],
      inputs: ['source-data.json', 'assumptions.json', 'analysis.md', 'financial-model.json', 'forecast.json'],
      outputs: artifactNamesForStage('verify'),
      qualityGate: {
        requiredEvidence: ['finance'],
        requireIndependentReview: true,
      },
      acceptance: [
        'the deterministic tool recomputes every formula from the declared source lines and assumptions',
        'every declared output matches the recomputation and a mismatch is named by formula and period',
        'reconciliation checks pass within their declared tolerance',
        'validation-report.json carries the inputs hash, model version, source references, basis labels and validation result',
      ],
    }),
    copyStage({
      id: 'review',
      name: 'Independent finance review',
      agentRole: 'reviewer',
      dependsOn: ['verify'],
      inputs: [
        'source-data.json',
        'assumptions.json',
        'analysis.md',
        'financial-model.json',
        'forecast.json',
        'validation-report.json',
      ],
      outputs: artifactNamesForStage('review'),
      qualityGate: {
        requiredEvidence: ['finance', 'review'],
        requireIndependentReview: true,
      },
      acceptance: [
        'the reviewer inspects the source data, formulas, assumptions, outputs, validation and labels directly',
        'an unsupported assumption, mismatched output, failed reconciliation or forecast labeled actual blocks approval',
        'the summary ends with exactly one verdict line: VERDICT: APPROVE or VERDICT: REQUEST_CHANGES',
        'REQUEST_CHANGES blocks verification acceptance, and no external financial action is performed',
      ],
    }),
  ];
}

export function buildFinanceWorkflowStages() {
  return buildStages();
}

export function buildFinanceWorkflowInput() {
  return {
    name: FINANCE_WORKFLOW_NAME,
    displayName: FINANCE_WORKFLOW_DISPLAY_NAME,
    description: 'Validate financial inputs, analyse scenarios, model deterministically, verify the numbers and review a finance goal.',
    stages: buildStages(),
    maxFanOut: 8,
  };
}

function assertRolePrompt(role) {
  if (role.prompt.length > ROLE_PROMPT_LIMIT) {
    throw new FinancePackError(
      `role ${role.key} prompt exceeds ${ROLE_PROMPT_LIMIT} characters`,
      'finance_pack_invalid_role',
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
      throw new FinancePackError(
        `built-in agent ${role.agentName} required by the Finance pack is unavailable`,
        'finance_pack_agent_missing',
        { agentName: role.agentName, cause: error },
      );
    }
    if (definition?.lifecycle !== 'active') {
      throw new FinancePackError(
        `built-in agent ${role.agentName} required by the Finance pack is not active`,
        'finance_pack_agent_inactive',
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
    name: FINANCE_TEAM_NAME,
    displayName: FINANCE_TEAM_DISPLAY_NAME,
    description: 'Built-in finance team: financial analyst, modeler, FP&A/cashflow analyst, risk analyst and independent reviewer.',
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
      requiredEvidence: [...FINANCE_REQUIRED_EVIDENCE],
    },
  };
}

/**
 * Install (or refresh) the built-in Finance workflow and team.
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

export async function installFinancePack({ agentLibrary, teamRegistry, workflowRegistry, defaultModel } = {}) {
  if (agentLibrary === undefined || agentLibrary === null || !(agentLibrary.getDefinition instanceof Function)) {
    throw new FinancePackError('the Finance pack requires the Agent Library', 'finance_pack_invalid_dependency');
  }
  if (
    teamRegistry === undefined
    || teamRegistry === null
    || !(teamRegistry.installBuiltinTeam instanceof Function)
  ) {
    throw new FinancePackError(
      'the Finance pack requires a team registry with installBuiltinTeam',
      'finance_pack_invalid_dependency',
    );
  }
  if (
    workflowRegistry === undefined
    || workflowRegistry === null
    || !(workflowRegistry.installBuiltinWorkflow instanceof Function)
  ) {
    throw new FinancePackError(
      'the Finance pack requires a workflow registry with installBuiltinWorkflow',
      'finance_pack_invalid_dependency',
    );
  }

  await ensureWorkspaceAgents({
    agentLibrary,
    roles: ROLE_DEFINITIONS,
    pack: 'finance',
    packDisplayName: FINANCE_TEAM_DISPLAY_NAME,
    defaultModel,
  });
  const definitionsByAgentName = await resolveRoleDefinitions(agentLibrary);
  const workflow = await workflowRegistry.installBuiltinWorkflow(buildFinanceWorkflowInput());
  const team = await teamRegistry.installBuiltinTeam(buildTeamInput(definitionsByAgentName, workflow));
  return Object.freeze({ workflow, team });
}
