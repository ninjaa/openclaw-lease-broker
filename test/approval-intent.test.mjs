import test from "node:test";
import assert from "node:assert/strict";
import { classifyApprovalIntent, normalizeApprovalIntent } from "../src/approval-intent.mjs";

test("normalizeApprovalIntent recognizes common approval and denial phrasing", () => {
  assert.equal(normalizeApprovalIntent("yes"), "yes");
  assert.equal(normalizeApprovalIntent("yes."), "yes");
  assert.equal(normalizeApprovalIntent("no"), "no");
  assert.equal(normalizeApprovalIntent("unclear"), "unclear");
  assert.equal(normalizeApprovalIntent("approve"), "yes");
  assert.equal(normalizeApprovalIntent("do it"), "yes");
  assert.equal(normalizeApprovalIntent("don't do that"), "no");
});

test("classifyApprovalIntent uses phrase-based fallback when no classifier is provided", async () => {
  assert.equal(await classifyApprovalIntent({ replyText: "yes" }), "yes");
  assert.equal(await classifyApprovalIntent({ replyText: "do it" }), "yes");
  assert.equal(await classifyApprovalIntent({ replyText: "not now" }), "no");
});

test("classifyApprovalIntent reads the last explicit intent token from wrapped text", async () => {
  const replyText =
    "[openclaw-lease-broker] recorded an approval denial for one pending sudo command.\n\nyes";
  assert.equal(await classifyApprovalIntent({ replyText }), "yes");
});

test("classifyApprovalIntent accepts injected scanner-style classifier", async () => {
  const intent = await classifyApprovalIntent({
    replyText: "go ahead",
    classifier({ replyText: text }) {
      return text === "go ahead" ? "yes" : "unclear";
    },
  });
  assert.equal(intent, "yes");
});
