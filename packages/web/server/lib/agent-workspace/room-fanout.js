export const ROOM_DELIVERY_MODES = Object.freeze({ busy: 'steer', idle: 'queue' });

/**
 * The room rule every workspace agent carries in its own prompt, not only in
 * the wake message. Without it a specialist answers the owner in its private
 * transcript, or not at all, because nothing in its standing instructions says
 * a room exists.
 */
export const WORKSPACE_ROOM_GUIDE = [
  'You work inside a team room shared with the owner and the other members.',
  'Answer there with the alcode tool action room.post (teamRunId is given in every room message).',
  'When the owner or the lead asks you something, post a short answer first, before you continue working.',
  'Mention @name to ask one member; a line with no mention goes to the lead.',
  'Use the read, glob and grep tools to inspect files, and the shell tool for commands that need a terminal.',
  'There is no Script API called tools.bash or tools.bash.run; call the shell tool directly.',
].join(' ');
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

/**
 * The team voice the owner picks: appended to every room wake, never to the
 * agent's role prompt, so changing it applies on the next line instead of
 * re-provisioning the roster. Mirrors the presets in workspacePreferences.ts.
 */
export const TEAM_VOICE_PRESETS = Object.freeze({
  default: '',
  concise: 'Answer concisely: at most three sentences, no preamble, no restating the question.',
  warm: 'Write in a warm, plain-spoken voice: short sentences, no jargon, name the person you answer.',
  explanatory: 'Explain as you go: state what you are doing and why, and name the evidence behind each claim.',
});

export const resolveTeamVoice = (workspaceSettings) => {
  const settings = workspaceSettings ?? {};
  const custom = typeof settings.teamVoice === 'string' ? settings.teamVoice.trim() : '';
  if (settings.teamVoicePreset === 'custom') return custom;
  const preset = TEAM_VOICE_PRESETS[settings.teamVoicePreset];
  return typeof preset === 'string' && preset.length > 0 ? preset : '';
};

export const buildRoomWakeText = ({ transcript, teamRunId, voice }) => [
  `Room transcript:\n${transcript}`,
  `Answer in the room with the alcode tool action room.post (teamRunId ${teamRunId}).`,
  'Answer the owner or the lead first, in one or two sentences, before you continue working; do not wait for the task to finish.',
  'Mention @name to ask a specific participant.',
  'Before you start, read team.roster and map the task to its lanes; if an area has no owner and an existing specialist covers it, hire that one with team.hire. A capability no existing agent covers is the owner\'s decision, never an invented hire.',
  'Use the read, glob and grep tools to inspect files, and the shell tool for commands that need a terminal.',
  'There is no Script API called tools.bash or tools.bash.run; call the shell tool directly.',
  'When the owner names a skill, call the skill tool with that skill name before you answer.',
  'If the line reports a blocker, an impossible path, or a scope change, re-plan the tasklist before you answer: task.list, then task.replan with the new tasks, then state what changed.',
  'If a subagent is waiting on a question, call the alcode tool with action form.list and answer it with action session.form.reply; bring a decision to the owner in the room only when you genuinely cannot make it.',
  ...(typeof voice === 'string' && voice.length > 0 ? [`Team voice: ${voice}`] : []),
].join('\n\n');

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
