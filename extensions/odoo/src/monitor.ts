/**
 * Inbound message monitor for Odoo.
 *
 * Connects to Odoo's WebSocket bus for real-time notifications
 * and polls as a fallback. Dispatches messages to the OpenClaw agent.
 */

import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import type { ResolvedOdooAccount } from "./accounts.js";
import { OdooClient, type FormattedOdooMessage } from "./odoo-client.js";
import { getOdooRuntime } from "./runtime.js";

type OpenClawConfig = { channels?: Record<string, any>; [key: string]: any };

export type OdooMonitorOptions = {
  account: ResolvedOdooAccount;
  config: OpenClawConfig;
  abortSignal?: AbortSignal;
  log?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
};

// Dedup set: track processed message IDs to avoid duplicates (WS + polling overlap)
const MAX_DEDUP_SIZE = 10_000;

export async function startOdooMonitor(options: OdooMonitorOptions): Promise<void> {
  const { account, config, abortSignal, log, error } = options;
  const reconnectDelay = (account.config.reconnectDelay ?? 5) * 1000;
  const pollInterval = (account.config.pollInterval ?? 15) * 1000;

  const processedMessageIds = new Set<number>();
  const processedOrder: number[] = [];

  function trackProcessed(msgId: number) {
    if (processedMessageIds.has(msgId)) return;
    processedMessageIds.add(msgId);
    processedOrder.push(msgId);
    // FIFO eviction
    while (processedOrder.length > MAX_DEDUP_SIZE) {
      const oldest = processedOrder.shift()!;
      processedMessageIds.delete(oldest);
    }
  }

  while (!abortSignal?.aborted) {
    const client = new OdooClient(account.config);
    try {
      await client.connect();
      log?.(`[odoo:${account.accountId}] authenticated as partner_id=${client.partnerIdValue}`);

      // Catch up on unread notifications
      await catchUp(client, account, processedMessageIds, trackProcessed, config, log);

      // Start dual-mode listening: WebSocket + polling fallback
      await Promise.race([
        listenWebSocket(client, account, processedMessageIds, trackProcessed, config, abortSignal, log, error),
        pollLoop(client, account, processedMessageIds, trackProcessed, config, pollInterval, abortSignal, log),
      ]);
    } catch (err) {
      error?.(`[odoo:${account.accountId}] connection error: ${err}`);
    }

    if (abortSignal?.aborted) break;
    log?.(`[odoo:${account.accountId}] reconnecting in ${reconnectDelay / 1000}s...`);
    await sleep(reconnectDelay);
  }
}

async function catchUp(
  client: OdooClient,
  account: ResolvedOdooAccount,
  processedIds: Set<number>,
  track: (id: number) => void,
  config: OpenClawConfig,
  log?: (...args: any[]) => void,
): Promise<void> {
  log?.(`[odoo:${account.accountId}] catching up on unread notifications...`);
  const { messages, notifIds } = await client.getUnreadNotifications();

  for (const msg of messages) {
    if (processedIds.has(msg.id)) continue;
    // Skip own messages
    if (Array.isArray(msg.author_id) && msg.author_id[0] === client.partnerIdValue) continue;

    const formatted = client.formatMessage(msg);
    if (formatted) {
      await dispatchToAgent(formatted, account, config);
      track(msg.id);
    }
  }

  await client.markNotificationsRead(notifIds);
  log?.(`[odoo:${account.accountId}] caught up on ${messages.length} messages`);
}

async function listenWebSocket(
  client: OdooClient,
  account: ResolvedOdooAccount,
  processedIds: Set<number>,
  track: (id: number) => void,
  config: OpenClawConfig,
  abortSignal?: AbortSignal,
  log?: (...args: any[]) => void,
  error?: (...args: any[]) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    client.listenBus({
      signal: abortSignal,
      onNotifications: (notifications) => {
        for (const notif of notifications) {
          void processNotification(notif, client, account, processedIds, track, config, log).catch(
            (err) => error?.(`[odoo:${account.accountId}] notification processing error: ${err}`),
          );
        }
      },
      onError: (err) => {
        error?.(`[odoo:${account.accountId}] WebSocket error: ${err.message}`);
        reject(err);
      },
      onClose: () => {
        log?.(`[odoo:${account.accountId}] WebSocket closed`);
        resolve();
      },
    });
  });
}

async function pollLoop(
  client: OdooClient,
  account: ResolvedOdooAccount,
  processedIds: Set<number>,
  track: (id: number) => void,
  config: OpenClawConfig,
  interval: number,
  abortSignal?: AbortSignal,
  log?: (...args: any[]) => void,
): Promise<void> {
  while (!abortSignal?.aborted) {
    await sleep(interval);
    if (abortSignal?.aborted) break;

    try {
      const { messages, notifIds } = await client.getUnreadNotifications();
      for (const msg of messages) {
        if (processedIds.has(msg.id)) continue;
        if (Array.isArray(msg.author_id) && msg.author_id[0] === client.partnerIdValue) continue;

        const formatted = client.formatMessage(msg);
        if (formatted) {
          await dispatchToAgent(formatted, account, config);
          track(msg.id);
        }
      }
      await client.markNotificationsRead(notifIds);
    } catch {
      // Polling errors are non-fatal; WebSocket is primary
    }
  }
}

async function processNotification(
  notif: any,
  client: OdooClient,
  account: ResolvedOdooAccount,
  processedIds: Set<number>,
  track: (id: number) => void,
  config: OpenClawConfig,
  log?: (...args: any[]) => void,
): Promise<void> {
  // Only process mail.record/insert events
  const type = notif.type;
  if (type !== "mail.record/insert") return;

  const payload = notif.payload;
  if (!payload) return;

  // Extract message records from payload
  const messageRecords = payload.Message ?? payload.mail_message ?? [];
  const messages = Array.isArray(messageRecords) ? messageRecords : [messageRecords];

  for (const record of messages) {
    const msgId = record.id;
    if (!msgId || processedIds.has(msgId)) continue;

    // Skip own messages
    const authorId = record.author?.id ?? (Array.isArray(record.author_id) ? record.author_id[0] : null);
    if (authorId === client.partnerIdValue) continue;

    // Fetch full message details via JSON-RPC
    try {
      const fullMessages = await client.call(
        "mail.message",
        "search_read",
        [[["id", "=", msgId]]],
        {
          fields: ["body", "author_id", "model", "res_id", "record_name", "date"],
        },
      );
      if (fullMessages && fullMessages.length > 0) {
        const formatted = client.formatMessage(fullMessages[0]);
        if (formatted) {
          await dispatchToAgent(formatted, account, config);
          track(msgId);
        }
      }
    } catch (err) {
      log?.(`[odoo:${account.accountId}] failed to fetch message ${msgId}: ${err}`);
    }
  }
}

/**
 * Dispatch a formatted Odoo message to the OpenClaw agent pipeline.
 */
async function dispatchToAgent(
  formatted: FormattedOdooMessage,
  account: ResolvedOdooAccount,
  config: OpenClawConfig,
): Promise<void> {
  const runtime = getOdooRuntime();
  const isGroup = formatted.model === "discuss.channel";

  const { route, buildEnvelope } = runtime.channel.routing.resolveInboundRouteEnvelopeBuilder({
    cfg: config,
    channel: "odoo",
    accountId: account.accountId,
    peer: {
      kind: isGroup ? "group" : "direct",
      id: formatted.sessionKey,
    },
  });

  const { body } = buildEnvelope({
    channel: "Odoo",
    from: formatted.senderName,
    body: formatted.message,
  });

  const ctxPayload = runtime.channel.reply.finalizeInboundContext({
    Body: body,
    BodyForAgent: formatted.message,
    RawBody: formatted.message,
    CommandBody: formatted.message,
    From: `odoo:${formatted.senderId}`,
    To: `odoo:${formatted.model}:${formatted.resId}`,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: isGroup ? "channel" : "direct",
    ConversationLabel: `${formatted.model}/${formatted.resId}`,
    SenderName: formatted.senderName,
    SenderId: String(formatted.senderId),
    Provider: "odoo",
    Surface: "odoo",
    MessageSid: formatted.idempotencyKey,
    MessageSidFull: formatted.idempotencyKey,
    OriginatingChannel: "odoo",
    OriginatingTo: `odoo:${formatted.model}:${formatted.resId}`,
  });

  await runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: ctxPayload,
    cfg: config,
    dispatcherOptions: {
      deliver: async (payload) => {
        await deliverOdooReply(payload, account, formatted);
      },
    },
  });
}

async function deliverOdooReply(
  payload: any,
  account: ResolvedOdooAccount,
  original: FormattedOdooMessage,
): Promise<void> {
  const { sendOdooMessage } = await import("./send.js");
  const text = payload.text ?? payload.body ?? "";
  if (!text) return;

  await sendOdooMessage({
    account,
    sessionKey: original.sessionKey,
    text,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
