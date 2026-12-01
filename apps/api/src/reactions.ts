/** 👍 in any skin tone. */
export function isLikeReaction(value: string | undefined): boolean {
  const normalized = value?.replace(/\uFE0F/g, "").trim() ?? "";
  return /^\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?$/u.test(normalized);
}

export type CommissionReviewMarker = {
  reaction: string;
  targetMessageId: string;
  timestamp: number;
};

export function matchCommissionReviewMarkers(
  markers: readonly CommissionReviewMarker[],
  sourceOrderByReplyId: ReadonlyMap<string, string>
): Array<{ replyMessageId: string; timestamp: number }> {
  let currentOrderId: string | null = null;
  const approvals: Array<{ replyMessageId: string; timestamp: number }> = [];
  for (const marker of [...markers].sort((left, right) => left.timestamp - right.timestamp)) {
    const reaction = marker.reaction.replace(/\uFE0F/g, "").trim();
    if (reaction === "❤") {
      currentOrderId = marker.targetMessageId;
      continue;
    }
    if (!isLikeReaction(reaction) || !currentOrderId) continue;
    if (sourceOrderByReplyId.get(marker.targetMessageId) === currentOrderId) {
      approvals.push({ replyMessageId: marker.targetMessageId, timestamp: marker.timestamp });
    }
    currentOrderId = null;
  }
  return approvals;
}

export function isCancellationReaction(value: string | undefined): boolean {
  const normalized = value?.replace(/\uFE0F/g, "").trim().toLocaleLowerCase();
  return normalized === "❌" || normalized === "✖" || normalized === "✕" ||
    normalized === "❎" || normalized === "x";
}
