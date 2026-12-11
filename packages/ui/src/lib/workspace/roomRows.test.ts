import { describe, expect, test } from 'bun:test';

import { extractFilePaths, looksLikeMarkdown, splitMentions } from './roomRows';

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

describe('room message content', () => {
  test('a table or a fenced diagram goes through the markdown renderer', () => {
    expect(looksLikeMarkdown('| check | exit |\n|---|---|\n| tests | 0 |')).toBe(true);
    expect(looksLikeMarkdown('```mermaid\nflowchart LR\n  A-->B\n```')).toBe(true);
    expect(looksLikeMarkdown('QA verdict: BLOCK, see the report')).toBe(false);
  });

  test('cited artefacts become openable paths, deduped and bounded', () => {
    const paths = extractFilePaths('report tmp/qa-gate-20261212/QA-REPORT.md and `server/index.ts:716` plus tmp/qa-gate-20261212/QA-REPORT.md');
    expect(paths).toEqual(['tmp/qa-gate-20261212/QA-REPORT.md', 'server/index.ts']);
    expect(extractFilePaths('no files here, just words')).toEqual([]);
  });
});
