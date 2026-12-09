export const ROOM_DELIVERY_MODES = Object.freeze({ busy: 'steer', idle: 'followUp' });

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

export const planRoomDelivery = ({ entry, participants }) => {
  const targets = [];
  const seen = new Set();
  for (const participant of participants ?? []) {
    if (!isNonEmptyString(participant?.name) || !isNonEmptyString(participant?.sessionId)) continue;
    if (entry?.authorKind === 'agent' && participant.name === entry.authorName) continue;
    if (isNonEmptyString(entry?.targetName) && participant.name !== entry.targetName) continue;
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

export const deliverRoomEntry = async ({ entry, participants, prompt }) => {
  const targets = planRoomDelivery({ entry, participants });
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
