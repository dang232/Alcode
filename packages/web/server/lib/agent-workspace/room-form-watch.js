import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appendRoomEntry, readRunParticipants } from './room-store.js';

const ANNOUNCED_FILE = 'form-announcements.json';

const readAnnounced = (rootDir, teamRunId) => {
  try {
    const raw = readFileSync(path.join(rootDir, 'teams', 'runtime', teamRunId, ANNOUNCED_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.ids) ? parsed.ids : [];
  } catch {
    return [];
  }
};

const writeAnnounced = (rootDir, teamRunId, ids) => {
  const dir = path.join(rootDir, 'teams', 'runtime', teamRunId);
  try {
    writeFileSync(path.join(dir, ANNOUNCED_FILE), JSON.stringify({ ids }), 'utf8');
  } catch {
    // Announcing twice is worse than not announcing; a failed write just retries.
  }
};

const activeRuns = (rootDir) => {
  const runsDir = path.join(rootDir, 'teams', 'runtime');
  let names = [];
  try {
    names = readdirSync(runsDir);
  } catch {
    return [];
  }
  const active = [];
  for (const name of names) {
    try {
      const state = JSON.parse(readFileSync(path.join(runsDir, name, 'state.json'), 'utf8'));
      if (state?.status === 'active') active.push(name);
    } catch {
      // A run without readable state cannot be announced to.
    }
  }
  return active;
};

const describeForm = (form) => {
  const title = typeof form?.title === 'string' && form.title.trim().length > 0 ? form.title.trim() : 'A subagent is waiting on an answer';
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const options = fields
    .flatMap((field) => (Array.isArray(field?.options) ? field.options : []))
    .map((option) => (typeof option?.label === 'string' ? option.label : null))
    .filter((label) => label !== null)
    .slice(0, 6);
  return options.length > 0 ? `${title} (options: ${options.join(' / ')})` : title;
};

/**
 * A subagent's question is the lead's to answer, not the owner's. The engine
 * holds each ask as a form; this watch announces a form the first time it shows
 * up into the run's room and wakes the lead, which answers it with
 * `session.form.reply`. Announced ids are persisted per run so a restart does
 * not resurrect old questions.
 */
export const announcePendingFormsOnce = ({ rootDir, listForms, promptSession, broadcastRoomEntry, now = Date.now }) => {
  const announced = [];
  for (const teamRunId of activeRuns(rootDir)) {
    const roster = readRunParticipants(rootDir, teamRunId) ?? [];
    if (roster.length === 0) continue;
    const bySession = new Map(roster.map((participant) => [participant.sessionId, participant.name]));
    const seen = new Set(readAnnounced(rootDir, teamRunId));
    let forms = [];
    try {
      forms = listForms();
    } catch {
      continue;
    }
    const fresh = forms.filter((form) => typeof form?.id === 'string' && bySession.has(form?.sessionID) && !seen.has(form.id));
    if (fresh.length === 0) continue;
    for (const form of fresh) {
      const authorName = bySession.get(form.sessionID) ?? 'member';
      const entry = {
        messageId: `form-${form.id}`,
        authorKind: 'agent',
        authorName,
        text: describeForm(form),
        at: now(),
      };
      appendRoomEntry(rootDir, teamRunId, { ...entry, targetName: 'team-lead' });
      if (typeof broadcastRoomEntry === 'function') broadcastRoomEntry(teamRunId, entry);
      if (typeof promptSession === 'function') {
        promptSession({
          sessionId: roster[0].sessionId,
          delivery: 'followUp',
          text: `A subagent asks: ${entry.text}\n\nAnswer it yourself with the alcode tool: form.list, then session.form.reply (formId ${form.id}, sessionId ${form.sessionID}). Only bring it to the owner in the room if you truly cannot decide.`,
        }).catch(() => undefined);
      }
      seen.add(form.id);
      announced.push({ teamRunId, formId: form.id });
    }
    writeAnnounced(rootDir, teamRunId, [...seen]);
  }
  return announced;
};

export const startRoomFormWatch = ({ rootDir, listForms, promptSession, broadcastRoomEntry, intervalMs = 8000 }) => {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const forms = await listForms();
      announcePendingFormsOnce({ rootDir, listForms: () => forms, promptSession, broadcastRoomEntry });
    } catch {
      // A failed sweep must not kill the watch.
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
};
