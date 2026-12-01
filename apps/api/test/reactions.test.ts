import assert from "node:assert/strict";
import test from "node:test";
import { isCancellationReaction, matchCommissionReviewMarkers } from "../src/reactions";

test("recognizes common WhatsApp cancellation reactions", () => {
  for (const reaction of ["❌", "✖️", "✕", "❎", "X", "x"]) {
    assert.equal(isCancellationReaction(reaction), true);
  }
});

test("does not treat unrelated reactions as cancellation", () => {
  for (const reaction of [undefined, "", "👍", "✅", "cancel"]) {
    assert.equal(isCancellationReaction(reaction), false);
  }
});

test("recognizes a like in every skin tone", async () => {
  const { isLikeReaction } = await import("../src/reactions");
  for (const like of ["👍", "👍️", "👍🏻", "👍🏼", "👍🏽", "👍🏾", "👍🏿"]) assert.equal(isLikeReaction(like), true, like);
  for (const other of ["", "❤️", "👎", "👍👍"]) assert.equal(isLikeReaction(other), false, other);
});

test("pairs the bot's heart product marker with the next matching consumer like", () => {
  const approvals = matchCommissionReviewMarkers([
    { reaction: "👍", targetMessageId: "reply-early", timestamp: 1 },
    { reaction: "❤️", targetMessageId: "order-1", timestamp: 2 },
    { reaction: "👍", targetMessageId: "reply-1", timestamp: 3 },
    { reaction: "❤️", targetMessageId: "order-2", timestamp: 4 },
    { reaction: "👍", targetMessageId: "reply-wrong-order", timestamp: 5 }
  ], new Map([
    ["reply-1", "order-1"],
    ["reply-wrong-order", "different-order"]
  ]));

  assert.deepEqual(approvals, [{ replyMessageId: "reply-1", timestamp: 3 }]);
});
