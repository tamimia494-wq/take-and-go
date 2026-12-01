import bcrypt from "bcryptjs";
import { JobCategory, Prisma, WebhookEventStatus } from "@prisma/client";
import { config } from "./config";
import { prisma } from "./db";
import { deleteGroupMessage, fetchGroupHistory, fetchGroupMessage, getBotPhone, getGroupMembers, isGroupAdmin, resolveGroupSenderPhone, sendPrivateMessage } from "./whatsapp-client";
import {
  CAPTAIN_RESERVED_BALANCE_FILS,
  hasSufficientCaptainReplyBalance,
  normalizePhone,
  phoneFromChatId,
  requiredCaptainReplyBalanceFils
} from "./money";
import { isSocketConnected, rememberMessageParticipant, WhatsAppNotConnectedError } from "./whatsapp-socket";
import { cancelChargedJob, processJobReaction, removeJobLike } from "./accounting";
import { calculateCommissionFils, extractPriceAfterLabel } from "./pricing";
import { isCancellationReaction, isLikeReaction, matchCommissionReviewMarkers } from "./reactions";

type Webhook = {
  typeWebhook?: string;
  idMessage?: string;
  timestamp?: number;
  senderData?: { chatId?: string; sender?: string };
  messageData?: Record<string, unknown>;
  // Message-store journal records use these fields.
  type?: string;
  chatId?: string;
  senderId?: string;
  typeMessage?: string;
  textMessage?: string;
  isDeleted?: boolean;
};

export async function importGroupCaptains(): Promise<{ imported: number; total: number; skipped: string[] }> {
  const members = await getGroupMembers(true);
  const phones = new Set<string>();
  for (const member of members) {
    if (member.phone) phones.add(member.phone);
  }

  // استثناء رقم الـ Instance نفسه (صاحب الجروب/الإدارة) وأرقام الإدارة الإضافية
  const excluded = new Set<string>();
  const botPhone = getBotPhone();
  if (botPhone) excluded.add(botPhone);
  for (const raw of config.excludedAdminPhones) {
    try {
      excluded.add(normalizePhone(raw));
    } catch {
      // تجاهل القيم غير الصالحة في متغير البيئة
    }
  }
  for (const phone of excluded) phones.delete(phone);

  const passwordHash = await bcrypt.hash("123456", 12);
  const created = await prisma.captain.createMany({
    data: [...phones].map((phone) => ({ phone, passwordHash })),
    skipDuplicates: true
  });
  return { imported: created.count, total: phones.size, skipped: [...excluded] };
}

/**
 * Stores a group message and processes it once, keyed by its WhatsApp message id, so a message delivered twice
 * (for example again after a reconnect) is handled only once.
 */
export async function enqueueIncomingWebhook(incoming: Webhook): Promise<void> {
  const event = await prisma.whatsAppWebhookEvent.upsert({
    where: { eventId: incoming.idMessage! },
    create: {
      eventId: incoming.idMessage!,
      payload: incoming as Prisma.InputJsonValue
    },
    update: {},
    select: { id: true, status: true }
  });
  if (event.status !== WebhookEventStatus.PROCESSED && event.status !== WebhookEventStatus.FAILED) {
    await processWebhookEvent(event.id);
  }
}

export async function retryPendingWhatsAppEvents(): Promise<void> {
  const now = new Date();
  const pending = await prisma.whatsAppWebhookEvent.findMany({
    where: { OR: [
      { status: WebhookEventStatus.PENDING, nextAttemptAt: { lte: now } },
      { status: WebhookEventStatus.PROCESSING, lockedAt: { lt: new Date(now.getTime() - 2 * 60_000) } }
    ] },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { id: true }
  });
  for (const event of pending) {
    await processWebhookEvent(event.id);
  }
  await prisma.whatsAppWebhookEvent.deleteMany({
    where: {
      status: { in: [WebhookEventStatus.PROCESSED, WebhookEventStatus.FAILED] },
      updatedAt: { lt: new Date(now.getTime() - 3 * 24 * 60 * 60_000) }
    }
  });
}

async function processWebhookEvent(eventId: string): Promise<void> {
  const now = new Date();
  const claim = await prisma.whatsAppWebhookEvent.updateMany({
    where: {
      id: eventId,
      OR: [
        { status: WebhookEventStatus.PENDING, nextAttemptAt: { lte: now } },
        { status: WebhookEventStatus.PROCESSING, lockedAt: { lt: new Date(now.getTime() - 2 * 60_000) } }
      ]
    },
    data: {
      status: WebhookEventStatus.PROCESSING,
      lockedAt: now,
      attempts: { increment: 1 }
    }
  });
  if (claim.count !== 1) return;

  const event = await prisma.whatsAppWebhookEvent.findUniqueOrThrow({ where: { id: eventId } });
  try {
    await processIncomingWebhook(event.payload as Webhook);
    await prisma.whatsAppWebhookEvent.update({
      where: { id: eventId },
      data: { status: WebhookEventStatus.PROCESSED, lockedAt: null, lastError: null, payload: {} }
    });
  } catch (error) {
    const ageMs = Date.now() - event.createdAt.getTime();
    const terminal = ageMs >= 60 * 60 * 60 * 1000;
    const backoffMs = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(event.attempts, 5));
    await prisma.whatsAppWebhookEvent.update({
      where: { id: eventId },
      data: {
        status: terminal ? WebhookEventStatus.FAILED : WebhookEventStatus.PENDING,
        lockedAt: null,
        nextAttemptAt: new Date(Date.now() + backoffMs),
        lastError: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
        ...(terminal ? { payload: {} } : {})
      }
    });
    if (terminal) {
      console.error(`WhatsApp message ${event.eventId} failed after its retry window:`, error);
    } else {
      console.warn(`WhatsApp message ${event.eventId} will be retried:`, error);
    }
  }
}

export async function replayRecentMessages(minutes = 15): Promise<{ replayed: number; skipped: number }> {
  let history: unknown[] = [];
  try {
    const cutoff = Date.now() / 1000 - minutes * 60;
    history = (await fetchGroupHistory(Math.max(100, minutes * 10)))
      .filter((entry) => entry.isDeleted !== true && Number(entry.timestamp ?? 0) >= cutoff);
  } catch (error) {
    console.error("Could not fetch chat history for replay:", error);
    return { replayed: 0, skipped: 0 };
  }
  let replayed = 0;
  let skipped = 0;
  for (const entry of [...history].reverse()) {
    const record = entry as Record<string, unknown>;
    const messageId = stringValue(record.idMessage);
    if (!messageId) { skipped += 1; continue; }
    try {
      const senderId = stringValue(record.senderId) ?? "";
      const text = stringValue(record.textMessage) ??
        stringValue(objectValue(record.textMessageData)?.textMessage) ??
        stringValue(objectValue(record.extendedTextMessageData)?.text);
      const messageData = {
        ...record,
        ...objectValue(record.messageData),
        typeMessage: stringValue(record.typeMessage) ?? stringValue(record.type),
        ...(text === undefined ? {} : {
          textMessageData: {
            ...objectValue(record.textMessageData),
            textMessage: text
          }
        })
      };
      const webhook: Webhook = {
        typeWebhook: "incomingMessageReceived",
        idMessage: messageId,
        timestamp: typeof record.timestamp === "number" ? record.timestamp : undefined,
        senderData: { chatId: config.whatsappGroupId, sender: senderId },
        messageData
      };
      const event = await prisma.whatsAppWebhookEvent.upsert({
        where: { eventId: messageId },
        create: { eventId: messageId, payload: webhook as Prisma.InputJsonValue },
        update: {},
        select: { id: true }
      });
      await prisma.whatsAppWebhookEvent.updateMany({
        where: { id: event.id, status: WebhookEventStatus.PENDING },
        data: { payload: webhook as Prisma.InputJsonValue }
      });
      await processWebhookEvent(event.id);
      replayed += 1;
    } catch (error) {
      skipped += 1;
      console.error(`Replay of message ${messageId} failed:`, error);
    }
  }
  console.log(`Chat history replay finished: ${replayed} processed, ${skipped} skipped.`);
  return { replayed, skipped };
}

/** Stores a group message with prices as a job. Returns false when it has no price or is already stored. */
async function recordJobFromMessage(
  groupId: string,
  messageId: string,
  senderPhone: string,
  text: string,
  createdAt?: Date
): Promise<boolean> {
  const items = text.split(/\r?\n/).map((line) => {
    const priceDinars = extractPriceAfterLabel(line);
    return priceDinars === null ? null : { priceDinars, category: isOrder(line) ? JobCategory.ORDER : JobCategory.RIDER };
  }).filter((item) => item !== null);
  if (items.length === 0) return false;
  const riderPriceDinars = items
    .filter((item) => item.category === JobCategory.RIDER)
    .reduce((sum, item) => sum + item.priceDinars, 0);
  const orderPriceDinars = items
    .filter((item) => item.category === JobCategory.ORDER)
    .reduce((sum, item) => sum + item.priceDinars, 0);
  const priceDinars = riderPriceDinars + orderPriceDinars;
  if (!Number.isSafeInteger(priceDinars) || priceDinars > 2_147_483_647) {
    throw new Error("The WhatsApp job price exceeds the supported range.");
  }
  const category = riderPriceDinars > 0 && orderPriceDinars > 0
    ? JobCategory.MIXED
    : orderPriceDinars > 0 ? JobCategory.ORDER : JobCategory.RIDER;
  const settings = await prisma.appSettings.findUnique({ where: { id: "default" } });
  if (!settings) throw new Error("Application settings have not been initialized.");
  const riderCommissionFils = calculateCommissionFils(
    items.filter((item) => item.category === JobCategory.RIDER).map((item) => item.priceDinars),
    settings.riderCommissionPerFiveFils
  );
  const orderCommissionFils = calculateCommissionFils(
    items.filter((item) => item.category === JobCategory.ORDER).map((item) => item.priceDinars),
    settings.orderCommissionPerFiveFils
  );
  const commissionFils = riderCommissionFils + orderCommissionFils;
  if (!Number.isSafeInteger(commissionFils) || commissionFils > 2_147_483_647) {
    throw new Error("The configured commission exceeds the supported range.");
  }

  try {
    await prisma.whatsAppJob.create({
      data: {
        groupId,
        sourceMessageId: messageId,
        sourceSenderPhone: senderPhone,
        sourceText: text,
        ...(createdAt ? { createdAt } : {}),
        priceDinars,
        riderPriceDinars,
        orderPriceDinars,
        category,
        commissionFils,
        riderCommissionFils,
        orderCommissionFils
      }
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
    throw error;
  }
  return true;
}

function journalText(entry: Record<string, unknown>): string | undefined {
  return stringValue(entry.textMessage) ??
    stringValue(objectValue(entry.extendedTextMessage)?.text) ??
    stringValue(objectValue(entry.textMessageData)?.textMessage) ??
    stringValue(objectValue(entry.extendedTextMessageData)?.text) ??
    stringValue(entry.caption);
}

function journalQuotedId(entry: Record<string, unknown>): string | undefined {
  return stringValue(objectValue(entry.quotedMessage)?.stanzaId) ??
    stringValue(objectValue(entry.quotedMessage)?.idMessage) ??
    stringValue(objectValue(entry.extendedTextMessage)?.stanzaId);
}

/** Finds the order a reply quotes, reading it from WhatsApp and recording it when the system never stored it. */
async function findOrRecoverJob(groupId: string, sourceMessageId: string) {
  const job = await prisma.whatsAppJob.findUnique({ where: { groupId_sourceMessageId: { groupId, sourceMessageId } } });
  if (job) return job;
  try {
    const order = await fetchGroupMessage(sourceMessageId);
    if (!order) return null;
    const orderText = journalText(order);
    const orderSenderId = stringValue(order.senderId) ?? "";
    const orderSender = phoneFromChatId(orderSenderId) ?? (orderSenderId ? await resolveGroupSenderPhone(orderSenderId) : null);
    if (orderText && orderSender) {
      const timestamp = Number(order.timestamp ?? 0);
      await recordJobFromMessage(groupId, sourceMessageId, orderSender, orderText, timestamp ? new Date(timestamp * 1000) : undefined);
    }
  } catch (error) {
    console.warn(`Could not fetch order ${sourceMessageId}:`, error);
  }
  return prisma.whatsAppJob.findUnique({ where: { groupId_sourceMessageId: { groupId, sourceMessageId } } });
}

/**
 * Records a reply the owner liked but the system never stored, together with the order it answers when that is
 * missing too, by reading both messages from WhatsApp.
 */
async function recordMissedReply(replyMessageId: string): Promise<void> {
  const groupId = config.whatsappGroupId;
  if (!groupId) return;
  let replyMessage: Record<string, unknown> | null;
  try {
    replyMessage = await fetchGroupMessage(replyMessageId);
  } catch (error) {
    console.warn(`Could not read liked reply ${replyMessageId} from the message store:`, error);
    return;
  }
  if (!replyMessage || replyMessage.hasMention === true) return;
  const sourceMessageId = journalQuotedId(replyMessage);
  const replySenderId = stringValue(replyMessage.senderId) ?? "";
  const replySender = phoneFromChatId(replySenderId) ?? (replySenderId ? await resolveGroupSenderPhone(replySenderId) : null);
  if (!sourceMessageId || !replySender) return;

  const job = await findOrRecoverJob(groupId, sourceMessageId);
  if (!job) return;

  const captain = await prisma.captain.findUnique({ where: { phone: replySender }, select: { id: true } });
  const timestamp = Number(replyMessage.timestamp ?? 0);
  await prisma.whatsAppReply.upsert({
    where: { messageId: replyMessageId },
    update: {},
    create: {
      messageId: replyMessageId,
      senderPhone: replySender,
      jobId: job.id,
      captainId: captain?.id,
      body: journalText(replyMessage) ?? `[${stringValue(replyMessage.typeMessage) ?? "message"}]`,
      ...(timestamp ? { createdAt: new Date(timestamp * 1000) } : {})
    }
  });
  console.info(`Recorded missed reply ${replyMessageId} on job ${job.id} after the owner's like.`);
}

/**
 * Rebuilds orders and "تم" confirmations that are still in the group but never reached the database, for example
 * when a webhook was lost. It never deletes messages or posts notices; messages the bot removed are skipped.
 */
async function recoverJobsAndRepliesFromHistory(
  history: Array<Record<string, unknown>>
): Promise<{ jobsRecorded: number; repliesRecorded: number }> {
  const groupId = config.whatsappGroupId;
  if (!groupId) return { jobsRecorded: 0, repliesRecorded: 0 };
  // Recovery only records and charges, never deletes, so it reaches back further than the 60-hour delete window.
  const oldestTimestamp = Date.now() / 1000 - 14 * 24 * 60 * 60;
  const messages = history
    .filter((entry) => stringValue(entry.type) === "incoming" && entry.isDeleted !== true)
    .filter((entry) => (stringValue(entry.typeMessage) ?? "") !== "reactionMessage")
    .filter((entry) => Number(entry.timestamp ?? 0) >= oldestTimestamp)
    .sort((left, right) => Number(left.timestamp ?? 0) - Number(right.timestamp ?? 0));
  let jobsRecorded = 0;
  let repliesRecorded = 0;
  for (const entry of messages) {
    const messageId = stringValue(entry.idMessage);
    const text = stringValue(entry.textMessage) ??
      stringValue(objectValue(entry.extendedTextMessage)?.text) ??
      stringValue(objectValue(entry.textMessageData)?.textMessage) ??
      stringValue(objectValue(entry.extendedTextMessageData)?.text);
    const senderId = stringValue(entry.senderId) ?? "";
    if (!messageId || !senderId) continue;
    const senderPhone = phoneFromChatId(senderId) ?? await resolveGroupSenderPhone(senderId);
    if (!senderPhone) continue;
    const captain = await prisma.captain.findUnique({
      where: { phone: senderPhone },
      select: { id: true, status: true, balanceFils: true }
    });
    const sourceMessageId = stringValue(objectValue(entry.quotedMessage)?.stanzaId) ??
      stringValue(objectValue(entry.quotedMessage)?.idMessage) ??
      stringValue(objectValue(entry.extendedTextMessage)?.stanzaId);
    const createdAt = new Date(Number(entry.timestamp) * 1000);

    const job = sourceMessageId
      ? await prisma.whatsAppJob.findUnique({
        where: { groupId_sourceMessageId: { groupId, sourceMessageId } },
        select: { id: true }
      })
      : null;
    if (job) {
      if (entry.hasMention === true) continue;
      // Replies from accounts that are not active are deleted live, and admins do not take orders.
      if (!captain || captain.status !== "ACTIVE" || isExcludedAdminPhone(senderPhone)) continue;
      if (await wasBelowMinimumBalance(captain, createdAt)) continue;
      const existing = await prisma.whatsAppReply.findUnique({ where: { messageId }, select: { id: true } });
      if (existing) continue;
      await prisma.whatsAppReply.create({
        data: {
          messageId,
          senderPhone,
          jobId: job.id,
          captainId: captain.id,
          body: text ?? `[${stringValue(entry.typeMessage) ?? "message"}]`,
          createdAt
        }
      });
      repliesRecorded += 1;
      continue;
    }
    if (!text) continue;
    if (await recordJobFromMessage(groupId, messageId, senderPhone, text, createdAt)) jobsRecorded += 1;
  }
  return { jobsRecorded, repliesRecorded };
}

/**
 * Recovers owner 👍 approvals and paired bot ❤️/👍 review markers from the group history.
 * Only the latest owner reaction on a reply counts, so a removed like or a later ❌ is not an approval.
 */
export async function backfillReplyApprovalsFromHistory(count = 300, restoreDroppedLikes = false): Promise<{
  jobsRecorded: number;
  repliesRecorded: number;
  reactionsFound: number;
  approvalsRecorded: number;
}> {
  const history = await fetchGroupHistory(count);
  const { jobsRecorded, repliesRecorded } = await recoverJobsAndRepliesFromHistory(history);
  const latestReaction = new Map<string, { actor: string; targetMessageId: string; reaction: string; timestamp: number }>();
  const latestCancellation = new Map<string, { actor: string; timestamp: number }>();
  const botMarkers: Array<{ reaction: string; targetMessageId: string; timestamp: number }> = [];
  const botPhone = getBotPhone();
  const reactions = history
    .filter((entry) => (stringValue(entry.typeMessage) ?? stringValue(entry.type)) === "reactionMessage")
    .sort((left, right) => Number(left.timestamp ?? 0) - Number(right.timestamp ?? 0));
  for (const entry of reactions) {
    const reactionData = objectValue(entry.reactionMessageData) ?? objectValue(entry.reactionMessage) ??
      objectValue(entry.extendedTextMessageData) ?? objectValue(entry.extendedTextMessage) ?? {};
    const reaction = (stringValue(reactionData.text) ?? stringValue(reactionData.reaction) ??
      stringValue(entry.textMessage) ?? "").replace(/\uFE0F/g, "").trim();
    const targetMessageId = stringValue(reactionData.stanzaId) ?? stringValue(reactionData.idMessage) ??
      stringValue(reactionData.targetMessageId) ?? stringValue(objectValue(entry.quotedMessage)?.stanzaId) ??
      stringValue(objectValue(entry.quotedMessage)?.idMessage);
    const senderId = stringValue(entry.senderId) ?? "";
    const actor = phoneFromChatId(senderId) ?? (senderId ? await resolveGroupSenderPhone(senderId) : null);
    if (!targetMessageId || !actor) continue;
    const timestamp = Number(entry.timestamp ?? 0);
    if (botPhone && timestamp > 0 && samePhone(actor, botPhone) && (reaction === "❤" || isLikeReaction(reaction))) {
      botMarkers.push({ reaction, targetMessageId, timestamp });
    }
    if (isCancellationReaction(reaction)) {
      latestCancellation.set(targetMessageId, { actor, timestamp: Number(entry.timestamp ?? 0) });
    }
    latestReaction.set(`${actor}|${targetMessageId}`, {
      actor,
      targetMessageId,
      reaction,
      timestamp: Number(entry.timestamp ?? 0)
    });
  }

  let approvalsRecorded = 0;
  for (const [targetMessageId, cancellation] of latestCancellation) {
    const reply = await prisma.whatsAppReply.findUnique({
      where: { messageId: targetMessageId },
      include: { job: { select: { sourceSenderPhone: true } } }
    });
    if (!reply) continue;
    const ownerReaction = reply.job.sourceSenderPhone
      ? [...latestReaction.values()].find((reaction) =>
        reaction.targetMessageId === targetMessageId && samePhone(reaction.actor, reply.job.sourceSenderPhone!))
      : undefined;
    // A fresh owner like after the ❌ wins.
    if (ownerReaction && isLikeReaction(ownerReaction.reaction) && ownerReaction.timestamp > cancellation.timestamp) continue;
    const authorized = [reply.senderPhone, reply.job.sourceSenderPhone].some((phone) => phone && samePhone(phone, cancellation.actor)) ||
      await isGroupAdministrator(cancellation.actor);
    if (!authorized) continue;
    if (reply.status === "CHARGED") {
      await cancelChargedJob(reply.messageId, cancellation.actor);
    } else if (reply.approvedAt) {
      await prisma.whatsAppReply.update({
        where: { id: reply.id },
        data: { approvedAt: null, approvedByPhone: null, likeRemovedAt: new Date(cancellation.timestamp * 1000) }
      });
    }
  }
  for (const { actor, targetMessageId, reaction, timestamp } of latestReaction.values()) {
    if (!isLikeReaction(reaction)) continue;
    const cancellation = latestCancellation.get(targetMessageId);
    if (cancellation && cancellation.timestamp >= timestamp) continue;
    const reply = await prisma.whatsAppReply.findUnique({
      where: { messageId: targetMessageId },
      include: { job: { select: { sourceSenderPhone: true } } }
    });
    if (!reply?.job.sourceSenderPhone || !samePhone(reply.job.sourceSenderPhone, actor)) continue;
    const likedAt = timestamp ? new Date(timestamp * 1000) : new Date();
    // The one-time audit restores likes the system once dropped for a low balance: the owner's latest reaction is
    // still 👍, and a like the owner removed or a ❌ is already ruled out above.
    if (!restoreDroppedLikes && reply.likeRemovedAt && reply.likeRemovedAt >= likedAt) continue;
    const recorded = await prisma.whatsAppReply.updateMany({
      where: { id: reply.id, approvedAt: null },
      data: { approvedAt: likedAt, approvedByPhone: actor }
    });
    approvalsRecorded += recorded.count;
  }
  if (botPhone && botMarkers.length) {
    const replyIds = [...new Set(botMarkers.filter((marker) => isLikeReaction(marker.reaction)).map((marker) => marker.targetMessageId))];
    const replies = replyIds.length
      ? await prisma.whatsAppReply.findMany({
        where: {
          messageId: { in: replyIds },
          status: { in: ["PENDING", "REJECTED"] },
          job: { status: "PENDING" }
        },
        include: { job: { select: { sourceMessageId: true } } }
      })
      : [];
    const sourceOrderByReplyId = new Map(replies.map((reply) => [reply.messageId, reply.job.sourceMessageId]));
    const matches = matchCommissionReviewMarkers(botMarkers, sourceOrderByReplyId);
    for (const match of matches) {
      const cancellation = latestCancellation.get(match.replyMessageId);
      if (cancellation && cancellation.timestamp >= match.timestamp) continue;
      const recorded = await prisma.whatsAppReply.updateMany({
        where: { messageId: match.replyMessageId, approvedAt: null },
        data: { approvedAt: new Date(match.timestamp * 1000), approvedByPhone: botPhone }
      });
      approvalsRecorded += recorded.count;
    }
  }
  return { jobsRecorded, repliesRecorded, reactionsFound: reactions.length, approvalsRecorded };
}

/**
 * True when the captain is below the minimum balance now and was already below it when the message was sent,
 * read from the ledger. A message sent while the balance was fine is never treated as unauthorized afterwards.
 */
async function wasBelowMinimumBalance(
  captain: { id: string; balanceFils: number },
  sentAt: Date,
  requiredFils = requiredCaptainReplyBalanceFils(0)
): Promise<boolean> {
  if (captain.balanceFils >= requiredFils) return false;
  const entryBefore = await prisma.ledgerEntry.findFirst({
    where: { captainId: captain.id, createdAt: { lte: sentAt } },
    orderBy: { createdAt: "desc" },
    select: { balanceAfterFils: true }
  });
  return (entryBefore?.balanceAfterFils ?? 0) < requiredFils;
}

const sweptMessageIds = new Set<string>();

/**
 * Deletes recent replies to orders that live processing missed: replies from a number without an active account,
 * or sent while the captain's balance did not cover the order's commission. Order posts and chat are left alone.
 */
export async function sweepUnauthorizedMessages(count = 100): Promise<{ deleted: number; unresolvedSenders: number }> {
  try {
    const result = await sweepUnauthorizedMessagesOnce(count);
    lastSweep = { at: new Date().toISOString(), ...result, error: null };
    return result;
  } catch (error) {
    lastSweep = {
      at: new Date().toISOString(),
      deleted: 0,
      unresolvedSenders: 0,
      error: error instanceof Error ? error.message : String(error)
    };
    throw error;
  }
}

async function sweepUnauthorizedMessagesOnce(count: number): Promise<{ deleted: number; unresolvedSenders: number }> {
  const groupId = config.whatsappGroupId;
  // Nothing can be deleted while the link is down; the sweep picks the messages up once it reconnects.
  if (!groupId || !isSocketConnected()) return { deleted: 0, unresolvedSenders: 0 };
  let unresolvedSenders = 0;
  const history = await fetchGroupHistory(count);
  const nowSeconds = Date.now() / 1000;
  let deleted = 0;
  for (const entry of history) {
    const messageId = stringValue(entry.idMessage);
    const senderId = stringValue(entry.senderId) ?? "";
    const timestamp = Number(entry.timestamp ?? 0);
    if (!messageId || !senderId || sweptMessageIds.has(messageId)) continue;
    rememberMessageParticipant(messageId, senderId);
    if (stringValue(entry.type) !== "incoming" || entry.isDeleted === true) continue;
    if (stringValue(entry.typeMessage) === "reactionMessage" || stringValue(entry.typeMessage) === "deletedMessage") continue;
    if (nowSeconds - timestamp > 60 * 60 * 60) continue;
    const senderPhone = phoneFromChatId(senderId) ?? await resolveGroupSenderPhone(senderId);
    if (!senderPhone) {
      unresolvedSenders += 1;
      continue;
    }
    if (isExcludedAdminPhone(senderPhone)) continue;
    const captain = await prisma.captain.findUnique({
      where: { phone: senderPhone },
      select: { id: true, status: true, balanceFils: true }
    });
    // Only replies to an order are checked, and they have to cover that order's commission.
    const quotedId = stringValue(objectValue(entry.quotedMessage)?.stanzaId) ??
      stringValue(objectValue(entry.quotedMessage)?.idMessage) ??
      stringValue(objectValue(entry.extendedTextMessage)?.stanzaId);
    const quotedJob = quotedId
      ? await prisma.whatsAppJob.findUnique({
        where: { groupId_sourceMessageId: { groupId, sourceMessageId: quotedId } },
        select: { commissionFils: true }
      })
      : null;
    if (!quotedJob && !(quotedId && isConfirmation(journalText(entry) ?? ""))) continue;
    const storedReply = await prisma.whatsAppReply.findUnique({ where: { messageId }, select: { status: true } });
    if (storedReply?.status === "CHARGED") continue;
    const requiredFils = requiredCaptainReplyBalanceFils(quotedJob?.commissionFils ?? 0);
    const unauthorized = !captain || captain.status !== "ACTIVE" ||
      await wasBelowMinimumBalance(captain, new Date(timestamp * 1000), requiredFils);
    if (!unauthorized) continue;
    try {
      if (await deleteGroupMessage(messageId)) deleted += 1;
      sweptMessageIds.add(messageId);
    } catch (error) {
      console.warn(`Sweep could not delete message ${messageId}:`, error);
      rememberDeletionIssue(messageId, error);
    }
  }
  if (sweptMessageIds.size > 5000) sweptMessageIds.clear();
  return { deleted, unresolvedSenders };
}

async function processIncomingWebhook(webhook: Webhook): Promise<void> {
  const groupId = config.whatsappGroupId;
  const chatId = webhook.senderData?.chatId;
  const data = webhook.messageData;
  const messageId = webhook.idMessage;
  if (!groupId || chatId !== groupId || !data || !messageId) return;
  rememberMessageParticipant(messageId, webhook.senderData?.sender ?? "");

  if (typeof webhook.timestamp === "number") {
    const ageMs = Date.now() - webhook.timestamp * 1000;
    const allParticipantsDeleteWindowMs = 60 * 60 * 60 * 1000;
    if (ageMs > allParticipantsDeleteWindowMs) {
      console.warn(`Skipping WhatsApp message ${messageId}: it is older than WhatsApp's 60-hour delete window.`);
      return;
    }
    if (ageMs < -5 * 60 * 1000) {
      console.warn(`Skipping WhatsApp message ${messageId}: its timestamp is more than 5 minutes in the future.`);
      return;
    }
  }

  const type = stringValue(data.typeMessage);
  if (type === "reactionMessage") {
    await handleReaction(webhook, data);
    return;
  }

  const senderId = webhook.senderData?.sender ?? webhook.senderData?.chatId ?? "";
  const senderPhone = phoneFromChatId(senderId) ?? (senderId ? await resolveGroupSenderPhone(senderId) : null);
  if (!senderPhone) {
    throw new Error(`Sender ID for WhatsApp message ${messageId} could not be mapped to a phone number yet.`);
  }
  const text = messageText(data);
  const sourceMessageId = quotedMessageId(data);
  // A reply that mentions or tags someone is a conversation, not a captain taking the order: it is never recorded,
  // charged or deleted.
  if (sourceMessageId && data.hasMention === true) return;
  // Any reply to an order counts, whatever it says; the owner's 👍 on it is what charges the commission.
  const isConfirmationReply = Boolean(sourceMessageId && text && isConfirmation(text));
  const quotedJob = sourceMessageId
    ? isConfirmationReply
      ? await findOrRecoverJob(groupId, sourceMessageId)
      : await prisma.whatsAppJob.findUnique({ where: { groupId_sourceMessageId: { groupId, sourceMessageId } } })
    : null;
  const isCaptainConfirmation = Boolean(quotedJob);
  // Admin numbers are never deleted or balance-checked, but an admin who also has a captain account still posts
  // orders that earn them the commission.
  const excludedAdmin = isExcludedAdminPhone(senderPhone);
  if (excludedAdmin) {
    if (isCaptainConfirmation) return;
    const adminCaptain = await prisma.captain.findUnique({ where: { phone: senderPhone }, select: { id: true } });
    if (!adminCaptain) return;
  }
  // Anyone may post an order or chat; only a reply to an order needs an active account and enough balance.
  if (!text && !quotedJob) return;
  if (isConfirmationReply && !quotedJob) {
    // The order's commission is unknown, so only the reserve can be checked; it must not wait for the order.
    const captain = await prisma.captain.findUnique({ where: { phone: senderPhone } });
    if (!excludedAdmin && (!captain || captain.status !== "ACTIVE" || !hasSufficientCaptainReplyBalance(captain.balanceFils, 0))) {
      console.warn(`Deleting confirmation ${messageId}: sender cannot take orders, balance=${captain?.balanceFils ?? "unknown"} fils.`);
      if (await deleteRejectedReplyMessage(messageId)) await notifyDeletion(
        webhook,
        senderPhone,
        !captain || captain.status !== "ACTIVE"
          ? "رقمك غير مسجل في Take & Go أو حسابك غير مفعل. تواصل مع الإدارة لتفعيل حسابك."
          : `ردّك انحذف لأن رصيدك ${formatJod(captain.balanceFils)} د.أ لا يغطي عمولة الطلب، و${formatJod(CAPTAIN_RESERVED_BALANCE_FILS)} د.أ منه محجوزة لأرضية الجروب. اشحن رصيدك لتتمكن من أخذ الطلبات.`
      );
      return;
    }
    throw new Error(`Source job ${sourceMessageId} for confirmation ${messageId} is not available yet.`);
  }

  if (quotedJob) {
    // Replies to a job that is already taken are kept too, so the job can move to them if the owner's like moves.
    const job = quotedJob;
    const captain = await prisma.captain.findUnique({ where: { phone: senderPhone } });
    await prisma.whatsAppReply.upsert({
      where: { messageId },
      update: {},
      create: {
        messageId,
        senderPhone,
        jobId: job.id,
        captainId: captain?.id,
        body: text ?? `[${stringValue(data.typeMessage) ?? "message"}]`
      }
    });
    const rejection = !captain || captain.status !== "ACTIVE"
      ? "unregistered"
      : !hasSufficientCaptainReplyBalance(captain.balanceFils, job.commissionFils) ? "insufficient" : null;
    if (rejection) {
      await prisma.whatsAppReply.updateMany({
        where: { messageId, status: "PENDING" },
        data: { status: "REJECTED" }
      });
      console.warn(`Deleting reply ${messageId}: sender is ${rejection}, balance=${captain?.balanceFils ?? "unknown"} fils.`);
      if (await deleteRejectedReplyMessage(messageId)) await notifyDeletion(
        webhook,
        senderPhone,
        rejection === "unregistered"
          ? "رقمك غير مسجل في Take & Go أو حسابك غير مفعل. تواصل مع الإدارة لتفعيل حسابك."
          : `ردّك على الطلب انحذف لأن رصيدك ${formatJod(captain!.balanceFils)} د.أ لا يكفي: عمولة الطلب ${formatJod(job.commissionFils)} د.أ ولازم يضل معك ${formatJod(CAPTAIN_RESERVED_BALANCE_FILS)} د.أ محجوزة لأرضية الجروب، يعني بدك ${formatJod(requiredCaptainReplyBalanceFils(job.commissionFils))} د.أ على الأقل. اشحن رصيدك لتتمكن من أخذ الطلبات.`
      );
    }
    return;
  }

  if (text) await recordJobFromMessage(chatId, messageId, senderPhone, text);
}

async function handleReaction(webhook: Webhook, data: Record<string, unknown>): Promise<void> {
  const reactionData = objectValue(data.reactionMessageData) ?? objectValue(data.extendedTextMessageData) ?? {};
  const reaction = stringValue(reactionData.text) ?? stringValue(reactionData.reaction);
  const normalizedReaction = reaction?.replace(/\uFE0F/g, "");
  const actorId = webhook.senderData?.sender ?? webhook.senderData?.chatId ?? "";
  const actor = phoneFromChatId(actorId) ?? (actorId ? await resolveGroupSenderPhone(actorId) : null);
  const targetMessageId =
    stringValue(reactionData.stanzaId) ??
    stringValue(reactionData.idMessage) ??
    stringValue(reactionData.targetMessageId) ??
    stringValue(objectValue(data.quotedMessage)?.stanzaId) ??
    stringValue(objectValue(data.quotedMessage)?.idMessage);
  const recognizedReaction = isLikeReaction(normalizedReaction) ||
    isCancellationReaction(normalizedReaction);
  if (recognizedReaction && (!targetMessageId || !actor)) {
    throw new Error(`Reaction ${webhook.idMessage ?? "unknown"} is missing its target message or actor.`);
  }
  if (!targetMessageId || !actor) return;

  if (isLikeReaction(normalizedReaction)) {
    // A like on a reply the system missed fetches that reply and its order from WhatsApp instead of waiting.
    const reply = await prisma.whatsAppReply.findUnique({
      where: { messageId: targetMessageId },
      include: { job: { select: { id: true, sourceMessageId: true, sourceSenderPhone: true } } }
    }) ?? (await recordMissedReply(targetMessageId), await prisma.whatsAppReply.findUnique({
      where: { messageId: targetMessageId },
      include: { job: { select: { id: true, sourceMessageId: true, sourceSenderPhone: true } } }
    }));
    if (!reply) {
      if ((await fetchGroupMessage(targetMessageId))?.hasMention === true) {
        console.info(`👍 reaction ${webhook.idMessage ?? "unknown"} ignored: it is on a message that mentions someone.`);
        return;
      }
      throw new Error(`Target reply ${targetMessageId} for 👍 reaction ${webhook.idMessage ?? "unknown"} is not available yet.`);
    }
    let sourceSenderPhone = reply.job.sourceSenderPhone;
    if (!sourceSenderPhone) {
      try {
        const order = await fetchGroupMessage(reply.job.sourceMessageId);
        const orderSenderId = order ? stringValue(order.senderId) : undefined;
        sourceSenderPhone = orderSenderId ? await resolveGroupSenderPhone(orderSenderId) : null;
        if (sourceSenderPhone) {
          await prisma.whatsAppJob.updateMany({
            where: { id: reply.job.id, sourceSenderPhone: null },
            data: { sourceSenderPhone }
          });
        }
      } catch (error) {
        console.error(`Could not recover owner of WhatsApp job ${reply.job.id} from the message store:`, error);
      }
    }
    if (!sourceSenderPhone) {
      throw new Error(`Owner phone for job ${reply.job.id} could not be resolved yet.`);
    }
    if (!samePhone(actor, sourceSenderPhone)) {
      console.warn(`👍 reaction ${webhook.idMessage ?? "unknown"} ignored: it was not sent by the job owner.`);
      return;
    }
    // Keep the owner's approval so an audit can still charge this reply if the charge below does not go through.
    await prisma.whatsAppReply.updateMany({
      where: { id: reply.id, approvedAt: null },
      data: { approvedAt: new Date(), approvedByPhone: actor }
    });

    const result = await processJobReaction(targetMessageId);
    if (result.result === "not_tracked") return;
    if (result.result === "already_processed") return;
    if (result.result === "charged") return;

    if (result.result === "owner_unregistered") {
      console.warn(`WhatsApp job reply ${targetMessageId} was not charged: the job owner has no captain account.`);
      return;
    }

    if (result.result === "insufficient" || result.result === "unregistered") {
      if (await deleteRejectedReplyMessage(targetMessageId)) await notifyDeletion(
        webhook,
        reply.senderPhone,
        result.result === "unregistered"
          ? "رقمك غير مسجل في Take & Go أو حسابك غير مفعل، فما بتقدر تاخذ الطلب. تواصل مع الإدارة."
          : `ردّك على الطلب انحذف لأن رصيدك ما بغطي عمولة الطلب (${formatJod(result.amountFils)} د.أ). اشحن رصيدك لتتمكن من أخذ الطلبات.`
      );
    }
    return;
  }

  if (!isCancellationReaction(normalizedReaction)) {
    const reply = await prisma.whatsAppReply.findUnique({
      where: { messageId: targetMessageId },
      include: { job: { select: { sourceSenderPhone: true } } }
    });
    if (!reply?.job.sourceSenderPhone || !samePhone(reply.job.sourceSenderPhone, actor)) return;
    if (!reply.approvedAt && reply.status !== "CHARGED") return;
    await prisma.whatsAppReply.update({ where: { id: reply.id }, data: { likeRemovedAt: new Date() } });
    const result = await removeJobLike(targetMessageId);
    if (result.result === "transferred") {
      console.info(`WhatsApp job ${reply.jobId} moved from captain ${result.fromCaptainId} to ${result.toCaptainId} after the owner removed 👍.`);
    } else if (result.result === "released") {
      console.info(`WhatsApp job ${reply.jobId} was refunded to captain ${result.fromCaptainId}; no other reply has the owner's 👍.`);
    }
    return;
  }

  {
    let reply = await prisma.whatsAppReply.findUnique({
      where: { messageId: targetMessageId },
      include: { job: { select: { id: true, sourceMessageId: true, sourceSenderPhone: true } } }
    });
    if (!reply) {
      const matchingReplies = await prisma.whatsAppReply.findMany({
        where: {
          job: {
            groupId: config.whatsappGroupId!,
            sourceMessageId: targetMessageId
          },
          status: { in: ["CHARGED", "CANCELED"] }
        },
        include: { job: { select: { id: true, sourceMessageId: true, sourceSenderPhone: true } } },
        take: 2
      });
      if (matchingReplies.length === 1) {
        [reply] = matchingReplies;
      } else {
        throw new Error(
          `Target ${targetMessageId} for X reaction ${webhook.idMessage ?? "unknown"} is not available yet.`
        );
      }
    }
    const isOwnerOrReplyingCaptain = [reply.senderPhone, reply.job.sourceSenderPhone]
      .some((phone) => phone && samePhone(phone, actor));
    if (!isOwnerOrReplyingCaptain && !(await isGroupAdministrator(actor))) {
      console.warn(`X reaction ${webhook.idMessage ?? "unknown"} ignored: actor is not authorized.`);
      return;
    }

    const result = await cancelChargedJob(reply.messageId, actor);
    if (result.result === "canceled") {
      console.info(`WhatsApp job ${reply.job.id} commission was reversed after an authorized X reaction.`);
    } else if (result.result === "not_charged") {
      console.warn(`WhatsApp job ${reply.job.id} was not reversed after X: it was not charged.`);
      await prisma.whatsAppReply.updateMany({
        where: { id: reply.id },
        data: { approvedAt: null, approvedByPhone: null, likeRemovedAt: new Date() }
      });
    }
  }
}

function samePhone(left: string, right: string): boolean {
  try {
    return normalizePhone(left) === normalizePhone(right);
  } catch {
    return false;
  }
}

async function isGroupAdministrator(phone: string): Promise<boolean> {
  return isGroupAdmin(phone);
}

function messageText(data: Record<string, unknown>): string | null {
  const textData = objectValue(data.textMessageData);
  const extendedData = objectValue(data.extendedTextMessageData);
  return stringValue(textData?.textMessage) ?? stringValue(extendedData?.text) ?? null;
}

function quotedMessageId(data: Record<string, unknown>): string | null {
  const extended = objectValue(data.extendedTextMessageData);
  const candidates = [
    stringValue(extended?.stanzaId),
    stringValue(extended?.quotedMessageId),
    stringValue(objectValue(extended?.contextInfo)?.stanzaId),
    stringValue(objectValue(data.quotedMessage)?.idMessage),
    stringValue(objectValue(data.quotedMessage)?.stanzaId)
  ];
  return candidates.find(Boolean) ?? null;
}

export type DeletionIssue = { at: string; messageId: string; error: string };
const recentDeletionIssues: DeletionIssue[] = [];
let lastSweep: { at: string; deleted: number; unresolvedSenders: number; error: string | null } | null = null;

function rememberDeletionIssue(messageId: string, error: unknown): void {
  recentDeletionIssues.unshift({
    at: new Date().toISOString(),
    messageId,
    error: error instanceof Error ? error.message : String(error)
  });
  recentDeletionIssues.length = Math.min(recentDeletionIssues.length, 20);
}

export function getDeletionStatus(): { recentDeletionIssues: DeletionIssue[]; lastSweep: typeof lastSweep } {
  return { recentDeletionIssues, lastSweep };
}

export function isExcludedPhone(phone: string): boolean {
  return isExcludedAdminPhone(phone);
}

/** Returns false when the message was kept because it mentions or tags someone. */
async function deleteRejectedReplyMessage(messageId: string): Promise<boolean> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await deleteGroupMessage(messageId);
    } catch (error) {
      lastError = error;
      // Retrying now does not help while the link is down; the message is retried later.
      if (error instanceof WhatsAppNotConnectedError) break;
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
  console.error(`Could not delete rejected captain message ${messageId}:`, lastError);
  rememberDeletionIssue(messageId, lastError);
  throw new Error("Could not delete rejected captain reply from the WhatsApp group.", { cause: lastError });
}

function isExcludedAdminPhone(phone: string): boolean {
  return [config.adminContactPhone, ...config.excludedAdminPhones]
    .some((value) => phoneFromChatId(value) === phone);
}

function isOrder(text: string): boolean {
  const normalized = text
    .replace(/[أإآ]/g, "ا")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[إ]/g, "ا");
  return /(?:ال)?اوردر(?:ين|ات)?/i.test(normalized);
}

function isConfirmation(text: string): boolean {
  return text.trim().replace(/[!؟?.,،؛\s]/g, "") === "تم";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

const deletionNoticeSentAt = new Map<string, number>();

/**
 * Tells the captain privately why their group message was deleted: at most once every 10 minutes per number,
 * and only for messages sent in the last two minutes, so a backlog or the sweep stays silent.
 */
async function notifyDeletion(webhook: Webhook, phone: string, reason: string): Promise<void> {
  if (typeof webhook.timestamp !== "number" || Date.now() - webhook.timestamp * 1000 > 2 * 60_000) return;
  if (Date.now() - (deletionNoticeSentAt.get(phone) ?? 0) < 10 * 60_000) return;
  deletionNoticeSentAt.set(phone, Date.now());
  try {
    await sendPrivateMessage(phone, `⚠️ تم حذف رسالتك من جروب Take & Go.\n${reason}`);
  } catch (error) {
    console.warn(`Could not send the deletion notice to ${phone}:`, error);
  }
}

function formatJod(fils: number): string {
  return (fils / 1000).toFixed(3).replace(/\.?0+$/, "");
}
