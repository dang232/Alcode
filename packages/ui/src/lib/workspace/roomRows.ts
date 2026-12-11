export interface RoomRow {
  participant: string;
  isUser: boolean;
  text: string;
  at: number;
}

export type RoomMentionPart =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; name: string };

/**
 * Splits a room line into plain runs and `@name` mentions, longest name first
 * so `@workspace-software-team-lead` never degrades to `@workspace`. The caller
 * renders a mention with the agent's own colour and avatar; only names in
 * `names` count, so `@someone` in prose stays text.
 */
export const splitMentions = (text: string, names: string[]): RoomMentionPart[] => {
  const known = [...new Set(names.filter((name) => name.length > 0))].sort((left, right) => right.length - left.length);
  if (known.length === 0) return [{ kind: 'text', text }];
  const pattern = known.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const matcher = new RegExp(`(^|[^\\w-])@(${pattern})(?![\\w-])`, 'gi');
  const parts: RoomMentionPart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(matcher)) {
    const start = match.index ?? 0;
    const prefix = match[1] ?? '';
    const name = match[2] ?? '';
    const mentionStart = start + prefix.length;
    if (mentionStart > cursor) parts.push({ kind: 'text', text: text.slice(cursor, mentionStart) });
    const canonical = known.find((entry) => entry.toLowerCase() === name.toLowerCase()) ?? name;
    parts.push({ kind: 'mention', name: canonical });
    cursor = mentionStart + name.length + 1;
  }
  if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) });
  return parts.length > 0 ? parts : [{ kind: 'text', text }];
};

const DUPLICATE_WINDOW_MS = 5_000;


export const collapseRoomRows = (rows: RoomRow[]): RoomRow[] => {
  const ordered = [...rows].sort((left, right) => left.at - right.at);
  const kept: RoomRow[] = [];
  for (const row of ordered) {
    const last = kept[kept.length - 1];
    if (
      last !== undefined &&
      last.participant === row.participant &&
      last.text === row.text &&
      Math.abs(row.at - last.at) < DUPLICATE_WINDOW_MS
    ) {
      continue;
    }
    kept.push(row);
  }
  return kept;
};
