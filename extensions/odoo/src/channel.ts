/**
 * Odoo Discuss channel plugin for OpenClaw.
 *
 * Connects to Odoo's messaging system (Discuss channels, task chatter, etc.)
 * via WebSocket bus for real-time notifications and JSON-RPC for posting.
 */

import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import { getChatChannelMeta, DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/core";
import { createLazyRuntimeNamedExport } from "openclaw/plugin-sdk/lazy-runtime";
import {
  resolveOdooAccount,
  listOdooAccountIds,
  resolveDefaultOdooAccountId,
  type ResolvedOdooAccount,
} from "./accounts.js";
import { getOdooRuntime } from "./runtime.js";
import { parseOdooSessionKey, buildOdooSessionKey } from "./session-key.js";

const meta = getChatChannelMeta("odoo");

const loadOdooChannelRuntime = createLazyRuntimeNamedExport(
  () => import("./monitor.js"),
  "startOdooMonitor",
);

export const odooPlugin: ChannelPlugin<ResolvedOdooAccount> = {
  id: "odoo",
  meta: {
    ...meta,
    displayName: "Odoo Discuss",
    description: "Connect to Odoo Discuss channels and document chatter",
  },
  capabilities: {
    chatTypes: ["direct", "group"],
    reactions: false,
    threads: false,
    media: false,
    nativeCommands: false,
    blockStreaming: true,
  },
  streaming: {
    blockStreamingCoalesceDefaults: { minChars: 500, idleMs: 2000 },
  },
  reload: { configPrefixes: ["channels.odoo"] },
  config: {
    sectionKey: "odoo",
    listAccountIds: listOdooAccountIds,
    resolveDefaultAccountId: resolveDefaultOdooAccountId,
    resolveAccount: ({ cfg, accountId }) => resolveOdooAccount({ cfg, accountId }),
    isConfigured: (account) => account.configured,
    describeAccount: (account) => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
    }),
  },
  security: {
    resolveDmPolicy: () => ({ policy: "open" }),
  },
  messaging: {
    normalizeTarget: (raw) => raw?.trim() ?? null,
    targetResolver: {
      looksLikeId: (raw) => {
        const trimmed = raw.trim();
        return /^odoo:.+:\d+$/.test(trimmed) || /^[\w.]+:\d+$/.test(trimmed);
      },
      hint: "<model:res_id> or <odoo:host:model:res_id>",
    },
  },
  outbound: {
    deliveryMode: "direct",
    chunker: (text, limit) => getOdooRuntime().channel.text.chunkMarkdownText(text, limit),
    chunkerMode: "markdown",
    textChunkLimit: 10_000,
    resolveTarget: ({ to }) => {
      const trimmed = to?.trim() ?? "";
      if (!trimmed) {
        return { ok: false, error: "Odoo target required (e.g. discuss.channel:8 or project.task:42)" };
      }
      // Accept either full session key or model:id shorthand
      const parsed = parseOdooSessionKey(trimmed);
      if (parsed) {
        return { ok: true, to: trimmed };
      }
      // Try model:id shorthand
      const match = trimmed.match(/^([\w.]+):(\d+)$/);
      if (match) {
        return { ok: true, to: trimmed };
      }
      return { ok: false, error: `Invalid Odoo target: ${trimmed}` };
    },
    sendText: async ({ cfg, to, text, accountId }) => {
      const account = resolveOdooAccount({ cfg, accountId });
      const { sendOdooMessage } = await import("./send.js");
      return await sendOdooMessage({
        account,
        sessionKey: to,
        text,
      });
    },
  },
  gateway: {
    startAccount: async (ctx) => {
      const account = ctx.account;
      ctx.log?.info(`[odoo:${account.accountId}] starting Odoo monitor`);

      const { startOdooMonitor } = await import("./monitor.js");
      await startOdooMonitor({
        account,
        config: ctx.cfg,
        abortSignal: ctx.abortSignal,
        log: (...args: any[]) => ctx.log?.info(...args),
        error: (...args: any[]) => ctx.log?.error(...args),
      });
    },
  },
};
