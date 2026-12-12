// Production start seam for the Agent Workspace.
//
// The controller already implements the real start; this module owns only the
// HTTP contract: validate the route body, resolve the project directory, read
// workspaceSettings once, apply request-over-workspace defaults, create the
// root session through the canonical workspace session factory, then hand one
// immutable start request to the controller.
//
// It adds no auth check: feature-routes-runtime registers it after the same
// `/api` guard as the other workspace routes.
import express from 'express';
import { z } from 'zod';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_CONTROLLER_ERROR_CODES } from './controller.js';
import { WORKSPACE_SESSION_ERROR_CODES } from './sessions.js';
import { ULW_LEAD_AGENT, ULW_LEAD_ROLE, ensureWorkspaceAgents } from './workspace-agents.js';
import { applyWorkspaceDefaults } from './workspace-defaults.js';
import { appendRoomEntryForRun, findRunBySession, readRoomEntries, readRunParticipants, ROOM_ERROR_CODES } from './room-store.js';
import { deliverRoomEntry, buildRoomWakeText, resolveTeamVoice } from './room-fanout.js';

// Per run, the last agent line whose automatic panel fetch was receipted.
const lastLoggedAgentLine = new Map();

// Per run+message, the live frames a panel has already applied. A frame the
// panel merged from `workspace.room.updated` is acknowledged back, so the
// "appears without a manual reload" claim has its own action log instead of
// being inferred from a fetch.
const acknowledgedLiveLines = new Set();

const roomAckSchema = z.object({ messageId: z.string().trim().min(1).max(200) });

const parseJsonBody = express.json({ limit: '2mb' });

/** Retry idempotency: intentId -> the anchor its first attempt created. In
 * process memory is deliberate — the window that matters is a lost HTTP
 * response seconds ago, not a restart; a restart also loses the running
 * engine, so the stale anchor could not resume the run anyway. */
const startIntents = new Map();
const INTENT_TTL_MS = 30 * 60 * 1000;
const INTENT_MAX = 200;

const pruneStartIntents = () => {
  const cutoff = Date.now() - INTENT_TTL_MS;
  for (const [key, entry] of startIntents) {
    if (entry.at < cutoff) startIntents.delete(key);
  }
  while (startIntents.size >= INTENT_MAX) {
    const oldest = [...startIntents.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest === undefined) break;
    startIntents.delete(oldest[0]);
  }
};

const CapsBodySchema = z.object({
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxParallelMembers: z.number().int().positive().optional(),
  maxTasks: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  maxWallClockMinutes: z.number().int().positive().optional(),
  maxMemberTurns: z.number().int().positive().optional(),
}).strict();

const LeadBodySchema = z.object({
  agentName: z.string().min(1),
  model: z.object({
    providerID: z.string().min(1),
    id: z.string().min(1),
    variant: z.string().min(1).optional(),
  }).strict(),
  definition: z.object({
    snapshotId: z.string().min(1),
    contentHash: z.string().min(1),
    content: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  fallbackModel: z.object({
    providerID: z.string().min(1),
    id: z.string().min(1),
    variant: z.string().min(1).optional(),
  }).strict().optional(),
}).strict();

const StartBodySchema = z.object({
  directory: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  key: z.string().min(1).max(200).optional(),
  goal: z.object({
    id: z.string().min(1).optional(),
    objective: z.string().trim().min(1).max(20_000),
  }).strict(),
  team: z.object({
    teamId: z.string().min(1),
    snapshotId: z.string().min(1).optional(),
  }).strict().optional(),
  lead: LeadBodySchema.optional(),
  auto: z.boolean().optional(),
  model: z.string().trim().min(1).max(200).optional(),
  /** Retry idempotency: the composer mints one per draft; a retry of the same
   * draft reuses the anchor the first attempt created instead of forking a
   * second team for the same goal. Transport metadata, never a run field. */
  intentId: z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  caps: CapsBodySchema.optional(),
  baselineId: z.string().min(1).optional(),
  integrationCandidateId: z.string().min(1).optional(),
}).strict();

const STATUS_BY_CODE = Object.freeze({
  [WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest]: 422,
  [WORKSPACE_CONTROLLER_ERROR_CODES.invalidPlan]: 422,
  [WORKSPACE_CONTROLLER_ERROR_CODES.plannerUnavailable]: 422,
  [WORKSPACE_CONTROLLER_ERROR_CODES.anchorAlreadyHasRun]: 409,
  [WORKSPACE_CONTROLLER_ERROR_CODES.anchorUnresolved]: 409,
  [WORKSPACE_CONTROLLER_ERROR_CODES.runCorrupt]: 500,
  [WORKSPACE_CONTROLLER_ERROR_CODES.unknownRuntimeStatus]: 500,
  [WORKSPACE_CONTROLLER_ERROR_CODES.plannerFailed]: 502,
  [WORKSPACE_CONTROLLER_ERROR_CODES.autoSelectionFailed]: 502,
  [WORKSPACE_CONTROLLER_ERROR_CODES.conversationalInput]: 422,
  [WORKSPACE_CONTROLLER_ERROR_CODES.capExceeded]: 409,
  [WORKSPACE_CONTROLLER_ERROR_CODES.startFailed]: 502,
  [WORKSPACE_SESSION_ERROR_CODES.sessionCreateFailed]: 502,
  [WORKSPACE_SESSION_ERROR_CODES.sessionReadbackFailed]: 502,
  [WORKSPACE_SESSION_ERROR_CODES.invalidRequest]: 422,
});

const errorCode = (error) => (
  error instanceof Error && typeof error.code === 'string' ? error.code : null
);

const errorMessage = (error) => (
  error instanceof Error ? error.message : 'workspace start failed'
);

// A workspace failure must say what actually went wrong. The code names the
// failure class; details and issues carry the field-level evidence (the
// rejected value, the missing project, the engine's refusal). A 5xx used to
// replace the message with one generic sentence, which left the composer with
// nothing to show beyond a status number.
const errorDetails = (error) => {
  const details = error instanceof Error ? error.details : null;
  return details !== null && typeof details === 'object' && !Array.isArray(details) ? details : null;
};

const respondWithError = (res, error) => {
  const code = errorCode(error);
  const status = code === null ? 500 : (STATUS_BY_CODE[code] ?? 500);
  if (status >= 500) console.error(`[workspace-start] ${code ?? 'unexpected_error'}: ${errorMessage(error)}`);
  const payload = { error: errorMessage(error) };
  if (code !== null) payload.code = code;
  const details = errorDetails(error);
  if (details !== null) payload.details = details;
  return res.status(status).json(payload);
};

const frozenSnapshot = (value) => JSON.parse(JSON.stringify(value));

const anchorTitle = (goal) => {
  const objective = typeof goal?.objective === 'string' ? goal.objective.trim() : '';
  const short = objective.length > 80 ? `${objective.slice(0, 77)}...` : objective;
  return `workspace: ${short || 'run'}`;
};

/**
 * Register the conditional production start route.
 *
 * Dependencies (all owned by the coordinator that mounts feature routes):
 * - readSettings: one persisted-settings read per request.
 * - resolveWorkspaceDirectory: `{ directory, projectId, settings } -> {directory, projectId}`.
 * - getController(directory): workspace controller or a named error.
 * - createAnchorSession({ directory, title }): canonical sessions.js root.
 */
export const registerWorkspaceStartRoutes = (app, dependencies = {}) => {
  const { readSettings, resolveWorkspaceDirectory, getController, createAnchorSession, getAgentLibrary, stateDir, promptSession, broadcastRoomEntry } = dependencies;
  if (!(readSettings instanceof Function)
    || !(resolveWorkspaceDirectory instanceof Function)
    || !(getController instanceof Function)
    || !(createAnchorSession instanceof Function)) {
    return;
  }

  // ULW and mass-ulw runs take this agent instead of the chat's current one.
  // Provisioning is lazy: the first run asks, the server creates the agent
  // with its role prompt, and later runs reuse it untouched.
  if (getAgentLibrary instanceof Function) {
    app.get('/api/agent-workspace/ulw-agent', async (req, res) => {
      try {
        const settings = await readSettings().catch(() => null);
        const defaultModel = settings?.workspaceSettings?.defaultModel;
        const directory = typeof req.query.directory === 'string' && req.query.directory.trim().length > 0
          ? req.query.directory
          : undefined;
        await ensureWorkspaceAgents({
          agentLibrary: await getAgentLibrary(directory),
          roles: [ULW_LEAD_ROLE],
          pack: 'ulw',
          packDisplayName: 'ULW',
          defaultModel,
        });
        return res.json({ agentName: ULW_LEAD_AGENT });
      } catch (error) {
        return respondWithError(res, error);
      }
    });
  }

  if (typeof stateDir === 'string' && stateDir.length > 0) {
    app.get('/api/agent-workspace/runs/by-session/:sessionId', (req, res) => {
      try {
        const teamRunId = findRunBySession(stateDir, String(req.params.sessionId ?? ''));
        if (teamRunId === null) return res.status(404).json({ error: 'No run owns that session' });
        return res.json({ teamRunId });
      } catch (error) {
        return respondWithError(res, error);
      }
    });

    app.get('/api/agent-workspace/runs/:teamRunId/room', (req, res) => {
      const limit = Number.parseInt(String(req.query.limit ?? ''), 10);
      try {
        const entries = readRoomEntries(stateDir, req.params.teamRunId, {
          limit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
        });
        // First time an open panel fetches a member's line it had not seen yet:
        // recorded as the read receipt for "appears without a manual reload".
        const newest = entries.length > 0 ? entries[entries.length - 1] : null;
        if (newest !== null && newest.authorKind === 'agent' && lastLoggedAgentLine.get(req.params.teamRunId) !== newest.messageId) {
          lastLoggedAgentLine.set(req.params.teamRunId, newest.messageId);
          try {
            appendFileSync(
              path.join(stateDir, 'room-read.log'),
              `${JSON.stringify({ at: Date.now(), teamRunId: req.params.teamRunId, messageId: newest.messageId, author: newest.authorName, storedAt: newest.at })}\n`,
              'utf8',
            );
          } catch {
            // The receipt is diagnostic; a failed write must not fail the read.
          }
        }
        return res.json({ teamRunId: req.params.teamRunId, entries });
      } catch (error) {
        return respondWithError(res, error);
      }
    });

    app.post('/api/agent-workspace/runs/:teamRunId/room/ack', parseJsonBody, (req, res) => {
      const parsed = roomAckSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'messageId is required' });
      const teamRunId = String(req.params.teamRunId ?? '');
      const key = `${teamRunId}:${parsed.data.messageId}`;
      if (acknowledgedLiveLines.has(key)) return res.json({ ok: true, duplicate: true });
      acknowledgedLiveLines.add(key);
      try {
        appendFileSync(
          path.join(stateDir, 'room-live.log'),
          `${JSON.stringify({ at: Date.now(), teamRunId, messageId: parsed.data.messageId })}\n`,
          'utf8',
        );
      } catch {
        // The acknowledgement is diagnostic; a failed write must not fail the call.
      }
      return res.json({ ok: true, duplicate: false });
    });

    app.post('/api/agent-workspace/runs/:teamRunId/room', parseJsonBody, async (req, res) => {
      try {
        const { entry, duplicate } = appendRoomEntryForRun(stateDir, req.params.teamRunId, req.body ?? {});
        if (!duplicate && typeof broadcastRoomEntry === 'function') {
          // Tag the live event with the run's directory; an untagged frame lands
          // in the `global` store, which the run view never reads.
          broadcastRoomEntry(
            req.params.teamRunId,
            entry,
            typeof req.body?.directory === 'string' && req.body.directory.length > 0 ? req.body.directory : null,
          );
        }
        if (duplicate || typeof promptSession !== 'function') {
          return res.status(duplicate ? 200 : 201).json({ entry, duplicate });
        }
        const roster = readRunParticipants(stateDir, req.params.teamRunId) ?? [];
        const settings = await readSettings().catch(() => null);
        const voice = resolveTeamVoice(settings?.workspaceSettings);
        const history = readRoomEntries(stateDir, req.params.teamRunId);
        let agentHops = 0;
        for (let index = history.length - 1; index >= 0 && history[index].authorKind === 'agent'; index -= 1) agentHops += 1;
        const digest = readRoomEntries(stateDir, req.params.teamRunId, { limit: 12 })
          .map((row) => `[${row.authorKind === 'user' ? 'owner' : row.authorName}] ${String(row.text).slice(0, 600)}`)
          .join('\n');
        const delivery = await deliverRoomEntry({
          entry,
          participants: roster.map((participant) => ({
            name: participant.name,
            sessionId: participant.sessionId,
            busy: participant.status === 'running',
          })),
          agentHops,
          prompt: ({ sessionId, text, delivery: mode }) =>
            promptSession({
              sessionId,
              delivery: mode,
              // The run's project directory scopes the engine client; without it
              // the wake still reaches the session through the engine-wide client.
              directory: typeof req.body?.directory === 'string' ? req.body.directory : undefined,
              text: buildRoomWakeText({ transcript: digest, teamRunId: req.params.teamRunId, voice }),
            }),
        });
        try {
          appendFileSync(
            path.join(stateDir, 'room-delivery.log'),
            `${JSON.stringify({ at: Date.now(), teamRunId: req.params.teamRunId, messageId: entry.messageId, roster: roster.length, delivery })}\n`,
            'utf8',
          );
        } catch {
          // The log is diagnostic; a failed write must not fail the post.
        }
        return res.status(201).json({ entry, duplicate, delivery });
      } catch (error) {
        if (error?.code === ROOM_ERROR_CODES.invalid) {
          return res.status(400).json({ error: error.message, code: ROOM_ERROR_CODES.invalid });
        }
        if (error?.code === ROOM_ERROR_CODES.notParticipant) {
          return res.status(403).json({ error: error.message, code: ROOM_ERROR_CODES.notParticipant });
        }
        return respondWithError(res, error);
      }
    });
  }

  app.post('/api/agent-workspace/runs', parseJsonBody, async (req, res) => {
    const parsed = StartBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(422).json({
        error: 'invalid workspace start request',
        code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      });
    }

    try {
      // One settings read for both project resolution and defaults. A later
      // settings save cannot rewrite an already-started run.
      const settings = await readSettings();
      const workspaceSettings = settings?.workspaceSettings ?? {};

      const requestedDirectory = parsed.data.directory;
      const requestedProjectId = parsed.data.projectId;
      const directoryInput = requestedDirectory !== undefined || requestedProjectId !== undefined
        ? { directory: requestedDirectory, projectId: requestedProjectId, settings }
        : { projectId: workspaceSettings.defaultProjectId, settings };
      const resolvedDirectory = await resolveWorkspaceDirectory(directoryInput);
      if (resolvedDirectory?.error) {
        return res.status(422).json({
          error: resolvedDirectory.error,
          code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
        });
      }
      const directory = resolvedDirectory?.directory;
      if (typeof directory !== 'string' || directory.length === 0) {
        return res.status(422).json({
          error: 'a directory or project is required',
          code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
        });
      }

      const { request: resolved, applied } = applyWorkspaceDefaults({
        request: parsed.data,
        workspaceSettings,
      });
      delete resolved.directory;
      delete resolved.projectId;
      const intentId = typeof resolved.intentId === 'string' ? resolved.intentId : null;
      delete resolved.intentId;

      // A retry of the same draft reuses the anchor the first attempt created:
      // the run key includes the anchor id, so a fresh anchor would bypass the
      // controller's existing-run check and start a second team.
      if (intentId !== null) pruneStartIntents();
      let anchor;
      if (intentId !== null) {
        const prior = startIntents.get(intentId);
        if (prior !== undefined && prior.directory === directory) {
          anchor = { sessionID: prior.anchorSessionId };
        }
      }
      if (anchor === undefined) {
        try {
          anchor = await createAnchorSession({ directory, title: anchorTitle(resolved.goal) });
        } catch (error) {
          return respondWithError(res, error);
        }
        if (intentId !== null) {
          startIntents.set(intentId, { anchorSessionId: anchor.sessionID, directory, at: Date.now() });
        }
      }

      const startSnapshotFields = {
        anchorSessionId: anchor.sessionID,
        directory,
        request: resolved,
        defaultsApplied: applied,
      };
      if (resolvedDirectory?.projectId !== undefined) {
        startSnapshotFields.projectId = resolvedDirectory.projectId;
      }
      const startSnapshot = frozenSnapshot(startSnapshotFields);

      const controller = await getController(directory);
      const result = await controller.start({
        ...resolved,
        anchorSessionId: anchor.sessionID,
        start: startSnapshot,
      });

      res.status(result?.existing === true ? 200 : 201).json({
        teamRunId: result.teamRunId,
        anchorSessionId: result.anchorSessionId ?? anchor.sessionID,
        status: result.status,
      });
    } catch (error) {
      return respondWithError(res, error);
    }
  });
};
