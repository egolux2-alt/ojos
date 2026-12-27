import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const testDirectory = mkdtempSync(join(tmpdir(), "rewardloop-store-"));
process.env.DATA_FILE = join(testDirectory, "db.json");

const { activityPage, createSession, creditWebhookEvent, getSession, walletSnapshot } = await import("../src/store.js");

after(() => {
  rmSync(testDirectory, { recursive: true, force: true });
});

test("acredita un evento directo una sola vez y conserva el movimiento", () => {
  const credit = {
    eventId: "transaction-direct-1",
    userId: "direct-user",
    ip: "127.0.0.1",
    points: 25,
    adId: "provider-reward",
  };

  const first = creditWebhookEvent(credit);
  const duplicate = creditWebhookEvent({ ...credit, points: 100 });
  const wallet = walletSnapshot(credit.userId, credit.ip);

  assert.equal(first.alreadyCredited, false);
  assert.equal(first.balance, 25);
  assert.equal(duplicate.alreadyCredited, true);
  assert.equal(duplicate.points, 25);
  assert.equal(duplicate.balance, 25);
  assert.equal(wallet.movements.length, 1);
  assert.equal(wallet.movements[0].status, "credited");
});

test("usa los puntos de la sesión y permite el claim posterior sin duplicar", () => {
  const sessionId = randomUUID();
  createSession({
    sessionId,
    nonce: "session-nonce",
    adId: "quick-survey",
    userId: "session-user",
    ip: "127.0.0.2",
    rewardPoints: 15,
    minimumViewSeconds: 12,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    status: "pending",
  });

  const credit = {
    eventId: "transaction-session-1",
    userId: "session-user",
    ip: "127.0.0.2",
    sessionId,
    points: 999,
    adId: "untrusted-ad-id",
  };
  const first = creditWebhookEvent(credit);
  const secondEventForSameSession = creditWebhookEvent({ ...credit, eventId: "transaction-session-2" });
  const wallet = walletSnapshot(credit.userId, credit.ip);

  assert.equal(first.alreadyCredited, false);
  assert.equal(first.points, 15);
  assert.equal(secondEventForSameSession.alreadyCredited, true);
  assert.equal(wallet.balance, 15);
  assert.equal(wallet.movements.length, 1);
  assert.equal(wallet.movements[0].status, "credited");
  assert.equal(getSession(sessionId)?.status, "credited");
});

test("pagina la actividad más reciente del usuario sin mezclar otros usuarios", () => {
  const userId = "activity-user";
  const createdAt = Date.now();
  for (let index = 0; index < 3; index += 1) {
    const timestamp = new Date(createdAt + index * 1000).toISOString();
    createSession({
      sessionId: randomUUID(),
      nonce: `activity-nonce-${index}`,
      adId: "quick-survey",
      userId,
      ip: "127.0.0.3",
      rewardPoints: 15,
      minimumViewSeconds: 12,
      createdAt: timestamp,
      expiresAt: new Date(createdAt + 60_000).toISOString(),
      status: "pending",
    });
  }

  const page = activityPage(userId, 1, 1);

  assert.equal(page.total, 3);
  assert.equal(page.offset, 1);
  assert.equal(page.limit, 1);
  assert.equal(page.movements.length, 1);
  assert.equal(page.movements[0].createdAt, new Date(createdAt + 1000).toISOString());
});
