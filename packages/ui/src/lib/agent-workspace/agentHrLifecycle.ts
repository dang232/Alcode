// Typed client for the AI HR agent lifecycle surface.
//
// The service (`packages/web/server/lib/agent-workspace/lifecycle.js`) owns
// discovery, the Factory evaluation, library versions and the append-only
// audit ledger. This client reads caps/observation/history and performs the
// real lifecycle transitions: improve (new version), rollback (restore a
// version) and retire (archive/disable). A creation also runs through the
// same route; it needs a parent session and a fixture, so the page reports the
// missing prerequisite instead of faking success.

import { z } from 'zod';

import { createAgentWorkspaceHttp, type AgentWorkspaceRequest } from './agentWorkspaceHttp';

const IdSchema = z.string().min(1);

const AgentLifecycleCapsSchema = z.object({
  maxCreationsPerRun: z.number().int().positive(),
  maxCreationsPerWindow: z.number().int().positive(),
  windowMs: z.number().int().positive(),
}).passthrough();

const LibraryDefinitionSchema = z.object({
  id: IdSchema,
  agentName: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  scope: z.enum(['builtin', 'organization', 'personal', 'project']),
  lifecycle: z.enum(['draft', 'active', 'disabled', 'archived']),
  definitionVersion: z.number().int().positive(),
  currentSnapshotId: IdSchema,
  currentSnapshotHash: z.string().min(1),
  tags: z.array(z.string()),
  domains: z.array(z.string()),
  evaluationStatus: z.enum(['unrated', 'pending', 'passed', 'failed']),
  updatedAt: z.number(),
}).passthrough();

const VersionSummarySchema = z.object({
  snapshotId: IdSchema,
  definitionVersion: z.number().int().positive(),
  contentHash: z.string().min(1),
  capturedAt: z.number(),
}).passthrough();

const EvaluationSummarySchema = z.object({
  evaluationId: IdSchema,
  createdAt: z.number(),
  result: z.string(),
  status: z.string(),
  score: z.number(),
  model: z.string().nullable(),
  sourceRevision: z.string().nullable(),
  saved: z.boolean(),
}).passthrough();

const UsageSummarySchema = z.object({
  creationsStarted: z.number().int().nonnegative(),
  creationsSaved: z.number().int().nonnegative(),
  drafts: z.number().int().nonnegative(),
  denied: z.number().int().nonnegative(),
  reused: z.number().int().nonnegative(),
  instantiations: z.number().int().nonnegative(),
  successes: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  tokensUsed: z.number().nonnegative(),
  lastUsedAt: z.number().nullable(),
  failureReasons: z.array(z.string()),
}).passthrough();

const ObservationSchema = z.object({
  definition: LibraryDefinitionSchema,
  versions: z.array(VersionSummarySchema),
  evaluations: z.array(EvaluationSummarySchema),
  usage: UsageSummarySchema,
  latestAuditAt: z.number().nullable(),
  caps: AgentLifecycleCapsSchema,
}).passthrough();

const CapsEnvelopeSchema = z.object({ caps: AgentLifecycleCapsSchema }).passthrough();

const AgentLifecycleAuditSchema = z.object({
  version: z.literal(1),
  auditId: IdSchema,
  at: z.number(),
  event: z.string().min(1),
  status: z.string().min(1),
  runId: z.string().optional(),
  parentSessionID: z.string().optional(),
  hrSessionID: z.string().optional(),
  agentName: z.string().optional(),
  definitionId: z.string().optional(),
  snapshotId: z.string().optional(),
  snapshotHash: z.string().optional(),
  evaluationId: z.string().optional(),
  sessionID: z.string().optional(),
  decision: z.enum(['reuse', 'add-instance', 'gap']).optional(),
  reason: z.string().optional(),
  score: z.number().optional(),
  matchedAgentName: z.string().optional(),
  evaluationStatus: z.enum(['unrated', 'pending', 'passed', 'failed']).optional(),
  scope: z.enum(['builtin', 'organization', 'personal', 'project']).optional(),
  definitionVersion: z.number().int().positive().optional(),
  outcome: z.enum(['success', 'failure', 'cancelled']).optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  failureReason: z.string().optional(),
  message: z.string().optional(),
}).passthrough();

const AuditListSchema = z.object({
  audits: z.array(AgentLifecycleAuditSchema),
  total: z.number().int().nonnegative(),
}).passthrough();

const CreateResultSchema = z.object({
  outcome: z.enum(['saved', 'draft', 'reused']),
  reused: z.boolean(),
  saved: z.boolean(),
  runId: z.string().min(1),
  parentSessionID: z.string().min(1),
  decision: z.enum(['reuse', 'add-instance', 'gap']),
  reason: z.string(),
  hrSession: z.object({ sessionID: z.string().min(1) }).passthrough(),
  definition: LibraryDefinitionSchema.nullable(),
  snapshot: VersionSummarySchema.nullable(),
  warnings: z.array(z.string()).optional(),
}).passthrough();

const TransitionResultSchema = z.object({
  runId: z.string().min(1),
  parentSessionID: z.string().min(1),
  hrSession: z.object({ sessionID: z.string().min(1) }).passthrough(),
  definition: LibraryDefinitionSchema,
  snapshot: VersionSummarySchema.optional(),
  restoredFrom: z.object({ snapshotId: z.string(), contentHash: z.string() }).passthrough().optional(),
  audit: AgentLifecycleAuditSchema,
}).passthrough();

export type AgentLifecycleCaps = z.infer<typeof AgentLifecycleCapsSchema>;
export type AgentLifecycleObservation = z.infer<typeof ObservationSchema>;
export type AgentLifecycleAudit = z.infer<typeof AgentLifecycleAuditSchema>;
type AgentLifecycleCreateResult = z.infer<typeof CreateResultSchema>;
type AgentLifecycleTransitionResult = z.infer<typeof TransitionResultSchema>;
export type AgentLifecycleDefinition = z.infer<typeof LibraryDefinitionSchema>;

interface AgentLifecycleParent {
  parentSessionID: string;
  runId?: string;
  title?: string;
}

interface AgentLifecycleCreationInput extends AgentLifecycleParent {
  proposal: {
    agentName: string;
    displayName: string;
    description?: string;
    instructions: string;
    model: string;
    tags: string[];
    domains: string[];
    scope?: 'personal' | 'project';
  };
}

interface AgentLifecycleImprovementInput extends AgentLifecycleParent {
  updates: {
    displayName?: string;
    description?: string;
    tags?: string[];
    domains?: string[];
  };
}

interface AgentLifecycleRollbackInput extends AgentLifecycleParent {
  snapshotId?: string;
}

interface AgentLifecycleRetireInput extends AgentLifecycleParent {
  mode: 'archive' | 'disable';
}

interface AgentLifecycleRequestOptions {
  directory?: string | null;
}

interface AgentLifecycleAuditQuery extends AgentLifecycleRequestOptions {
  definitionId?: string;
  agentName?: string;
  runId?: string;
  event?: string;
  limit?: number;
}

export interface AgentLifecycleClient {
  caps(options?: AgentLifecycleRequestOptions): Promise<AgentLifecycleCaps>;
  audit(query?: AgentLifecycleAuditQuery): Promise<{ audits: AgentLifecycleAudit[]; total: number }>;
  observe(idOrName: string, options?: AgentLifecycleRequestOptions): Promise<AgentLifecycleObservation>;
  create(input: AgentLifecycleCreationInput, options?: AgentLifecycleRequestOptions): Promise<AgentLifecycleCreateResult>;
  improve(idOrName: string, input: AgentLifecycleImprovementInput, options?: AgentLifecycleRequestOptions): Promise<AgentLifecycleTransitionResult>;
  rollback(idOrName: string, input: AgentLifecycleRollbackInput, options?: AgentLifecycleRequestOptions): Promise<AgentLifecycleTransitionResult>;
  retire(idOrName: string, input: AgentLifecycleRetireInput, options?: AgentLifecycleRequestOptions): Promise<AgentLifecycleTransitionResult>;
}

interface CreateAgentLifecycleClientOptions {
  request?: AgentWorkspaceRequest;
}

const creationFixture = (proposal: AgentLifecycleCreationInput['proposal']) => ({
  id: 'fixture-1',
  prompt: `Produce the ${proposal.agentName} output.`,
  output: {
    text: `# ${proposal.displayName}\n\n${proposal.instructions}`,
  },
});

export const createAgentLifecycleClient = ({
  request,
}: CreateAgentLifecycleClientOptions = {}): AgentLifecycleClient => {
  const http = createAgentWorkspaceHttp({ request, label: 'Agent lifecycle' });
  const base = '/api/agent-hr/lifecycle';
  const path = (idOrName: string): string => `${base}/definitions/${encodeURIComponent(idOrName)}`;

  return {
    caps: async (options) => {
      const payload = await http.get(`${base}/caps`, CapsEnvelopeSchema, options);
      return payload.caps;
    },
    audit: async (query) => {
      const { directory, definitionId, agentName, runId, event, limit } = query ?? {};
      return http.get(`${base}/audit`, AuditListSchema, {
        directory,
        query: { definitionId, agentName, runId, event, limit },
      });
    },
    observe: (idOrName, options) => http.get(`${path(idOrName)}/observation`, ObservationSchema, options),
    create: async (input, options) => {
      const body = {
        parentSessionID: input.parentSessionID,
        runId: input.runId,
        title: input.title,
        proposal: { ...input.proposal, scope: input.proposal.scope ?? 'personal' },
        fixtures: [creationFixture(input.proposal)],
      };
      return http.send(`${base}/creations`, 'POST', JSON.stringify(body), CreateResultSchema, options);
    },
    improve: async (idOrName, input, options) => {
      const body = {
        parentSessionID: input.parentSessionID,
        runId: input.runId,
        title: input.title,
        updates: input.updates,
      };
      return http.send(`${path(idOrName)}/improvements`, 'POST', JSON.stringify(body), TransitionResultSchema, options);
    },
    rollback: async (idOrName, input, options) => {
      const body = {
        parentSessionID: input.parentSessionID,
        runId: input.runId,
        title: input.title,
        snapshotId: input.snapshotId,
      };
      return http.send(`${path(idOrName)}/rollback`, 'POST', JSON.stringify(body), TransitionResultSchema, options);
    },
    retire: async (idOrName, input, options) => {
      const body = {
        parentSessionID: input.parentSessionID,
        runId: input.runId,
        title: input.title,
        mode: input.mode,
      };
      return http.send(`${path(idOrName)}/retire`, 'POST', JSON.stringify(body), TransitionResultSchema, options);
    },
  };
};

export const agentLifecycleClient = createAgentLifecycleClient();
