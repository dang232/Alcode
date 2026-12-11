export interface RoomRow {
  participant: string;
  isUser: boolean;
  text: string;
  at: number;
}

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
