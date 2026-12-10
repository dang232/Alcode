export const ROOM_DELIVERY_MODES = Object.freeze({ busy: 'steer', idle: 'followUp' });
// AIGIT's bound, borrowed: six agent-to-agent wakes since the owner's last line,
// then the room goes quiet so two agents cannot ping-pong forever.
export const ROOM_AGENT_HOP_LIMIT = 6;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

// AIGIT's rule, borrowed: the owner's line wakes the room; an agent's line wakes
// only the participants it @-mentions, and the lead when it mentions nobody.
// Without this every member's reply woke every other member, so the room bred
// messages - the "it still sends multiple" report.
export const mentionedRoomNames = (text, participants) => {
  const raw = typeof text === 'string' ? text : '';
  const names = (participants ?? [])
    .map((participant) => (typeof participant?.name === 'string' ? participant.name.trim() : ''))
    .filter((name) => name.length > 0)
    .sort((left, right) => right.length - left.length);
  const hits = [];
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^\\w-])@${escaped}(?![\\w-])`, 'i').test(raw) && !hits.includes(name)) hits.push(name);
  }
  return hits;
};

export const planRoomDelivery = ({ entry, participants, agentHops = 0 }) => {
  if (entry?.authorKind === 'agent' && agentHops >= ROOM_AGENT_HOP_LIMIT) return [];
  const roster = participants ?? [];
  const targets = [];
  const seen = new Set();
  // The room shows each participant by its lane name, while the state file names
  // the lead `team-lead`. When a mention names nobody the roster knows, waking
  // no one hides the question forever, so it addresses the lead instead.
  const knownTarget = isNonEmptyString(entry?.targetName)
    ? (roster.some((participant) => participant?.name === entry.targetName)
      ? entry.targetName
      : (roster.find((participant) => isNonEmptyString(participant?.name))?.name ?? null))
    : null;
  const mentions = entry?.authorKind === 'agent' ? mentionedRoomNames(entry?.text, roster) : [];
  const leadOnly = entry?.authorKind === 'agent' && mentions.length === 0;
  const leadName = leadOnly ? roster.find((participant) => isNonEmptyString(participant?.name))?.name : undefined;
  for (const participant of roster) {
    if (!isNonEmptyString(participant?.name) || !isNonEmptyString(participant?.sessionId)) continue;
    if (entry?.authorKind === 'agent' && participant.name === entry.authorName) continue;
    if (entry?.authorKind === 'agent') {
      if (leadOnly && participant.name !== leadName) continue;
      if (!leadOnly && !mentions.includes(participant.name)) continue;
    }
    if (knownTarget !== null && participant.name !== knownTarget) continue;
    if (seen.has(participant.sessionId)) continue;
    seen.add(participant.sessionId);
    targets.push({
      name: participant.name,
      sessionId: participant.sessionId,
      delivery: participant.busy === true ? ROOM_DELIVERY_MODES.busy : ROOM_DELIVERY_MODES.idle,
    });
  }
  return targets;
};

export const deliverRoomEntry = async ({ entry, participants, prompt, agentHops = 0 }) => {
  const targets = planRoomDelivery({ entry, participants, agentHops });
  const results = [];
  for (const target of targets) {
    try {
      await prompt({ sessionId: target.sessionId, text: entry.text, delivery: target.delivery });
      results.push({ ...target, delivered: true });
    } catch (error) {
      results.push({ ...target, delivered: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
};
