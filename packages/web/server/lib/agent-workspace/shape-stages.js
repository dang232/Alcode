/**
 * shape-stages.js — per-shape stage plans for adaptive workspace runs.
 *
 * The software pack ships one fixed 7-stage delivery workflow, which every
 * auto-selected software goal materializes whole — overkill for an analysis
 * ("analyze the repo") and blind to domain duties. This module resolves a
 * run shape (from `shape.js`) into a concrete member subset plus a planner-
 * shaped raw plan, using only roles the pack already materialized. It never
 * invents agents, never edits the installed packs, and returns null whenever
 * shaping does not apply (other packs, explicit teams, or the `full` shape),
 * so the caller falls through to the untouched default path.
 *
 * Mirror notes (deliberate, no cycles): the implementer UI/API signal lists
 * mirror `ROLE_HINTS.software` in `controller.js`, and `toRunModel`
 * normalizes like `toRequestModel` there. `controller.js` owns the canonical
 * copies; if those change, update these mirrors. The software team name comes
 * from `software-pack.js`, which does not import this module.
 */

import { classifyWorkspaceShape } from './shape.js';
import { SOFTWARE_TEAM_NAME } from './software-pack.js';

const UI_SIGNALS = Object.freeze(['ui', 'frontend', 'web', 'component', 'screen', 'style', 'react']);
const API_SIGNALS = Object.freeze(['api', 'backend', 'server', 'endpoint', 'database', 'service']);

const goalTokens = (objective) => (
  String(objective ?? '').toLowerCase().match(/[a-z0-9']+/g) ?? []
);

const countSignals = (tokens, signals) => {
  const set = new Set(tokens);
  return signals.filter((signal) => set.has(signal)).length;
};

/**
 * Pick the single implementer for a `small` shape: the role whose signals
 * the goal matches strictly more often. A tie (or no signal) is not a guess —
 * it returns null and the caller keeps the full workflow.
 */
const pickImplementer = (orderedTokens) => {
  const ui = countSignals(orderedTokens, UI_SIGNALS);
  const api = countSignals(orderedTokens, API_SIGNALS);
  if (ui > api) return 'implementer-ui';
  if (api > ui) return 'implementer-api';
  return null;
};

const toRunModel = (model) => {
  const runModel = { providerID: model.providerID, modelID: model.modelID ?? model.id };
  if (model.variant !== undefined) runModel.variant = model.variant;
  return runModel;
};

const planMember = (member) => {
  const planned = {
    name: member.key,
    agentName: member.agentName,
    model: toRunModel(member.model),
    definition: member.definition,
    role: member.role === 'qa-review' ? 'qa-review' : 'specialist',
  };
  if (member.parameters !== undefined) planned.parameters = member.parameters;
  if (member.prompt !== undefined) planned.prompt = member.prompt;
  return planned;
};

const taskNode = (key, subject, description, owner, acceptanceCriteria, blockedBy = [], tier = 'mid') => {
  const blocks = [];
  return { key, subject, description, owner, acceptanceCriteria, writeScope: [], blocks, blockedBy: [...blockedBy], tier };
};

const linkChain = (tasks) => {
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  for (const task of tasks) {
    for (const parent of task.blockedBy) {
      byKey.get(parent).blocks.push(task.key);
    }
  }
  return tasks;
};

const memberByRole = (members, role) => members.find((member) => member.key === role || member.role === role) ?? null;

const subsetTeamRun = (teamRun, roles) => {
  const members = roles
    .map((role) => memberByRole(teamRun.members, role))
    .filter((member) => member !== null);
  const models = {};
  for (const member of members) {
    models[member.key] = { providerID: member.model.providerID, modelID: member.model.modelID ?? member.model.id };
    if (member.model.variant !== undefined) models[member.key].variant = member.model.variant;
  }
  const sidecarDefinitions = { ...(teamRun.sidecarDefinitions ?? {}) };
  sidecarDefinitions.teamId = teamRun.team.id;
  sidecarDefinitions.agentSnapshotIds = [...new Set([
    teamRun.lead.definition.snapshotId,
    ...members.map((member) => member.definition.snapshotId),
  ])];
  return {
    ...teamRun,
    members,
    models,
    agentNames: [...new Set([teamRun.lead.agentName, ...members.map((member) => member.agentName)])],
    sidecarDefinitions,
    workflow: undefined,
  };
};

const ANALYZE_ROLES = Object.freeze(['architect', 'reviewer']);

const analyzeTasks = () => linkChain([
  taskNode(
    'recon',
    'Reconnoiter the goal area',
    'Collect the evidence-backed brief of reality the goal needs: file counts, representative files, key modules and how they fit. Fan out reads in parallel; invent nothing.',
    'architect',
    ['the brief names real files with counts and representative paths', 'every claim traces to observed repository content'],
    [],
    'mid',
  ),
  taskNode(
    'totalize',
    'Totalize the findings document',
    'Write the one document the goal asked for: what was asked, what was found, evidence pointers, residual risks and what is next.',
    'architect',
    ['the document answers the goal directly', 'evidence, residuals and next steps are named'],
    ['recon'],
    'simple',
  ),
  taskNode(
    'review-brief',
    'Review the findings brief',
    'Inspect the brief for accuracy, unsupported claims and scope drift; approve or request changes with concrete corrections.',
    'reviewer',
    ['every claim in the brief was checked against the evidence', 'REQUEST_CHANGES names concrete corrections'],
    ['totalize'],
    'mid',
  ),
]);

const analyzeSecopsAcceptance = 'threats, affected surfaces and severity are named explicitly';

const smallTasks = (implementer) => linkChain([
  taskNode(
    'plan',
    'Plan the single-slice change',
    'Name the affected surface, the slice, the existing checks that cover it and the rollback. One implementer, one worktree, no parallel slices.',
    'architect',
    ['the plan names the slice, its checks and its rollback'],
    [],
    'mid',
  ),
  taskNode(
    'implement',
    'Implement the slice',
    'Make the change in the isolated worktree and run the focused tests plus the existing typecheck/lint commands for the slice.',
    implementer,
    ['the slice is implemented in the isolated worktree', 'focused tests plus typecheck/lint for the slice pass'],
    ['plan'],
    'mid',
  ),
  taskNode(
    'verify',
    'Verify build, test, type and lint',
    'Run the existing test, build, typecheck and lint commands against the candidate. A failed or missing check blocks review and delivery.',
    'tester',
    ['every existing check against the candidate exits 0', 'a failed or missing check blocks review and delivery'],
    ['implement'],
    'simple',
  ),
  taskNode(
    'review',
    'Independent review',
    'Inspect the patch, the tests and every evidence pointer directly; approve or request changes with concrete findings.',
    'reviewer',
    ['the reviewer did not author the code and inspected the candidate directly', 'REQUEST_CHANGES blocks delivery'],
    ['verify'],
    'mid',
  ),
  taskNode(
    'deliver',
    'Delivery summary and approval',
    'Summarize the patch, check results, review verdict, residual risks and retained work. Push or merge happens only after explicit user approval.',
    'architect',
    ['the summary names the patch, check results, review verdict and residuals', 'push or merge happens only after explicit user approval'],
    ['review'],
    'simple',
  ),
]);

const shapeSummary = (shape) => `${shape.kind}: ${shape.reason}`;

/**
 * Resolve an adaptive plan for an auto-selected run, or null to keep the
 * default path (other packs, explicit teams, `full` shape, or a `small`
 * goal with no clear implementer).
 *
 * @param {object} input
 * @param {object} input.teamRun materialized team run (pack path)
 * @param {object} input.goal run goal (`{ objective }`)
 * @returns {{teamRun, rawPlan, shape} | null}
 */
export const resolveShapePlan = ({ teamRun, goal } = {}) => {
  if (teamRun?.team?.name !== SOFTWARE_TEAM_NAME || !Array.isArray(teamRun?.members)) return null;
  const objective = goal?.objective;
  if (typeof objective !== 'string' || objective.trim().length === 0) return null;
  const shape = classifyWorkspaceShape(objective);
  if (shape.kind === 'full') return null;

  if (shape.kind === 'analyze' || shape.kind === 'secops') {
    const shaped = subsetTeamRun(teamRun, [...ANALYZE_ROLES]);
    if (shaped.members.length !== ANALYZE_ROLES.length) return null;
    const tasks = analyzeTasks();
    if (shape.kind === 'secops') {
      const review = tasks.find((task) => task.key === 'review-brief');
      review.acceptanceCriteria = [...review.acceptanceCriteria, analyzeSecopsAcceptance];
    }
    return {
      teamRun: shaped,
      rawPlan: {
        classification: { strategy: `shape:${shape.kind}`, summary: shapeSummary(shape).slice(0, 4000) },
        team: { name: shaped.team.name, members: shaped.members.map(planMember) },
        tasks,
      },
      shape,
    };
  }

  if (shape.kind === 'small') {
    const implementer = pickImplementer(goalTokens(objective));
    if (implementer === null) return null;
    const roles = ['architect', implementer, 'tester', 'reviewer'];
    const shaped = subsetTeamRun(teamRun, roles);
    if (shaped.members.length !== roles.length) return null;
    return {
      teamRun: shaped,
      rawPlan: {
        classification: { strategy: 'shape:small', summary: shapeSummary(shape).slice(0, 4000) },
        team: { name: shaped.team.name, members: shaped.members.map(planMember) },
        tasks: smallTasks(implementer),
      },
      shape,
    };
  }

  return null;
};
