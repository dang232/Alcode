import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { announcePendingFormsOnce } from './room-form-watch.js';

const makeRun = () => {
  const root = mkdtempSync(join(tmpdir(), 'room-form-watch-'));
  const run = 'run-1';
  const dir = join(root, 'teams', 'runtime', run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    status: 'active',
    leadSessionId: 'ses_lead',
    members: [{ name: 'architect', sessionId: 'ses_child', status: 'running' }],
  }), 'utf8');
  return { root, run };
};

describe('room form watch', () => {
  it('announces a subagent question to the room and wakes the lead once', async () => {
    const { root, run } = makeRun();
    const prompts = [];
    const forms = [{ id: 'form-1', sessionID: 'ses_child', title: 'What should the note cover?', fields: [{ options: [{ label: 'Redefine' }, { label: 'Improve' }] }] }];
    const first = announcePendingFormsOnce({
      rootDir: root,
      listForms: () => forms,
      promptSession: async (input) => prompts.push(input),
      broadcastRoomEntry: () => {},
      now: () => 1_800_000_000_000,
    });
    expect(first).toEqual([{ teamRunId: run, formId: 'form-1' }]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].sessionId).toBe('ses_lead');
    expect(prompts[0].text).toContain('form-1');
    expect(prompts[0].text).toContain('session.form.reply');
    const second = announcePendingFormsOnce({
      rootDir: root,
      listForms: () => forms,
      promptSession: async (input) => prompts.push(input),
      broadcastRoomEntry: () => {},
    });
    expect(second).toEqual([]);
    expect(prompts).toHaveLength(1);
  });

  it('ignores forms from sessions outside the run', () => {
    const { root } = makeRun();
    const announced = announcePendingFormsOnce({
      rootDir: root,
      listForms: () => [{ id: 'form-x', sessionID: 'ses_stranger', title: 'nope' }],
      promptSession: async () => {},
      broadcastRoomEntry: () => {},
    });
    expect(announced).toEqual([]);
  });
});
