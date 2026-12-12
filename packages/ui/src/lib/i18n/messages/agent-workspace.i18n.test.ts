import { describe, expect, test } from 'bun:test';

import { agentWorkspaceI18n } from './agent-workspace.i18n';

const locales = ['en', 'de', 'fr', 'nl', 'es', 'ja', 'pt-BR', 'uk', 'ko', 'pl', 'zh-CN', 'zh-TW', 'tr', 'ar', 'he'] as const;

describe('agent workspace i18n', () => {
  test('every locale defines the same typed keys', () => {
    const englishKeys = Object.keys(agentWorkspaceI18n.en).sort();
    for (const locale of locales) {
      expect(Object.keys(agentWorkspaceI18n[locale]).sort()).toEqual(englishKeys);
    }
  });

  test('every locale has non-empty copy and keeps the team placeholder', () => {
    for (const locale of locales) {
      for (const value of Object.values(agentWorkspaceI18n[locale])) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
      expect(agentWorkspaceI18n[locale]['chat.agentWorkspace.strip.summaryTeam']).toContain('{team}');
    }
  });

  test('non-English locales carry translated launch copy', () => {
    const key = 'chat.agentWorkspace.start';
    for (const locale of locales) {
      if (locale === 'en') continue;
      expect(agentWorkspaceI18n[locale][key]).not.toBe(agentWorkspaceI18n.en[key]);
    }
  });

  test('each workspace status family is fully translated in every locale', () => {
    const families = [
      'workspace.status.run.',
      'workspace.status.task.',
      'workspace.actor.kind.',
      'workspace.actor.status.',
      'workspace.baseline.',
      'workspace.integration.status.',
      'workspace.check.status.',
      'workspace.approval.status.',
      'workspace.artifact.status.',
      'workspace.event.',
    ];
    for (const locale of locales) {
      const entries = Object.entries(agentWorkspaceI18n[locale]);
      for (const family of families) {
        const values = entries.filter(([key]) => key.startsWith(family));
        expect(values.length).toBeGreaterThan(0);
        for (const [, value] of values) {
          expect(value.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  test('representative event and status labels are not English placeholders', () => {
    const keys = [
      'workspace.status.run.running',
      'workspace.status.task.completed',
      'workspace.baseline.mode.snapshotCurrentWork',
      'workspace.event.approval',
    ] as const;
    for (const locale of locales) {
      if (locale === 'en') continue;
      for (const key of keys) {
        expect(agentWorkspaceI18n[locale][key]).not.toBe(agentWorkspaceI18n.en[key]);
      }
    }
  });
});
