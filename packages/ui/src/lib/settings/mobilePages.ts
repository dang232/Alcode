import type { SettingsPageSlug } from './metadata';

/**
 * The Settings pages the phone/tablet shell offers.
 *
 * Kept out of `MobileApp` so the metadata, search and mobile-visibility lists
 * can be checked together: a page that exists on desktop but is missing here
 * is unreachable on a phone.
 */
export const MOBILE_SETTINGS_PAGES: readonly SettingsPageSlug[] = [
  'general',
  'isolated-spaces',
  'appearance',
  'chat',
  'notifications',
  'sessions',
  'routing',
  'git',
  'magic-prompts',
  'snippets',
  'behavior',
  'agents',
  'commands',
  'mcp',
  'plugins',
  'skills.installed',
  'skills.catalog',
  'providers',
  'web-search',
  'usage',
  'voice',
  'integrations',
  'about',
  'teams',
  'agent-library',
  'ai-hr',
  'workflows',
  'tools',
  'actors',
  'workspace-usage',
  'workspace-settings',
] as const;
