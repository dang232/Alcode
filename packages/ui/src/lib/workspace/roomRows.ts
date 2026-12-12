export interface RoomRow {
  participant: string;
  isUser: boolean;
  text: string;
  at: number;
}

/**
 * A file the owner attached, expressed the way a room line can carry it: the
 * run-relative path when it sits inside the run, forward slashes so agents on
 * any shell can read it, and the absolute path otherwise.
 */
export const toRoomReferencePath = (directory: string, absolutePath: string): string => {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
  const root = normalize(directory);
  const target = normalize(absolutePath);
  if (root.length > 0) {
    const lowerRoot = root.toLowerCase();
    const lowerTarget = target.toLowerCase();
    if (lowerTarget === lowerRoot) return target.split('/').pop() ?? target;
    if (lowerTarget.startsWith(`${lowerRoot}/`)) return target.slice(root.length + 1);
  }
  return target;
};

export type RoomMentionPart =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; name: string };

/**
 * A room line carrying markdown structures (fences, tables, headings, lists)
 * must go through the real renderer so an architect's mermaid diagram and
 * tables are drawn instead of shown as punctuation.
 */
export const looksLikeMarkdown = (text: string): boolean =>
  /```/.test(text)
  || /(^|\n)\s*\|.*\|/.test(text)
  || /(^|\n)\s{0,3}#{1,3}\s+\S/.test(text)
  || /(^|\n)\s*[-*]\s+\S/.test(text)
  || /\*\*[^*\n]+\*\*/.test(text);

const FILE_EXTENSIONS = 'md|log|txt|json|jsonl|ya?ml|toml|csv|ts|tsx|js|jsx|mjs|py|rs|go|java|cs|cpp|c|h|sh|ps1|exe|dll|sql|html|css';
const FILE_PATH_RE = new RegExp(`(?:^|[\\s(\`'"\\[])([A-Za-z]:[\\\\/][^\\s\`'")]+|(?:[\\w.-]+[\\\\/])*[\\w.-]+\\.(?:${FILE_EXTENSIONS}))(?::\\d+)?`, 'g');

/** Paths a room line cites, so the owner can open the artefact an agent names. */
export const extractFilePaths = (text: string): string[] => {
  const found: string[] = [];
  for (const match of text.matchAll(FILE_PATH_RE)) {
    const path = match[1]?.replace(/[),.;]+$/, '');
    if (!path || path.length < 3) continue;
    if (/^https?:/.test(path)) continue;
    if (!found.includes(path)) found.push(path);
    if (found.length === 8) break;
  }
  return found;
};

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

/** The shape of one live room frame as the store holds it. */
export interface RoomLiveFrameLike {
  teamRunId: string;
  messageId: string;
  authorKind: 'user' | 'agent';
}

/**
 * Acknowledge every agent frame the panel merged from the live slice, once per
 * message: the installed app writes its own evidence that a member's line
 * arrived without a reload. Returns the ids acknowledged on this pass so a
 * caller can log or assert them.
 */
export const ackMergedAgentFrames = (input: {
  frames: RoomLiveFrameLike[];
  teamRunId: string;
  seen: Set<string>;
  ack: (frame: { teamRunId: string; messageId: string }) => void;
}): string[] => {
  const acknowledged: string[] = [];
  for (const frame of input.frames) {
    if (frame.teamRunId !== input.teamRunId) continue;
    if (frame.authorKind !== 'agent') continue;
    if (typeof frame.messageId !== 'string' || frame.messageId.length === 0) continue;
    if (input.seen.has(frame.messageId)) continue;
    input.seen.add(frame.messageId);
    input.ack({ teamRunId: frame.teamRunId, messageId: frame.messageId });
    acknowledged.push(frame.messageId);
  }
  return acknowledged;
};
