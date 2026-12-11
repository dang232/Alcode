import { describe, expect, test } from 'bun:test';

import { splitMentions } from './roomRows';

const NAMES = ['architect', 'reviewer', 'workspace-software-team-lead'];

describe('splitMentions', () => {
  test('a known mention becomes a mention part, prose stays text', () => {
    const parts = splitMentions('ping @architect and @Reviewer ok', NAMES);
    expect(parts).toEqual([
      { kind: 'text', text: 'ping ' },
      { kind: 'mention', name: 'architect' },
      { kind: 'text', text: ' and ' },
      { kind: 'mention', name: 'reviewer' },
      { kind: 'text', text: ' ok' },
    ]);
  });

  test('the longest lane name wins over its prefix', () => {
    const parts = splitMentions('@workspace-software-team-lead status?', NAMES);
    expect(parts[0]).toEqual({ kind: 'mention', name: 'workspace-software-team-lead' });
    expect(parts[1]).toEqual({ kind: 'text', text: ' status?' });
  });

  test('an unknown name and an email address stay text', () => {
    const text = 'mail me at a@architect.dev or @nobody';
    expect(splitMentions(text, NAMES)).toEqual([{ kind: 'text', text }]);
  });
});
