import type { AuthenticationCreds, SignalDataTypeMap, WAMessage, WASocket } from "@whiskeysockets/baileys";
import { config } from "./config";
import { prisma } from "./db";
import { hasMention } from "./mentions";
import { markGroupMessageDeleted, saveGroupMessage, storedMessageParticipant } from "./message-store";

// The direct WhatsApp Web connection (Baileys) for the bot number: the only link to WhatsApp. Group messages come in
// through it, are kept in the message store and go through the processing pipeline; sending, deleting messages and
// removing members go out through it. It starts once an admin links it from the dashboard with a QR code.

type Baileys = typeof import("@whiskeysockets/baileys");
type IncomingWebhook = {
  typeWebhook: "incomingMessageReceived";
  idMessage: string;
  timestamp?: number;
  senderData: { chatId: string; sender: string };
  messageData: Record<string, unknown>;
};
export type SocketStatus = "not_linked" | "connecting" | "waiting_for_qr" | "connected" | "logged_out";

// Baileys is an ES module; a plain import() keeps it loadable from this CommonJS build on any Node version.
const importEsm = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<Baileys>;

let baileys: Baileys | null = null;
let socket: WASocket | null = null;
let status: SocketStatus = "not_linked";
let lastQr: string | null = null;
let lastError: string | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let incomingHandler: ((webhook: IncomingWebhook) => Promise<void>) | null = null;
let historyHandler: ((stored: number) => void) | null = null;
/** Set while an on-demand history request waits for WhatsApp's answer. */
let historyWaiter: ((messages: WAMessage[]) => void) | null = null;
const participantByMessageId = new Map<string, string>();

type SocketLogger = {
  level: string;
  child(obj: Record<string, unknown>): SocketLogger;
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
};

const quietLogger: SocketLogger = {
  level: "warn",
  child: () => quietLogger,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: (obj, msg) => console.warn("[whatsapp-socket]", msg ?? "", obj instanceof Error ? obj.message : ""),
  error: (obj, msg) => console.error("[whatsapp-socket]", msg ?? "", obj instanceof Error ? obj.message : "")
};

export function onSocketGroupMessage(handler: (webhook: IncomingWebhook) => Promise<void>): void {
  incomingHandler = handler;
}

/** Called after WhatsApp sent missed group messages as history, with how many were stored. */
export function onSocketHistorySynced(handler: (stored: number) => void): void {
  historyHandler = handler;
}

/** The sender of a group message is needed to delete it for everyone. */
export function rememberMessageParticipant(messageId: string, senderId: string, overwrite = false): void {
  if (!messageId || !senderId || (!overwrite && participantByMessageId.has(messageId))) return;
  participantByMessageId.set(messageId, senderId.replace(/@c\.us$/, "@s.whatsapp.net"));
  if (participantByMessageId.size > 10_000) {
    const oldest = participantByMessageId.keys().next().value;
    if (oldest) participantByMessageId.delete(oldest);
  }
}

export function isSocketConnected(): boolean {
  return status === "connected" && socket !== null;
}

export function getSocketState(): {
  status: SocketStatus;
  qr: string | null;
  phone: string | null;
  error: string | null;
  /** WhatsApp's code for the last drop, e.g. 440 replaced by another server, 401 logged out. */
  code: number | null;
  /** When the next reconnect attempt runs, if one is scheduled. */
  retryAt: string | null;
} {
  const userId = socket?.user?.id ?? null;
  return {
    status,
    qr: lastQr,
    phone: userId ? userId.split(":")[0]!.split("@")[0]! : null,
    error: lastError,
    code: lastCode,
    retryAt: retryAt ? new Date(retryAt).toISOString() : null
  };
}

export class WhatsAppNotConnectedError extends Error {
  constructor() {
    super("واتساب غير متصل حالياً. النظام يعيد الاتصال تلقائياً خلال دقيقة؛ إذا ظهر رمز QR في قسم «ربط واتساب» امسحه من جوال البوت.");
    this.name = "WhatsAppNotConnectedError";
  }
}

function connectedSocket(): { sock: WASocket; groupId: string } {
  if (!socket || status !== "connected") throw new WhatsAppNotConnectedError();
  if (!config.whatsappGroupId) throw new Error("WHATSAPP_GROUP_ID is not set.");
  return { sock: socket, groupId: config.whatsappGroupId };
}

/** Deletes a group message for everyone. Throws when the sender of the message is unknown. */
export async function deleteViaSocket(messageId: string): Promise<void> {
  const { sock, groupId } = connectedSocket();
  const participant = participantByMessageId.get(messageId) ?? await storedMessageParticipant(messageId);
  if (!participant) throw new Error(`The sender of message ${messageId} is unknown, so it cannot be deleted.`);
  await sock.sendMessage(groupId, { delete: { remoteJid: groupId, id: messageId, participant, fromMe: false } });
  await markGroupMessageDeleted(messageId);
}

export type SocketGroupParticipant = { ids: string[]; isAdmin: boolean };
const PARTICIPANTS_CACHE_MS = 60_000;
let participantsCache: { at: number; participants: SocketGroupParticipant[] } | null = null;

/** Group members read from WhatsApp, cached for a minute; `fresh` skips the cache. */
export async function getGroupParticipantsViaSocket(fresh = false): Promise<SocketGroupParticipant[]> {
  if (!fresh && participantsCache && Date.now() - participantsCache.at < PARTICIPANTS_CACHE_MS) return participantsCache.participants;
  const { sock, groupId } = connectedSocket();
  const metadata = await sock.groupMetadata(groupId);
  // The group creator counts as an admin even if WhatsApp no longer marks them as one.
  const ownerIds = new Set([metadata.owner, metadata.ownerJid].filter((id): id is string => Boolean(id)));
  const participants = metadata.participants.map((participant) => {
    const ids = [participant.jid, participant.id, participant.lid].filter((id): id is string => Boolean(id));
    return {
      ids,
      isAdmin: Boolean(participant.admin || participant.isAdmin || participant.isSuperAdmin || ids.some((id) => ownerIds.has(id)))
    };
  });
  participantsCache = { at: Date.now(), participants };
  return participants;
}

export type ParticipantUpdateResult = { done: string[]; failed: Array<{ phone: string; status: string }> };

/**
 * Adds or removes members, many per WhatsApp request. Returns the phones WhatsApp confirmed and, for the others,
 * the status it answered with (403: their privacy blocks being added, 409: already a member, 408: they left recently).
 */
export async function updateParticipantsViaSocket(phones: string[], action: "add" | "remove"): Promise<ParticipantUpdateResult> {
  const { sock, groupId } = connectedSocket();
  const done: string[] = [];
  const failed: Array<{ phone: string; status: string }> = [];
  for (let start = 0; start < phones.length; start += 50) {
    const chunk = phones.slice(start, start + 50);
    const results = await sock.groupParticipantsUpdate(groupId, chunk.map((phone) => `${phone}@s.whatsapp.net`), action);
    chunk.forEach((phone, index) => {
      // In a LID-addressed group WhatsApp may answer with the anonymous id; then the answers follow the request order.
      const result = results.find((item) => item.jid?.split("@")[0]?.split(":")[0] === phone) ??
        (results.length === chunk.length ? results[index] : undefined);
      if (result?.status === "200") done.push(phone);
      else failed.push({ phone, status: result?.status ?? "no answer" });
    });
  }
  participantsCache = null;
  return { done, failed };
}

// When a recipient's phone cannot decrypt a message the bot sent, it asks for it again. Baileys can only resend it
// from this copy; without it the recipient sees "Waiting for this message" instead of the text.
const sentMessages = new Map<string, WAMessage["message"]>();

function rememberSentMessage(sent: WAMessage | undefined): void {
  const id = sent?.key.id;
  if (!id || !sent.message) return;
  sentMessages.set(id, sent.message);
  if (sentMessages.size > 2_000) {
    const oldest = sentMessages.keys().next().value;
    if (oldest) sentMessages.delete(oldest);
  }
}

export async function sendPrivateViaSocket(phone: string, message: string): Promise<void> {
  const { sock } = connectedSocket();
  rememberSentMessage(await sock.sendMessage(`${phone}@s.whatsapp.net`, { text: message }));
}

export async function sendViaSocket(message: string): Promise<void> {
  const { sock, groupId } = connectedSocket();
  rememberSentMessage(await sock.sendMessage(groupId, { text: message }));
}

/**
 * Asks WhatsApp for the group's messages of the last `hours`, 50 at a time going back from the newest stored one,
 * and stores them with their reactions. Returns how far back it got. The caller runs commission recovery after.
 */
export async function requestRecentGroupHistory(hours: number): Promise<{ batches: number; messages: number; reachedBack: string | null; complete: boolean }> {
  const { sock, groupId } = connectedSocket();
  const cutoffSeconds = Math.floor(Date.now() / 1000) - hours * 60 * 60;
  // The starting point must be a real group message, not a reaction or a reaction saved from history.
  const recent = await prisma.whatsAppMessage.findMany({
    orderBy: { timestamp: "desc" },
    take: 50,
    select: { id: true, participant: true, timestamp: true, record: true }
  });
  const newest = recent.find((row) => !row.id.includes(":reaction:") &&
    (row.record as { typeMessage?: string } | null)?.typeMessage !== "reactionMessage");
  if (!newest) throw new Error("ما في ولا رسالة محفوظة من الجروب لسا؛ استنى توصل رسالة جديدة بعد الربط وجرّب مرة ثانية.");
  let anchor: { key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }; timestampMs: number } = {
    key: { remoteJid: groupId, id: newest.id, fromMe: false, participant: newest.participant || undefined },
    timestampMs: Number(newest.timestamp) * 1000
  };
  let batches = 0;
  let messages = 0;
  let oldestSeconds = Number(newest.timestamp);
  while (oldestSeconds > cutoffSeconds && batches < 40) {
    const answer = new Promise<WAMessage[]>((resolve) => {
      const timer = setTimeout(() => {
        historyWaiter = null;
        resolve([]);
      }, 30_000);
      historyWaiter = (received) => {
        clearTimeout(timer);
        historyWaiter = null;
        resolve(received);
      };
    });
    await sock.fetchMessageHistory(50, anchor.key, anchor.timestampMs);
    const received = await answer;
    batches += 1;
    const older = received
      .filter((message) => message.key.id && Number(message.messageTimestamp ?? 0) > 0)
      .sort((left, right) => Number(left.messageTimestamp) - Number(right.messageTimestamp));
    if (!older.length) break;
    messages += older.length;
    const oldest = older[0]!;
    const oldestTimestamp = Number(oldest.messageTimestamp);
    if (oldestTimestamp >= oldestSeconds && oldest.key.id === anchor.key.id) break;
    oldestSeconds = oldestTimestamp;
    anchor = {
      key: { remoteJid: groupId, id: oldest.key.id!, fromMe: Boolean(oldest.key.fromMe), participant: oldest.key.participant ?? undefined },
      timestampMs: oldestTimestamp * 1000
    };
    // Let the batch reach the store before the next request.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  return {
    batches,
    messages,
    reachedBack: messages ? new Date(oldestSeconds * 1000).toISOString() : null,
    complete: oldestSeconds <= cutoffSeconds
  };
}

export async function hasStoredSession(): Promise<boolean> {
  const creds = await prisma.whatsAppAuthKey.findUnique({ where: { id: "creds" }, select: { value: true } });
  if (!creds) return false;
  try {
    return Boolean((JSON.parse(creds.value) as { registered?: boolean; me?: unknown }).me);
  } catch {
    return false;
  }
}

// Reconnection. The bot must stay linked: every drop is retried with a growing delay, a failed start is retried, and
// a watchdog restarts the link whenever a saved session exists but nothing is connected. Two things are handled
// apart because they used to unlink the bot:
// - During a deploy Railway runs the old and new server together on the same session. WhatsApp then drops one of
//   them as "replaced" (440). Reconnecting at once made the two kick each other and write the encryption keys at the
//   same time, which corrupted them. A replaced server now waits, and a server that is shutting down never reconnects.
// - "Logged out" (401) can come once from that kind of clash. The session is only wiped after several in a row.
let shuttingDown = false;
let failedAttempts = 0;
let consecutiveSessionErrors = 0;
let connectingSince: number | null = null;
let lastCode: number | null = null;
let retryAt: number | null = null;
const REPLACED_WAIT_MS = 2 * 60_000;
const SESSION_ERROR_CONFIRMATIONS = 3;

const retiredSockets = new WeakSet<WASocket>();

/** Closes a socket on purpose, without logging out, and makes sure its late events are ignored. */
function retireSocket(sock: WASocket | null): void {
  if (!sock) return;
  retiredSockets.add(sock);
  try {
    sock.end(undefined);
  } catch {
    // Already closed.
  }
}

function scheduleReconnect(delayMs: number): void {
  if (shuttingDown) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  retryAt = Date.now() + delayMs;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    retryAt = null;
    status = "not_linked";
    void startWhatsAppSocket();
  }, delayMs);
}

/** 3s, 6s, 12s ... up to a minute. */
function backoffMs(): number {
  failedAttempts += 1;
  return Math.min(60_000, 3_000 * 2 ** Math.min(failedAttempts - 1, 5));
}

export async function startWhatsAppSocket(): Promise<void> {
  if (shuttingDown || socket || status === "connecting") return;
  status = "connecting";
  connectingSince = Date.now();
  lastError = null;
  try {
    baileys ??= await importEsm("@whiskeysockets/baileys");
    await connect(baileys);
  } catch (error) {
    status = "not_linked";
    connectingSince = null;
    lastError = error instanceof Error ? error.message : String(error);
    console.error("WhatsApp socket could not start; retrying:", error);
    scheduleReconnect(backoffMs());
  }
}

/**
 * Runs every minute: brings the link back when a session is saved but the bot is not connected and no retry is
 * pending, and restarts a connection attempt that has hung for over three minutes.
 */
export async function ensureWhatsAppSocket(): Promise<void> {
  if (shuttingDown || reconnectTimer || status === "connected" || status === "waiting_for_qr" || status === "logged_out") return;
  if (status === "connecting") {
    if (connectingSince && Date.now() - connectingSince > 3 * 60_000) {
      console.warn("WhatsApp connection attempt hung; starting it again.");
      const stuck = socket;
      socket = null;
      status = "not_linked";
      connectingSince = null;
      retireSocket(stuck);
      void startWhatsAppSocket();
    }
    return;
  }
  if (await hasStoredSession()) await startWhatsAppSocket();
}

/** Closes the link without logging out, so the next server picks up the same session. Used on shutdown. */
export function stopWhatsAppSocket(): void {
  shuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket;
  socket = null;
  retireSocket(current);
}

export async function logoutWhatsAppSocket(): Promise<void> {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  retryAt = null;
  consecutiveSessionErrors = 0;
  failedAttempts = 0;
  const current = socket;
  socket = null;
  if (current) retiredSockets.add(current);
  try {
    if (current && status === "connected") {
      await Promise.race([current.logout(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    }
  } catch (error) {
    console.warn("WhatsApp socket logout failed:", error);
  }
  retireSocket(current);
  status = "logged_out";
  connectingSince = null;
  await prisma.whatsAppAuthKey.deleteMany({});
  status = "logged_out";
  lastQr = null;
}

async function connect(lib: Baileys): Promise<void> {
  const { state, saveCreds } = await useDatabaseAuthState(lib);
  // WhatsApp refuses an outdated client with "Connection Failure" (405). The version Baileys ships, and the one on its
  // GitHub page, fall behind; WhatsApp Web's own current version is read first.
  const web = await lib.fetchLatestWaWebVersion({ timeout: 10_000 }).catch(() => null);
  const { version } = web?.isLatest
    ? web
    : await lib.fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  console.info(`WhatsApp socket connecting with web version ${version?.join(".") ?? "default"}.`);
  const sock = lib.default({
    auth: { creds: state.creds, keys: lib.makeCacheableSignalKeyStore(state.keys, quietLogger) },
    ...(version ? { version } : {}),
    logger: quietLogger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    // Linked as a desktop client with full history, so a fresh link brings the group's past messages from the phone
    // and orders, replies and likes sent while the bot was unlinked can still be recorded and charged.
    browser: lib.Browsers.macOS("Desktop"),
    syncFullHistory: true,
    getMessage: async (key) => (key.id ? sentMessages.get(key.id) ?? undefined : undefined)
  });
  socket = sock;

  sock.ev.on("creds.update", () => {
    void saveCreds().catch((error: unknown) => console.error("Could not save WhatsApp credentials:", error));
  });

  sock.ev.on("connection.update", (update) => {
    if (update.qr) {
      lastQr = update.qr;
      status = "waiting_for_qr";
    }
    if (update.connection === "open") {
      status = "connected";
      connectingSince = null;
      failedAttempts = 0;
      consecutiveSessionErrors = 0;
      lastCode = null;
      retryAt = null;
      lastQr = null;
      lastError = null;
      console.info(`WhatsApp socket connected as ${getSocketState().phone ?? "unknown"}.`);
    }
    if (update.connection === "close") {
      // A socket that was already replaced or stopped must not touch the current one.
      if (retiredSockets.has(sock) || (socket !== sock && socket !== null)) return;
      socket = null;
      connectingSince = null;
      const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      lastError = update.lastDisconnect?.error?.message ?? null;
      lastCode = code ?? null;
      if (shuttingDown) return;
      // Logged out, forbidden, device mismatch or a bad session: the saved session cannot be used. After a few in a
      // row it is wiped, so the dashboard shows a fresh QR instead of trying forever.
      const sessionUnusable = code === lib.DisconnectReason.loggedOut || code === lib.DisconnectReason.forbidden ||
        code === lib.DisconnectReason.multideviceMismatch || code === lib.DisconnectReason.badSession;
      if (sessionUnusable) {
        consecutiveSessionErrors += 1;
        if (consecutiveSessionErrors >= SESSION_ERROR_CONFIRMATIONS) {
          status = "logged_out";
          lastQr = null;
          void prisma.whatsAppAuthKey.deleteMany({}).catch(() => undefined);
          console.warn(`WhatsApp session is no longer valid (code ${code}); link it again from the dashboard.`);
          return;
        }
        console.warn(`WhatsApp rejected the session (code ${code}, ${consecutiveSessionErrors}/${SESSION_ERROR_CONFIRMATIONS}); trying again before unlinking.`);
        status = "connecting";
        scheduleReconnect(15_000);
        return;
      }
      if (code === lib.DisconnectReason.connectionReplaced) {
        console.warn("WhatsApp session was taken over by another server (deploy); waiting before reconnecting.");
        status = "connecting";
        scheduleReconnect(REPLACED_WAIT_MS);
        return;
      }
      status = "connecting";
      scheduleReconnect(code === lib.DisconnectReason.restartRequired ? 1_000 : backoffMs());
    }
  });

  sock.ev.on("messaging-history.set", ({ messages }) => {
    const groupMessages = messages.filter((message) => message.key.remoteJid === config.whatsappGroupId);
    if (historyWaiter && groupMessages.length) historyWaiter(groupMessages);
    void storeHistory(lib, messages, sock.user?.id ?? null)
      .then((stored) => {
        if (!stored) return;
        console.info(`WhatsApp history: stored ${stored} group messages and reactions for recovery.`);
        historyHandler?.(stored);
      })
      .catch((error: unknown) => console.error("WhatsApp history could not be stored:", error));
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;
    for (const message of messages) {
      void handleUpsert(lib, message, sock.user?.id ?? null).catch((error: unknown) => {
        console.error(`WhatsApp socket message ${message.key.id ?? "unknown"} could not be processed:`, error);
      });
    }
  });

  sock.ev.on("group-participants.update", () => {
    participantsCache = null;
  });
}

/** Keeps the message in the store first, so recovery can find it, then hands it to the processing pipeline. */
async function handleUpsert(lib: Baileys, message: WAMessage, ownJid: string | null): Promise<void> {
  const webhook = await storeMessage(lib, message, ownJid);
  if (webhook && incomingHandler) await incomingHandler(webhook);
}

/** Saves one group message in the store in the journal shape recovery reads. Returns it as a webhook, or null. */
async function storeMessage(lib: Baileys, message: WAMessage, ownJid: string | null): Promise<IncomingWebhook | null> {
  const key = message.key;
  if (!config.whatsappGroupId || key.remoteJid !== config.whatsappGroupId || !key.id) return null;
  const protocol = lib.normalizeMessageContent(message.message)?.protocolMessage;
  if (protocol) {
    if (protocol.type === lib.proto.Message.ProtocolMessage.Type.REVOKE && protocol.key?.id) {
      await markGroupMessageDeleted(protocol.key.id);
    }
    return null;
  }
  if (key.fromMe) {
    const reaction = lib.normalizeMessageContent(message.message)?.reactionMessage;
    if (!reaction) return null;
    const senderId = ownJid ?? key.participantPn ?? key.participant ?? "";
    if (!senderId) {
      console.warn(`Could not store bot reaction ${key.id}: the linked account ID is unavailable.`);
      return null;
    }
    const timestamp = Number(message.messageTimestamp ?? 0) || Math.floor(Date.now() / 1000);
    await saveGroupMessage(key.id, senderId, timestamp, {
      type: "incoming",
      idMessage: key.id,
      timestamp,
      senderId,
      typeMessage: "reactionMessage",
      fromMe: true,
      reactionMessageData: { text: reaction.text ?? "", stanzaId: reaction.key?.id ?? undefined }
    });
    return null;
  }
  const webhook = toIncomingWebhook(lib, message);
  if (!webhook) return null;
  const data = webhook.messageData;
  const text = (data.textMessageData as { textMessage?: string } | undefined)?.textMessage;
  const timestamp = webhook.timestamp ?? Math.floor(Date.now() / 1000);
  await saveGroupMessage(webhook.idMessage, key.participant || webhook.senderData.sender, timestamp, {
    type: "incoming",
    idMessage: webhook.idMessage,
    timestamp,
    senderId: webhook.senderData.sender,
    typeMessage: data.typeMessage,
    ...(text ? { textMessage: text } : {}),
    ...(data.quotedMessage ? { quotedMessage: data.quotedMessage } : {}),
    ...(data.reactionMessageData ? { reactionMessageData: data.reactionMessageData } : {}),
    ...(data.hasMention ? { hasMention: true } : {})
  });
  return webhook;
}

/**
 * Messages WhatsApp sends as history (after linking again, or after a long gap) never come as live messages. They
 * are stored with their reactions, including bot-authored reactions used as review markers. Recovery records orders,
 * replies and approvals, then charges eligible commissions. Nothing from history is deleted or answered.
 */
async function storeHistory(lib: Baileys, messages: WAMessage[], ownJid: string | null): Promise<number> {
  let stored = 0;
  for (const message of messages) {
    if (message.key.remoteJid !== config.whatsappGroupId || !message.key.id) continue;
    try {
      const botReaction = Boolean(message.key.fromMe && lib.normalizeMessageContent(message.message)?.reactionMessage);
      if (await storeMessage(lib, message, ownJid) || botReaction) stored += 1;
      for (const [index, reaction] of (message.reactions ?? []).entries()) {
        const fromMe = Boolean(reaction.key?.fromMe);
        const senderId = fromMe
          ? ownJid ?? ""
          : (reaction.key as { participantPn?: string | null } | null | undefined)?.participantPn ?? reaction.key?.participant ?? "";
        if (!senderId) {
          if (fromMe) console.warn(`Could not store bot reaction on ${message.key.id}: the linked account ID is unavailable.`);
          continue;
        }
        const reactionTimestamp = Math.floor(Number(reaction.senderTimestampMs ?? 0) / 1000) ||
          Number(message.messageTimestamp ?? 0) || Math.floor(Date.now() / 1000);
        const reactionId = reaction.key?.id ?? `${message.key.id}:reaction:${senderId}:${index}`;
        await saveGroupMessage(reactionId, reaction.key?.participant ?? senderId, reactionTimestamp, {
          type: "incoming",
          idMessage: reactionId,
          timestamp: reactionTimestamp,
          senderId,
          typeMessage: "reactionMessage",
          ...(fromMe ? { fromMe: true } : {}),
          reactionMessageData: { text: reaction.text ?? "", stanzaId: message.key.id }
        });
        stored += 1;
      }
    } catch (error) {
      console.error(`Could not store history message ${message.key.id}:`, error);
    }
  }
  return stored;
}

/** Converts a Baileys group message into the webhook shape the processing pipeline reads. */
function toIncomingWebhook(lib: Baileys, message: WAMessage): IncomingWebhook | null {
  const groupId = config.whatsappGroupId;
  const key = message.key;
  if (!groupId || key.remoteJid !== groupId || key.fromMe || !key.id) return null;
  const rawParticipant = key.participant ?? "";
  const sender = key.participantPn ?? rawParticipant;
  if (!sender) return null;
  // WhatsApp's own key is what a delete-for-everyone needs, also in a LID-addressed group.
  rememberMessageParticipant(key.id, rawParticipant || sender, true);

  const content = lib.normalizeMessageContent(message.message);
  if (!content || content.protocolMessage) return null;
  const timestamp = Number(message.messageTimestamp ?? 0) || undefined;
  const base = { typeWebhook: "incomingMessageReceived" as const, idMessage: key.id, timestamp, senderData: { chatId: groupId, sender } };

  if (content.reactionMessage) {
    return {
      ...base,
      messageData: {
        typeMessage: "reactionMessage",
        reactionMessageData: {
          text: content.reactionMessage.text ?? "",
          stanzaId: content.reactionMessage.key?.id ?? undefined
        }
      }
    };
  }

  const type = lib.getContentType(content);
  if (!type) return null;
  const inner = content[type] as {
    text?: string | null;
    caption?: string | null;
    contextInfo?: { stanzaId?: string | null; mentionedJid?: Array<string | null> | null } | null;
  } | string | null | undefined;
  const text = typeof inner === "string"
    ? inner
    : inner?.text ?? inner?.caption ?? undefined;
  const stanzaId = typeof inner === "object" && inner ? inner.contextInfo?.stanzaId ?? undefined : undefined;
  const mentioned = hasMention(text, typeof inner === "object" && inner ? inner.contextInfo?.mentionedJid : undefined);
  return {
    ...base,
    messageData: {
      typeMessage: type === "conversation" ? "textMessage" : type,
      ...(mentioned ? { hasMention: true } : {}),
      ...(text ? { textMessageData: { textMessage: text } } : {}),
      ...(stanzaId ? { extendedTextMessageData: { text: text ?? "", stanzaId }, quotedMessage: { stanzaId } } : {})
    }
  };
}

/** Keeps the Baileys session in the database so it survives deploys and restarts. */
async function useDatabaseAuthState(lib: Baileys) {
  const read = async (id: string): Promise<unknown> => {
    const row = await prisma.whatsAppAuthKey.findUnique({ where: { id } });
    return row ? JSON.parse(row.value, lib.BufferJSON.reviver) : null;
  };
  const write = async (id: string, value: unknown): Promise<void> => {
    const json = JSON.stringify(value, lib.BufferJSON.replacer);
    await prisma.whatsAppAuthKey.upsert({ where: { id }, create: { id, value: json }, update: { value: json } });
  };
  const creds = ((await read("creds")) as AuthenticationCreds | null) ?? lib.initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(ids.map(async (id) => {
            let value = await read(`${type}-${id}`);
            if (type === "app-state-sync-key" && value) {
              value = lib.proto.Message.AppStateSyncKeyData.fromObject(value as object);
            }
            if (value) data[id] = value as SignalDataTypeMap[T];
          }));
          return data;
        },
        set: async (data: Partial<{ [T in keyof SignalDataTypeMap]: { [id: string]: SignalDataTypeMap[T] | null } }>) => {
          const tasks: Array<Promise<unknown>> = [];
          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            for (const [id, value] of Object.entries(data[category] ?? {})) {
              const key = `${category}-${id}`;
              tasks.push(value ? write(key, value) : prisma.whatsAppAuthKey.deleteMany({ where: { id: key } }));
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds: () => write("creds", creds)
  };
}
