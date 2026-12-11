import { z } from 'zod';

export type WorkspaceOutputFormat = 'markdown' | 'json' | 'files';

export interface WorkspacePreferences {
  name: string;
  description: string;
  icon: string;
  defaultProjectId: string;
  defaultModel: string;
  defaultVariant: string;
  defaultTeam: string;
  defaultWorkflow: string;
  maxParallelMembers: number;
  maxTokens: number;
  maxCostUsd: number;
  outputDirectory: string;
  outputFormat: WorkspaceOutputFormat;
  notifications: boolean;
  mcpServerNames: string[];
  modelTiers: { simple: string; mid: string; extreme: string };
  /** How the team writes to the owner: a preset, or `custom` plus instructions. */
  teamVoicePreset: 'default' | 'concise' | 'warm' | 'explanatory' | 'custom';
  teamVoice: string;
}

export const DEFAULT_WORKSPACE_PREFERENCES: WorkspacePreferences = Object.freeze({
  name: 'Agent Workspace',
  description: '',
  icon: 'sparkles',
  defaultProjectId: '',
  defaultModel: '',
  defaultVariant: '',
  defaultTeam: '',
  defaultWorkflow: '',
  maxParallelMembers: 4,
  maxTokens: 0,
  maxCostUsd: 0,
  outputDirectory: '',
  outputFormat: 'markdown',
  notifications: true,
  mcpServerNames: [],
  modelTiers: { simple: '', mid: '', extreme: '' },
  teamVoicePreset: 'default',
  teamVoice: '',
});

const boundedText = (max: number) => z.string().trim().transform((value) => value.slice(0, max));

const modelTierSchema = boundedText(300).catch('');
const modelTiersSchema = z.object({
  simple: modelTierSchema,
  mid: modelTierSchema,
  extreme: modelTierSchema,
}).catch(DEFAULT_WORKSPACE_PREFERENCES.modelTiers);

const workspacePreferencesSchema = z.object({
  name: boundedText(120).catch(DEFAULT_WORKSPACE_PREFERENCES.name),
  description: boundedText(2000).catch(DEFAULT_WORKSPACE_PREFERENCES.description),
  icon: boundedText(64).catch(DEFAULT_WORKSPACE_PREFERENCES.icon),
  defaultProjectId: boundedText(200).catch(DEFAULT_WORKSPACE_PREFERENCES.defaultProjectId),
  defaultModel: boundedText(300).catch(DEFAULT_WORKSPACE_PREFERENCES.defaultModel),
  defaultVariant: boundedText(100).catch(DEFAULT_WORKSPACE_PREFERENCES.defaultVariant),
  defaultTeam: boundedText(200).catch(DEFAULT_WORKSPACE_PREFERENCES.defaultTeam),
  defaultWorkflow: boundedText(200).catch(DEFAULT_WORKSPACE_PREFERENCES.defaultWorkflow),
  maxParallelMembers: z.number().int().min(1).max(64).catch(DEFAULT_WORKSPACE_PREFERENCES.maxParallelMembers),
  maxTokens: z.number().refine(Number.isFinite).min(0).max(Number.MAX_SAFE_INTEGER).catch(DEFAULT_WORKSPACE_PREFERENCES.maxTokens),
  maxCostUsd: z.number().refine(Number.isFinite).min(0).max(Number.MAX_SAFE_INTEGER).catch(DEFAULT_WORKSPACE_PREFERENCES.maxCostUsd),
  outputDirectory: boundedText(2000).catch(DEFAULT_WORKSPACE_PREFERENCES.outputDirectory),
  outputFormat: z.enum(['markdown', 'json', 'files']).catch(DEFAULT_WORKSPACE_PREFERENCES.outputFormat),
  notifications: z.boolean().catch(DEFAULT_WORKSPACE_PREFERENCES.notifications),
  mcpServerNames: z.array(z.string().trim()).transform((entries) => [...entries.filter(Boolean)].slice(0, 64)).catch(DEFAULT_WORKSPACE_PREFERENCES.mcpServerNames),
  modelTiers: modelTiersSchema,
  teamVoicePreset: z.enum(['default', 'concise', 'warm', 'explanatory', 'custom']).catch(DEFAULT_WORKSPACE_PREFERENCES.teamVoicePreset),
  teamVoice: boundedText(400).catch(DEFAULT_WORKSPACE_PREFERENCES.teamVoice),
}).partial();

export type WorkspacePreferencesInput = z.input<typeof workspacePreferencesSchema>;

export const parseWorkspacePreferences = (value: WorkspacePreferencesInput | null | []): WorkspacePreferences | undefined => {
  const parsed = workspacePreferencesSchema.safeParse(value);
  if (!parsed.success) return undefined;
  return { ...DEFAULT_WORKSPACE_PREFERENCES, ...parsed.data };
};
