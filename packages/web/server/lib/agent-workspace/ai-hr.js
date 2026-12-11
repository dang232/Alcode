/**
 * AI HR — deterministic capability discovery over the Agent Library.
 *
 * AI HR is a first-class native agent (`AI_HR_AGENT_NAME`) whose visible
 * session is created through the canonical `sessions.js` factory when agent
 * work is required. Discovery itself is deterministic server code: it reads
 * the task-19 library and its immutable snapshots and returns one of
 * `reuse`, `add-instance` or `gap` with reasons. It never writes the library
 * index, a snapshot, a config file or a second search index.
 *
 * The service is deliberately read-only. A fresh library that has never been
 * initialized is an empty library (a gap), not a reason to seed during a
 * search; initialization remains the Agent Library's own write path.
 */

import { z } from 'zod';

import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import { AI_HR_AGENT_NAME } from '../agents/omo-native-catalog.bundle.js';
import { createWorkspaceSession } from './sessions.js';
import { createSharedEnvironmentSessionClient } from './tool-environment.js';

export { AI_HR_AGENT_NAME };

const AI_HR_DISCOVERY_VERSION = 1;

export const AI_HR_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_agent_hr_request',
  emptyCapabilityRequest: 'empty_capability_request',
  aiHrUnavailable: 'ai_hr_unavailable',
});

export class AgentHrError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AgentHrError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const invalid = (message) => new AgentHrError(AI_HR_ERROR_CODES.invalidRequest, message);

const REUSE_THRESHOLD = 0.55;
const NEAR_DUPLICATE_THRESHOLD = 0.85;
const DEFAULT_MAX_CANDIDATES = 10;

const FACET_WEIGHTS = Object.freeze({
  tags: 3,
  domains: 2,
  skills: 2,
  text: 3,
  output: 2,
  instructions: 2,
});

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into',
  'is', 'it', 'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'with',
]);

const NonEmptyStringSchema = z.string().trim().min(1);
const ScopeSchema = z.enum(['builtin', 'organization', 'personal', 'project']);
const OutputContractInputSchema = z.object({
  format: z.enum(['markdown', 'text', 'json', 'files', 'structured']).optional(),
  description: z.string().optional(),
  requiredSections: z.array(NonEmptyStringSchema).optional(),
  requiredArtifacts: z.array(z.union([
    NonEmptyStringSchema,
    z.object({ kind: NonEmptyStringSchema }).passthrough(),
  ])).optional(),
  acceptanceCriteria: z.array(NonEmptyStringSchema).optional(),
}).passthrough();

const SkillInputSchema = z.union([
  NonEmptyStringSchema,
  z.object({
    id: NonEmptyStringSchema,
    version: NonEmptyStringSchema.optional(),
  }).passthrough(),
]);

const DiscoveryRequestSchema = z.object({
  role: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  goal: z.string().optional(),
  query: z.string().optional(),
  capability: z.string().optional(),
  tags: z.array(NonEmptyStringSchema).optional(),
  tag: z.array(NonEmptyStringSchema).optional(),
  capabilities: z.array(NonEmptyStringSchema).optional(),
  domains: z.array(NonEmptyStringSchema).optional(),
  domain: z.array(NonEmptyStringSchema).optional(),
  skills: z.array(SkillInputSchema).optional(),
  skill: z.array(SkillInputSchema).optional(),
  knowledge: z.array(SkillInputSchema).optional(),
  outputContract: OutputContractInputSchema.optional(),
  output: OutputContractInputSchema.optional(),
  scopes: z.array(ScopeSchema).optional(),
  scope: ScopeSchema.optional(),
  overloaded: z.boolean().optional(),
  requiresAdditionalInstance: z.boolean().optional(),
  includeSelf: z.boolean().optional(),
  maxCandidates: z.number().int().positive().max(100).optional(),
  minScore: z.number().min(0).max(1).optional(),
  proposal: z.object({
    agentName: NonEmptyStringSchema.optional(),
    displayName: NonEmptyStringSchema.optional(),
    role: NonEmptyStringSchema.optional(),
    description: z.string().optional(),
    instructions: z.string().optional(),
    tags: z.array(NonEmptyStringSchema).optional(),
    domains: z.array(NonEmptyStringSchema).optional(),
    skills: z.array(SkillInputSchema).optional(),
    knowledge: z.array(SkillInputSchema).optional(),
    outputContract: OutputContractInputSchema.optional(),
  }).passthrough().optional(),
}).passthrough();

const SessionRequestSchema = z.object({
  parentSessionID: NonEmptyStringSchema.optional(),
  parentSessionId: NonEmptyStringSchema.optional(),
  parent: z.object({
    sessionID: NonEmptyStringSchema.optional(),
    id: NonEmptyStringSchema.optional(),
  }).passthrough().optional(),
  title: NonEmptyStringSchema.optional(),
  prompt: NonEmptyStringSchema.optional(),
  worktreeDirectory: NonEmptyStringSchema.optional(),
  run: z.object({}).passthrough().optional(),
  task: z.object({}).passthrough().optional(),
}).passthrough();

const unwrapEnvelope = (input) => (
  isPlainObject(input) && isPlainObject(input.request) ? input.request : input
);

const parseWith = (schema, input, label) => {
  const parsed = schema.safeParse(unwrapEnvelope(input));
  if (!parsed.success) {
    throw invalid(`${label} is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
};

const collectArray = (value) => (Array.isArray(value) ? value : []);

const lower = (value) => value.toLowerCase();

const uniqueLower = (values) => {
  const out = [];
  for (const value of values) {
    const text = asNonEmptyString(value);
    if (text === null) continue;
    const normalized = lower(text);
    if (!out.includes(normalized)) out.push(normalized);
  }
  out.sort();
  return out;
};

const splitTokens = (value) => {
  const text = asNonEmptyString(value);
  if (text === null) return [];
  return lower(text).match(/[\p{L}\p{N}]+/gu) ?? [];
};

const normalizeToken = (token) => {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 3 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('er')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
};

const tokenSet = (values) => {
  const out = new Set();
  for (const value of values) {
    for (const token of splitTokens(value)) {
      out.add(token);
      out.add(normalizeToken(token));
    }
  }
  return out;
};

const tokenMatches = (queryToken, candidateTokens) => {
  const normalized = normalizeToken(queryToken);
  if (candidateTokens.has(normalized)) return true;
  if (queryToken.length < 4) return false;
  for (const candidate of candidateTokens) {
    if (candidate.length < 4) continue;
    if (candidate.startsWith(normalized) || normalized.startsWith(candidate)) return true;
  }
  return false;
};

const textCoverage = (queryTokens, candidateTokens) => {
  if (queryTokens.length === 0) return null;
  const matched = queryTokens.filter((token) => tokenMatches(token, candidateTokens));
  return matched.length / queryTokens.length;
};

const ratio = (requested, matches) => {
  if (requested.length === 0) return null;
  return matches / requested.length;
};

const normalizeOutputContract = (contract) => {
  if (!isPlainObject(contract)) return null;
  const format = asNonEmptyString(contract.format);
  const sections = uniqueLower(collectArray(contract.requiredSections));
  const artifacts = uniqueLower(
    collectArray(contract.requiredArtifacts).map((entry) => (isPlainObject(entry) ? entry.kind : entry)),
  );
  const criteria = uniqueLower(collectArray(contract.acceptanceCriteria));
  const description = asNonEmptyString(contract.description);
  const output = {
    format: format === null ? null : lower(format),
    sections,
    artifacts,
    criteriaTokens: uniqueLower(criteria.flatMap(splitTokens)),
    descriptionTokens: uniqueLower(splitTokens(description)),
  };
  const hasContent = output.format !== null
    || sections.length > 0
    || artifacts.length > 0
    || output.criteriaTokens.length > 0
    || output.descriptionTokens.length > 0;
  return hasContent ? output : null;
};

const refIds = (refs) => collectArray(refs).map((entry) => (isPlainObject(entry) ? entry.id : entry));

const buildFacets = (request) => {
  const tags = uniqueLower([
    ...collectArray(request.tags),
    ...collectArray(request.tag),
    ...collectArray(request.capabilities),
  ]);
  const domains = uniqueLower([...collectArray(request.domains), ...collectArray(request.domain)]);
  const skillIds = uniqueLower([
    ...refIds(request.skills),
    ...refIds(request.skill),
    ...refIds(request.knowledge),
  ]);
  const textParts = [
    asNonEmptyString(request.role),
    asNonEmptyString(request.agentName),
    asNonEmptyString(request.displayName),
    asNonEmptyString(request.description),
    asNonEmptyString(request.goal),
    asNonEmptyString(request.query),
    asNonEmptyString(request.capability),
    asNonEmptyString(request.instructions),
  ].filter((value) => value !== null);
  const textTokens = uniqueLower(textParts.flatMap(splitTokens))
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
  const output = normalizeOutputContract(request.outputContract ?? request.output);
  const scopes = uniqueLower([
    ...collectArray(request.scopes),
    asNonEmptyString(request.scope),
  ]);
  return {
    tags,
    domains,
    skillIds,
    textTokens,
    output,
    scopes,
    textParts,
  };
};

const withProposalFacets = (request) => {
  const proposal = request.proposal;
  if (proposal === undefined || proposal === null) return request;
  const merged = {
    ...request,
    tags: [...collectArray(request.tags), ...collectArray(proposal.tags)],
    domains: [...collectArray(request.domains), ...collectArray(proposal.domains)],
    skills: [...collectArray(request.skills), ...collectArray(proposal.skills)],
    knowledge: [...collectArray(request.knowledge), ...collectArray(proposal.knowledge)],
  };
  if (request.role === undefined && proposal.role !== undefined) merged.role = proposal.role;
  if (request.description === undefined && proposal.description !== undefined) {
    merged.description = proposal.description;
  }
  if (request.instructions === undefined && proposal.instructions !== undefined) {
    merged.instructions = proposal.instructions;
  }
  if (request.outputContract === undefined && proposal.outputContract !== undefined) {
    merged.outputContract = proposal.outputContract;
  }
  return merged;
};

const hasCapabilityFacet = (facets) => facets.tags.length > 0
  || facets.domains.length > 0
  || facets.skillIds.length > 0
  || facets.textTokens.length > 0
  || facets.output !== null;

const definitionOutput = (definition) => normalizeOutputContract(definition.outputContract);

const candidateTextTokens = (definition, snapshot) => {
  const values = [
    definition.agentName,
    definition.displayName,
    definition.description,
    ...collectArray(definition.tags),
    ...collectArray(definition.domains),
  ];
  if (snapshot !== null) {
    values.push(
      snapshot.instructions,
      ...refIds(snapshot.skills),
      ...refIds(snapshot.knowledge),
      ...collectArray(snapshot.tags),
      ...collectArray(snapshot.domains),
    );
    const output = normalizeOutputContract(snapshot.outputContract);
    if (output !== null) {
      values.push(
        output.format,
        ...output.sections,
        ...output.artifacts,
        ...output.criteriaTokens,
        ...output.descriptionTokens,
      );
    }
  }
  return tokenSet(values);
};

const outputCoverage = (requested, candidate) => {
  if (requested === null) return null;
  if (candidate === null) return { coverage: 0, missing: ['output'] };
  const checks = [];
  const missing = [];
  if (requested.format !== null) {
    checks.push(candidate.format === requested.format);
    if (candidate.format !== requested.format) missing.push(`output.format:${requested.format}`);
  }
  for (const section of requested.sections) {
    const matched = candidate.sections.includes(section);
    checks.push(matched);
    if (!matched) missing.push(`output.section:${section}`);
  }
  for (const artifact of requested.artifacts) {
    const matched = candidate.artifacts.includes(artifact);
    checks.push(matched);
    if (!matched) missing.push(`output.artifact:${artifact}`);
  }
  const criteriaCoverage = textCoverage(requested.criteriaTokens, new Set(candidate.criteriaTokens));
  if (criteriaCoverage !== null) {
    checks.push(criteriaCoverage);
    if (criteriaCoverage < 1) missing.push('output.acceptanceCriteria');
  }
  const descriptionCoverage = textCoverage(requested.descriptionTokens, new Set(candidate.descriptionTokens));
  if (descriptionCoverage !== null) {
    checks.push(descriptionCoverage);
    if (descriptionCoverage < 1) missing.push('output.description');
  }
  if (checks.length === 0) return null;
  return {
    coverage: checks.reduce((total, value) => total + value, 0) / checks.length,
    missing,
  };
};

const scoreCandidate = (definition, snapshot, facets, options = {}) => {
  const tags = new Set(uniqueLower(collectArray(definition.tags)));
  const domains = new Set(uniqueLower(collectArray(definition.domains)));
  const skillIds = new Set(uniqueLower([
    ...(snapshot === null ? [] : refIds(snapshot.skills)),
    ...(snapshot === null ? [] : refIds(snapshot.knowledge)),
  ]));
  const textTokens = candidateTextTokens(definition, snapshot);
  const candidateOutput = definitionOutput(definition) ?? (
    snapshot === null ? null : normalizeOutputContract(snapshot.outputContract)
  );

  const components = [];
  const matched = [];
  const missing = [];
  const add = (name, weight, coverage, missingNames) => {
    if (coverage === null) return;
    components.push({ weight, coverage });
    if (coverage > 0) matched.push(name);
    for (const item of missingNames) missing.push(item);
  };

  const tagHits = facets.tags.filter((tag) => tags.has(tag));
  add('tags', FACET_WEIGHTS.tags, ratio(facets.tags, tagHits.length),
    facets.tags.filter((tag) => !tags.has(tag)).map((tag) => `tag:${tag}`));

  const domainHits = facets.domains.filter((domain) => domains.has(domain));
  add('domains', FACET_WEIGHTS.domains, ratio(facets.domains, domainHits.length),
    facets.domains.filter((domain) => !domains.has(domain)).map((domain) => `domain:${domain}`));

  const skillHits = facets.skillIds.filter((skill) => (
    skillIds.has(skill)
    || [...skillIds].some((candidate) => candidate.includes(skill) || skill.includes(candidate))
  ));
  add('skills', FACET_WEIGHTS.skills, ratio(facets.skillIds, skillHits.length),
    facets.skillIds.filter((skill) => !skillHits.includes(skill)).map((skill) => `skill:${skill}`));

  const text = textCoverage(facets.textTokens, textTokens);
  add('text', FACET_WEIGHTS.text, text,
    facets.textTokens.filter((token) => !tokenMatches(token, textTokens)).map((token) => `text:${token}`));

  const output = outputCoverage(facets.output, candidateOutput);
  add('output', FACET_WEIGHTS.output, output?.coverage ?? null, output?.missing ?? []);

  let instructions = null;
  if (options.instructionsTokens !== null && options.instructionsTokens !== undefined) {
    if (options.instructionsTokens.length > 0) {
      instructions = textCoverage(options.instructionsTokens, textTokens);
      add('instructions', FACET_WEIGHTS.instructions, instructions,
        options.instructionsTokens.filter((token) => !tokenMatches(token, textTokens))
          .map((token) => `instructions:${token}`));
    }
  }

  if (components.length === 0) {
    return { score: 0, matched, missing };
  }
  const totalWeight = components.reduce((total, entry) => total + entry.weight, 0);
  const points = components.reduce((total, entry) => total + entry.weight * entry.coverage, 0);
  return {
    score: Number((points / totalWeight).toFixed(4)),
    matched,
    missing: uniqueLower(missing),
  };
};

const candidateView = (definition, snapshot, scoring) => ({
  agentName: definition.agentName,
  definitionId: definition.id,
  displayName: definition.displayName,
  description: definition.description ?? null,
  scope: definition.scope,
  lifecycle: definition.lifecycle,
  definitionVersion: definition.definitionVersion,
  snapshotId: definition.currentSnapshotId,
  snapshotHash: definition.currentSnapshotHash,
  evaluationStatus: definition.evaluationStatus,
  tags: [...definition.tags],
  domains: [...definition.domains],
  outputContract: definition.outputContract,
  snapshotAvailable: snapshot !== null,
  score: scoring.score,
  matched: scoring.matched,
  missing: scoring.missing,
});

const compareCandidates = (left, right) => {
  if (right.score !== left.score) return right.score - left.score;
  if (left.agentName !== right.agentName) return left.agentName < right.agentName ? -1 : 1;
  if (left.definitionId !== right.definitionId) return left.definitionId < right.definitionId ? -1 : 1;
  return 0;
};

const gapRecord = (reason, facets, candidateCount) => ({
  reason,
  required: {
    tags: [...facets.tags],
    domains: [...facets.domains],
    skills: [...facets.skillIds],
    text: [...facets.textParts],
    outputContract: facets.output,
  },
  missing: uniqueLower([
    ...facets.tags.map((tag) => `tag:${tag}`),
    ...facets.domains.map((domain) => `domain:${domain}`),
    ...facets.skillIds.map((skill) => `skill:${skill}`),
    ...facets.textTokens.map((token) => `text:${token}`),
    ...(facets.output === null ? [] : ['output']),
  ]),
  candidateCount,
});

const proposalCheck = ({ proposal, definitions, snapshots }) => {
  if (proposal === undefined || proposal === null) return null;
  const proposedName = asNonEmptyString(proposal.agentName);
  if (proposedName !== null) {
    const sameName = definitions.find((definition) => definition.agentName === proposedName);
    if (sameName !== undefined) {
      return {
        rejected: true,
        reason: 'agent_name_exists',
        matchedAgentName: sameName.agentName,
        matchedDefinitionId: sameName.id,
        score: 1,
      };
    }
  }
  const facets = buildFacets(proposal);
  if (!hasCapabilityFacet(facets)) return null;
  const instructionsTokens = uniqueLower(splitTokens(proposal.instructions))
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
  let best = null;
  for (const definition of definitions) {
    if (definition.lifecycle === 'archived') continue;
    const snapshot = snapshots.get(definition.id) ?? null;
    const scoring = scoreCandidate(definition, snapshot, facets, {
      instructionsTokens,
    });
    if (best === null || compareCandidates(scoring, best.scoring) < 0) {
      best = { definition, snapshot, scoring };
    }
  }
  if (best === null || best.scoring.score < NEAR_DUPLICATE_THRESHOLD) {
    return {
      rejected: false,
      reason: null,
      matchedAgentName: best?.definition.agentName ?? null,
      matchedDefinitionId: best?.definition.id ?? null,
      score: best?.scoring.score ?? 0,
    };
  }
  return {
    rejected: true,
    reason: 'near_duplicate',
    matchedAgentName: best.definition.agentName,
    matchedDefinitionId: best.definition.id,
    score: best.scoring.score,
  };
};

const snapshotWarnings = (definition, error) => {
  const message = error instanceof Error ? error.message : String(error);
  return `snapshot ${definition.agentName}/${definition.currentSnapshotId}: ${message}`;
};

/**
 * Pure discovery decision over already-loaded definitions and snapshots.
 * `snapshots` is a Map<definitionId, AgentDefinitionSnapshot>.
 */
export const discoverAgentCapability = (input) => {
  if (!isPlainObject(input)) throw invalid('a discovery request is required');
  const request = parseWith(DiscoveryRequestSchema, input.request ?? input, 'AI HR discovery request');
  const definitions = Array.isArray(input.definitions) ? input.definitions : [];
  const snapshots = input.snapshots instanceof Map ? input.snapshots : new Map();
  const warnings = Array.isArray(input.warnings) ? [...input.warnings] : [];
  const facets = buildFacets(withProposalFacets(request));
  if (!hasCapabilityFacet(facets)) {
    throw new AgentHrError(
      AI_HR_ERROR_CODES.emptyCapabilityRequest,
      'AI HR discovery needs at least one capability facet',
    );
  }

  const includeSelf = request.includeSelf === true;
  const scopes = facets.scopes;
  const eligible = definitions.filter((definition) => {
    if (definition.lifecycle !== 'active') return false;
    if (!includeSelf && definition.agentName === AI_HR_AGENT_NAME) return false;
    if (scopes.length > 0 && !scopes.includes(lower(definition.scope))) return false;
    return true;
  });

  const instructionsTokens = request.proposal === undefined
    ? null
    : uniqueLower(splitTokens(request.proposal.instructions))
      .filter((token) => token.length > 1 && !STOPWORDS.has(token));

  const ranked = eligible
    .map((definition) => {
      const snapshot = snapshots.get(definition.id) ?? null;
      const scoring = scoreCandidate(definition, snapshot, facets, { instructionsTokens });
      return candidateView(definition, snapshot, scoring);
    })
    .sort(compareCandidates);

  const threshold = request.minScore ?? REUSE_THRESHOLD;
  const maxCandidates = request.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const top = ranked[0] ?? null;
  const duplicateCheck = proposalCheck({ proposal: request.proposal, definitions, snapshots });
  const overloaded = request.overloaded === true || request.requiresAdditionalInstance === true;

  let decision;
  let reason;
  let candidate = null;
  let gap = null;

  if (duplicateCheck !== null && duplicateCheck.rejected) {
    decision = overloaded ? 'add-instance' : 'reuse';
    reason = overloaded ? 'capable_agent_overloaded' : duplicateCheck.reason;
    const duplicate = ranked.find((entry) => entry.definitionId === duplicateCheck.matchedDefinitionId);
    candidate = duplicate ?? {
      agentName: duplicateCheck.matchedAgentName,
      definitionId: duplicateCheck.matchedDefinitionId,
      score: duplicateCheck.score,
      lifecycle: definitions.find((entry) => entry.id === duplicateCheck.matchedDefinitionId)?.lifecycle ?? null,
      snapshotAvailable: snapshots.has(duplicateCheck.matchedDefinitionId),
      matched: [],
      missing: [],
    };
  } else if (top !== null && top.score >= threshold) {
    decision = overloaded ? 'add-instance' : 'reuse';
    reason = overloaded ? 'capable_agent_overloaded' : 'capable_agent_exists';
    candidate = top;
  } else {
    decision = 'gap';
    reason = definitions.length === 0 ? 'empty_library' : 'missing_coverage';
    gap = gapRecord(reason, facets, ranked.length);
  }

  const candidates = [...ranked];
  if (candidate !== null && !candidates.some((entry) => entry.definitionId === candidate.definitionId)) {
    candidates.unshift(candidate);
  }

  return {
    version: AI_HR_DISCOVERY_VERSION,
    decision,
    reason,
    candidate,
    candidates: candidates.slice(0, maxCandidates),
    gap,
    duplicateCheck,
    warnings,
  };
};

export const loadDiscoverableLibrary = async (library) => {
  const definitions = await library.listDefinitionsReadOnly();
  if (!Array.isArray(definitions)) {
    throw invalid('the agent library returned no definition list');
  }
  const snapshots = new Map();
  const warnings = [];
  const readSnapshot = library.getSnapshotReadOnly instanceof Function
    ? library.getSnapshotReadOnly
    : library.getSnapshot;
  if (!(readSnapshot instanceof Function)) {
    return { definitions, snapshots, warnings };
  }
  for (const definition of definitions) {
    try {
      const snapshot = await readSnapshot.call(library, definition.id, definition.currentSnapshotId);
      snapshots.set(definition.id, snapshot);
    } catch (error) {
      warnings.push(snapshotWarnings(definition, error));
    }
  }
  return { definitions, snapshots, warnings };
};

const sessionParentID = (request) => asNonEmptyString(request.parentSessionID)
  ?? asNonEmptyString(request.parentSessionId)
  ?? asNonEmptyString(request.parent?.sessionID)
  ?? asNonEmptyString(request.parent?.id);

const aiHrSnapshotContent = (snapshot) => ({
  snapshotId: snapshot.snapshotId,
  contentHash: snapshot.contentHash,
  content: snapshot,
});

/**
 * Build the AI HR service over one Agent Library.
 *
 * `search`/`discover` never write. `openSession` creates the visible AI HR
 * native session through the canonical factory and the shared tool/MCP
 * environment; it does not prompt the model unless the caller supplies a
 * prompt, so opening an HR session cannot spend model tokens by itself.
 */
export const createAiHrService = (input = {}) => {
  const library = input.library;
  if (!isPlainObject(library) || !(library.listDefinitionsReadOnly instanceof Function)) {
    throw invalid('the agent library must expose listDefinitionsReadOnly');
  }
  const openCodeSessionClient = input.openCodeSessionClient;
  const workspaceDirectory = asNonEmptyString(input.workspaceDirectory);
  const readConfigs = input.readConfigs;

  const search = async (request) => {
    const loaded = await loadDiscoverableLibrary(library);
    return discoverAgentCapability({
      request: unwrapEnvelope(request),
      definitions: loaded.definitions,
      snapshots: loaded.snapshots,
      warnings: loaded.warnings,
    });
  };

  const openSession = async (rawRequest) => {
    if (!(openCodeSessionClient instanceof Function)) {
      throw invalid('an openCodeSessionClient is required to open the AI HR session');
    }
    if (workspaceDirectory === null) {
      throw invalid('a workspace directory is required to open the AI HR session');
    }
    const request = parseWith(SessionRequestSchema, rawRequest, 'AI HR session request');
    const parentSessionID = sessionParentID(request);
    if (parentSessionID === null) throw invalid('the parent session identity is required');

    let definition;
    let snapshot;
    try {
      definition = await library.getDefinition(AI_HR_AGENT_NAME);
      snapshot = await library.getSnapshot(definition.id, definition.currentSnapshotId);
    } catch (error) {
      throw new AgentHrError(
        AI_HR_ERROR_CODES.aiHrUnavailable,
        `the built-in AI HR agent is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const sharedEnvironmentInput = {
      workspaceDirectory,
      openCodeSessionClient,
    };
    if (readConfigs !== undefined) sharedEnvironmentInput.readConfigs = readConfigs;
    const wrappedClient = createSharedEnvironmentSessionClient(sharedEnvironmentInput);
    const sessionInput = {
      openCodeSessionClient: wrappedClient,
      workspaceDirectory,
      parent: { sessionID: parentSessionID },
      title: request.title ?? 'AI HR',
      agent: AI_HR_AGENT_NAME,
      model: snapshot.model,
      definition: aiHrSnapshotContent(snapshot),
      run: request.run ?? {},
      task: request.task ?? {},
    };
    if (request.prompt !== undefined) sessionInput.prompt = request.prompt;
    if (request.worktreeDirectory !== undefined) sessionInput.worktreeDirectory = request.worktreeDirectory;

    const session = await createWorkspaceSession(sessionInput);
    return {
      sessionID: session.sessionID,
      parentID: session.parentID,
      title: session.title,
      directory: session.directory,
      selectionAgent: session.selectionAgent,
      selectionModel: session.selectionModel,
      actualAgent: session.actualAgent,
      actualModel: session.actualModel,
      visible: true,
      definition: {
        definitionId: definition.id,
        snapshotId: definition.currentSnapshotId,
        snapshotHash: definition.currentSnapshotHash,
        definitionVersion: definition.definitionVersion,
        agentName: definition.agentName,
      },
    };
  };

  return {
    agentName: AI_HR_AGENT_NAME,
    search,
    discover: search,
    openSession,
  };
};
