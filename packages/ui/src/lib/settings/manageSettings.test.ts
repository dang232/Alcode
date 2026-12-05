import { describe, expect, test } from 'bun:test';

import type { I18nKey } from '@/lib/i18n/store';
import { manageI18n } from '@/lib/i18n/messages/manage.i18n';
import { buildSettingsSearchResults } from './search';
import { getSettingsPageMeta, SETTINGS_PAGE_METADATA, type SettingsPageSlug } from './metadata';
import { MOBILE_SETTINGS_PAGES } from './mobilePages';

const MANAGE_SLUGS: SettingsPageSlug[] = [
  'workspace-settings',
  'teams',
  'agent-library',
  'ai-hr',
  'workflows',
  'tools',
  'actors',
  'workspace-usage',
];

const enLookup = new Map(Object.entries(manageI18n.en));
const t = (key: I18nKey): string => enLookup.get(key) ?? key;

const runtimeCtx = {
  isVSCode: false,
  isWeb: true,
  isDesktop: false,
  isMobile: false,
  isDesktopLocalOrigin: false,
  isMac: false,
  isWindows: false,
  isLinux: false,
  routingAvailable: false,
  enterpriseMode: false,
  jevBlockedByEnterprise: false,
};

describe('Manage settings surfaces', () => {
  test('every Manage page has metadata in the manage group', () => {
    for (const slug of MANAGE_SLUGS) {
      const meta = getSettingsPageMeta(slug);
      expect(meta?.slug).toBe(slug);
      expect(meta?.group).toBe('manage');
    }
    expect(SETTINGS_PAGE_METADATA.some((page) => page.group === 'manage')).toBe(true);
  });

  test('every Manage page is reachable from Settings search', () => {
    const queries: Array<[string, SettingsPageSlug]> = [
      ['teams', 'teams'],
      ['workspace defaults', 'workspace-settings'],
      ['agent library', 'agent-library'],
      ['ai hr', 'ai-hr'],
      ['workflows', 'workflows'],
      ['mcp', 'tools'],
      ['watcher', 'actors'],
      ['tokens', 'workspace-usage'],
    ];

    for (const [query, slug] of queries) {
      const results = buildSettingsSearchResults({
        query,
        runtimeCtx,
        t,
        getPageTitle: (page) => page,
      });
      expect(results.some((result) => result.page === slug)).toBe(true);
    }
  });

  test('the mobile settings list includes every new Manage page', () => {
    for (const slug of MANAGE_SLUGS) {
      expect(MOBILE_SETTINGS_PAGES).toContain(slug);
    }
  });

  test('every Manage label exists in all 15 locales with real translations', () => {
    const entries = Object.entries(manageI18n);
    expect(entries).toHaveLength(15);
    const english = Object.keys(manageI18n.en).sort();

    for (const [locale, dictionary] of entries) {
      expect(Object.keys(dictionary).sort()).toEqual(english);
      for (const value of Object.values(dictionary)) {
        expect(String(value).trim().length).toBeGreaterThan(0);
      }
      if (locale === 'en') continue;
      const representativeKeys = [
        'settings.manage.teams.required',
        'settings.manage.workflows.required',
        'settings.manage.actors.watcher',
        'settings.manage.usage.accountingNote',
      ] satisfies ReadonlyArray<keyof typeof manageI18n.en>;
      for (const key of representativeKeys) {
        expect(dictionary[key]).not.toBe(manageI18n.en[key]);
      }
    }
  });

  test('count and name placeholders survive translation', () => {
    for (const [, dictionary] of Object.entries(manageI18n)) {
      expect(dictionary['settings.manage.workflows.stage.index']).toContain('{index}');
      expect(dictionary['settings.manage.aiHr.caps.windowValue']).toContain('{hours}');
      expect(dictionary['settings.manage.tools.openServer']).toContain('{name}');
      expect(dictionary['settings.manage.aiHr.history.total']).toContain('{total}');
    }
  });
});
