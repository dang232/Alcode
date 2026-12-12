import * as z from "zod"

export const TeamModeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  tmux_visualization: z.boolean().default(false),
  max_parallel_members: z.number().int().min(1).max(8).default(4),
  max_members: z.number().int().min(1).max(8).default(8),
  max_messages_per_run: z.number().int().min(1).default(10000),
  max_wall_clock_minutes: z.number().int().min(1).default(120),
  max_member_turns: z.number().int().min(1).default(500),
  max_tokens_per_run: z.number().int().positive().optional(),
  max_cost_usd_per_run: z.number().positive().optional(),
  max_turns_per_run: z.number().int().positive().optional(),
  max_tool_calls_per_run: z.number().int().positive().optional(),
  max_retries_per_run: z.number().int().nonnegative().optional(),
  max_worktrees_per_run: z.number().int().positive().optional(),
  max_tokens_per_agent: z.number().int().positive().optional(),
  max_cost_usd_per_agent: z.number().positive().optional(),
  max_turns_per_agent: z.number().int().positive().optional(),
  max_tool_calls_per_agent: z.number().int().positive().optional(),
  max_retries_per_agent: z.number().int().nonnegative().optional(),
  max_minutes_per_agent: z.number().int().positive().optional(),
  max_worktrees_per_agent: z.number().int().positive().optional(),
  base_dir: z.string().optional(),
  message_payload_max_bytes: z.number().int().min(1024).default(32768),
  recipient_unread_max_bytes: z.number().int().min(1024).default(262144),
  mailbox_poll_interval_ms: z.number().int().min(500).default(3000),
})

export type TeamModeConfig = z.infer<typeof TeamModeConfigSchema>
