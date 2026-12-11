import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';

export const routerStatusRpc = defineRpc({
  name: 'router.status',
  input: z.object({}),
  output: z.object({
    healthFile: z.string(),
    alanBestModel: z.string().nullable(),
    alanAvailableCount: z.number(),
    activeSessions: z.number(),
    cooldowns: z.array(z.object({
      key: z.string(),
      kind: z.string(),
      provider: z.string().optional(),
      model: z.string().optional(),
      pool: z.string().optional(),
      reason: z.string(),
      count: z.number(),
      remainingMs: z.number(),
    })),
  }),
});

export const routerResetRpc = defineRpc({
  name: 'router.reset',
  input: z.object({
    target: z.string().optional(),
  }),
  output: z.object({
    cleared: z.union([z.literal('all'), z.number()]),
  }),
});

export const routerCompactionRpc = defineSubscription({
  name: 'router.compaction',
  input: z.object({ agentId: z.string().min(1) }),
  event: z.object({
    id: z.string(),
    agentId: z.string(),
    status: z.enum(['loading', 'completed', 'failed', 'canceled']),
    trigger: z.enum(['manual', 'auto']),
    text: z.string(),
  }),
});

export const routerCancelCompactionRpc = defineRpc({
  name: 'router.cancel_compaction',
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ canceled: z.boolean() }),
});

export const routerCompactRpc = defineRpc({
  name: 'router.compact',
  input: z.object({
    agentId: z.string().min(1),
    targetProvider: z.string().min(1).optional(),
    targetModel: z.string().min(1).optional(),
    targetModeId: z.string().min(1).optional(),
    archiveOld: z.boolean().optional(),
  }),
  output: z.object({
    mode: z.enum(['in-place', 'replaced']),
    agentId: z.string(),
    previousAgentId: z.string().optional(),
    compactedBy: z.string(),
    summary: z.string(),
    provider: z.string(),
    model: z.string().nullable(),
  }),
});

export const routerSwitchRpc = defineRpc({
  name: 'router.switch',
  input: z.object({
    agentId: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    modeId: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    archiveOld: z.boolean().optional(),
  }),
  output: z.object({
    mode: z.enum(['in-place', 'replaced']),
    agentId: z.string(),
    previousAgentId: z.string().optional(),
    compactedBy: z.string(),
    summary: z.string(),
    provider: z.string(),
    model: z.string().nullable(),
  }),
});

export const routerConfigureRpc = defineRpc({
  name: 'router.configure',
  input: z.object({
    agentId: z.string().min(1),
    permissions: z.enum(['ask', 'full-access']).optional(),
    thinkingOptionId: z.string().nullable().optional(),
  }),
  output: z.object({
    agentId: z.string(),
    permissions: z.enum(['ask', 'full-access']),
    thinkingOptionId: z.string().nullable(),
  }),
});
