import fs from 'node:fs';
import path from 'node:path';

export const ROOM_MAX_ENTRIES = 500;

const MAX_TEXT_LENGTH = 8000;

export const ROOM_ERROR_CODES = Object.freeze({
  invalid: 'workspace_room_invalid_entry',
  notParticipant: 'workspace_room_not_participant',
});

const invalid = (message) => {
  const error = new Error(message);
  error.code = ROOM_ERROR_CODES.invalid;
  error.status = 400;
  return error;
};

const roomFile = (rootDir, teamRunId) =>
  path.join(rootDir, 'teams', 'runtime', teamRunId, 'room.json');

const normalizeEntry = (input) => {
  if (input === null || typeof input !== 'object') throw invalid('entry must be an object');
  const { messageId, authorKind, authorName, text } = input;
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 200) {
    throw invalid('messageId must be a non-empty string of at most 200 characters');
  }
  if (authorKind !== 'user' && authorKind !== 'agent') {
    throw invalid('authorKind must be "user" or "agent"');
  }
  if (typeof authorName !== 'string' || authorName.length === 0 || authorName.length > 120) {
    throw invalid('authorName must be a non-empty string of at most 120 characters');
  }
  if (typeof text !== 'string' || text.trim().length === 0) throw invalid('text must not be empty');
  if (text.length > MAX_TEXT_LENGTH) throw invalid(`text must be at most ${MAX_TEXT_LENGTH} characters`);
  if (input.sessionId !== undefined && typeof input.sessionId !== 'string') {
    throw invalid('sessionId must be a string when present');
  }
  const at = Number.isFinite(input.at) ? Number(input.at) : Date.now();
  return {
    messageId,
    authorKind,
    authorName,
    text,
    at,
    ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
    ...(typeof input.targetName === 'string' && input.targetName.length > 0
      ? { targetName: input.targetName }
      : {}),
  };
};

const readRoom = (rootDir, teamRunId) => {
  let raw;
  try {
    raw = fs.readFileSync(roomFile(rootDir, teamRunId), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch {
    // A corrupt room must not take the run down.
    return [];
  }
};

const writeRoom = (rootDir, teamRunId, entries) => {
  const file = roomFile(rootDir, teamRunId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, entries }, null, 0));
  fs.renameSync(temp, file);
};

// Appends are idempotent by messageId: one room message is broadcast to N
// sessions, so a retried call must never duplicate it in the thread.
export const appendRoomEntry = (rootDir, teamRunId, input) => {
  const entry = normalizeEntry(input);
  const entries = readRoom(rootDir, teamRunId);
  const existing = entries.find((candidate) => candidate.messageId === entry.messageId);
  if (existing !== undefined) return { entry: existing, duplicate: true };
  const next = [...entries, entry]
    .sort((left, right) => left.at - right.at)
    .slice(-ROOM_MAX_ENTRIES);
  writeRoom(rootDir, teamRunId, next);
  return { entry, duplicate: false };
};

export const readRoomEntries = (rootDir, teamRunId, options = {}) => {
  const entries = readRoom(rootDir, teamRunId);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : undefined;
  return limit === undefined ? entries : entries.slice(-limit);
};

export const appendRoomEntryForRun = (rootDir, teamRunId, input) => {
  const sessionId = input?.sessionId;
  if (typeof sessionId === 'string') {
    const roster = readRunParticipants(rootDir, teamRunId);
    if (roster !== null && roster.length > 0 && !roster.some((participant) => participant.sessionId === sessionId)) {
      const error = new Error('This session is not a participant of that run');
      error.code = ROOM_ERROR_CODES.notParticipant;
      error.status = 403;
      throw error;
    }
  }
  return appendRoomEntry(rootDir, teamRunId, input);
};

// The roster the engine actually started for this run, read from the run's own
// state sidecar so membership is never inferred from a caller's claim.
// Which active run owns this session, if any. Used to keep a subagent's
// question with its lead instead of putting it in front of the owner.
export const findRunBySession = (rootDir, sessionId) => {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  let names = [];
  try {
    names = fs.readdirSync(path.join(rootDir, 'teams', 'runtime'));
  } catch {
    return null;
  }
  for (const teamRunId of names) {
    const roster = readRunParticipants(rootDir, teamRunId) ?? [];
    if (roster.some((participant) => participant.sessionId === sessionId)) return teamRunId;
  }
  return null;
};

export const readRunParticipants = (rootDir, teamRunId) => {  let raw;
  try {
    raw = fs.readFileSync(path.join(rootDir, 'teams', 'runtime', teamRunId, 'state.json'), 'utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const members = Array.isArray(parsed?.members) ? parsed.members : [];
  const participants = members
    .filter((member) => typeof member?.sessionId === 'string' && member.sessionId.length > 0)
    .map((member) => ({ name: String(member.name ?? 'member'), sessionId: member.sessionId, status: String(member.status ?? '') }));
  if (typeof parsed?.leadSessionId === 'string' && parsed.leadSessionId.length > 0) {
    participants.unshift({ name: 'team-lead', sessionId: parsed.leadSessionId, status: 'running' });
  }
  return participants;
};
