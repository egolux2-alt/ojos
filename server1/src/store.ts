import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { config } from "./config.js";

export type MovementStatus = "pending" | "credited" | "rejected";

export interface AdSession {
  sessionId: string;
  nonce: string;
  adId: string;
  userId: string;
  ip: string;
  rewardPoints: number;
  minimumViewSeconds: number;
  createdAt: string;
  expiresAt: string;
  status: MovementStatus;
}

export interface Movement {
  id: string;
  sessionId: string;
  adId: string;
  points: number;
  status: MovementStatus;
  createdAt: string;
}

interface StoreData {
  sessions: AdSession[];
  movements: Movement[];
  lastClaimByUser: Record<string, string>;
  lastClaimByIp: Record<string, string>;
  webhookEvents: Record<string, string>;
}

const filePath = resolve(process.cwd(), config.DATA_FILE);
const defaultData: StoreData = {
  sessions: [],
  movements: [],
  lastClaimByUser: {},
  lastClaimByIp: {},
  webhookEvents: {},
};

function readData(): StoreData {
  if (!existsSync(filePath)) {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(defaultData, null, 2), "utf8");
  }
  return JSON.parse(readFileSync(filePath, "utf8")) as StoreData;
}

function writeData(data: StoreData): void {
  const tempFile = `${filePath}.tmp`;
  writeFileSync(tempFile, JSON.stringify(data, null, 2), "utf8");
  renameSync(tempFile, filePath);
}

export function createSession(session: AdSession): void {
  const data = readData();
  data.sessions.push(session);
  data.movements.unshift({
    id: randomUUID(),
    sessionId: session.sessionId,
    adId: session.adId,
    points: session.rewardPoints,
    status: "pending",
    createdAt: session.createdAt,
  });
  writeData(data);
}

export function getSession(sessionId: string): AdSession | undefined {
  return readData().sessions.find((session) => session.sessionId === sessionId);
}

export function markSession(sessionId: string, status: "credited" | "rejected"): void {
  const data = readData();
  const session = data.sessions.find((item) => item.sessionId === sessionId);
  if (!session) return;
  session.status = status;
  const movement = data.movements.find((item) => item.sessionId === sessionId);
  if (movement) {
    movement.status = status;
    if (status === "credited") movement.createdAt = new Date().toISOString();
  }
  if (status === "credited") {
    const timestamp = new Date().toISOString();
    data.lastClaimByUser[session.userId] = timestamp;
    data.lastClaimByIp[session.ip] = timestamp;
  }
  writeData(data);
}

export interface WebhookCredit {
  eventId: string;
  userId: string;
  ip: string;
  points: number;
  adId: string;
  sessionId?: string;
}

export function creditWebhookEvent(input: WebhookCredit): {
  alreadyCredited: boolean;
  points: number;
  balance: number;
} {
  const data = readData();
  data.webhookEvents ??= {};

  const eventKey = `event:${input.eventId}`;
  const existingSessionId = data.webhookEvents[eventKey];
  const existingSession = existingSessionId
    ? data.sessions.find((session) => session.sessionId === existingSessionId)
    : undefined;
  if (existingSessionId) {
    return {
      alreadyCredited: true,
      points: existingSession?.rewardPoints ?? input.points,
      balance: getBalance(data, input.userId),
    };
  }

  const session = input.sessionId
    ? data.sessions.find((item) => item.sessionId === input.sessionId && item.userId === input.userId)
    : undefined;
  if (input.sessionId && !session) {
    throw new Error("No se encontró la sesión asociada al webhook.");
  }

  if (session) {
    const movement = data.movements.find((item) => item.sessionId === session.sessionId);
    if (session.status === "credited") {
      data.webhookEvents[eventKey] = session.sessionId;
      writeData(data);
      return {
        alreadyCredited: true,
        points: session.rewardPoints,
        balance: getBalance(data, input.userId),
      };
    }
    session.status = "credited";
    if (movement) {
      movement.status = "credited";
      movement.createdAt = new Date().toISOString();
    } else {
      data.movements.unshift({
        id: randomUUID(),
        sessionId: session.sessionId,
        adId: session.adId,
        points: session.rewardPoints,
        status: "credited",
        createdAt: new Date().toISOString(),
      });
    }
    const timestamp = new Date().toISOString();
    data.lastClaimByUser[session.userId] = timestamp;
    data.lastClaimByIp[session.ip] = timestamp;
    data.webhookEvents[eventKey] = session.sessionId;
    writeData(data);
    return {
      alreadyCredited: false,
      points: session.rewardPoints,
      balance: getBalance(data, input.userId),
    };
  }

  const now = new Date().toISOString();
  const webhookSessionId = randomUUID();
  data.sessions.push({
    sessionId: webhookSessionId,
    nonce: "",
    adId: input.adId,
    userId: input.userId,
    ip: input.ip,
    rewardPoints: input.points,
    minimumViewSeconds: 0,
    createdAt: now,
    expiresAt: now,
    status: "credited",
  });
  data.movements.unshift({
    id: randomUUID(),
    sessionId: webhookSessionId,
    adId: input.adId,
    points: input.points,
    status: "credited",
    createdAt: now,
  });
  data.lastClaimByUser[input.userId] = now;
  data.lastClaimByIp[input.ip] = now;
  data.webhookEvents[eventKey] = webhookSessionId;
  writeData(data);
  return {
    alreadyCredited: false,
    points: input.points,
    balance: getBalance(data, input.userId),
  };
}

function getBalance(data: StoreData, userId: string): number {
  const userSessionIds = new Set(
    data.sessions.filter((session) => session.userId === userId).map((session) => session.sessionId),
  );
  return data.movements.reduce(
    (total, movement) =>
      total + (userSessionIds.has(movement.sessionId) && movement.status === "credited" ? movement.points : 0),
    0,
  );
}

function getUserMovements(data: StoreData, userId: string): Movement[] {
  const userSessionIds = new Set(
    data.sessions.filter((session) => session.userId === userId).map((session) => session.sessionId),
  );
  return data.movements
    .filter((movement) => userSessionIds.has(movement.sessionId))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function activityPage(userId: string, offset: number, limit: number) {
  const movements = getUserMovements(readData(), userId);
  return {
    movements: movements.slice(offset, offset + limit),
    total: movements.length,
    offset,
    limit,
  };
}

export function walletSnapshot(userId: string, ip: string, now = Date.now()) {
  const data = readData();
  const movements = getUserMovements(data, userId);
  const today = new Date(now).toISOString().slice(0, 10);
  const claimedToday = movements.filter(
    (item) => item.status === "credited" && item.createdAt.slice(0, 10) === today,
  ).length;
  const creditedDates = new Set(
    movements
      .filter((item) => item.status === "credited")
      .map((item) => item.createdAt.slice(0, 10)),
  );
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  let streakDays = 0;
  let streakDate = creditedDates.has(today) ? today : creditedDates.has(yesterday) ? yesterday : "";
  while (streakDate && creditedDates.has(streakDate)) {
    streakDays += 1;
    streakDate = new Date(Date.parse(`${streakDate}T00:00:00.000Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
  }
  const claimTimestamps = [data.lastClaimByUser[userId], data.lastClaimByIp[ip]]
    .filter((timestamp): timestamp is string => Boolean(timestamp))
    .map(Date.parse)
    .filter(Number.isFinite);
  const lastClaim = claimTimestamps.length > 0 ? Math.max(...claimTimestamps) : undefined;
  const cooldownRemaining =
    lastClaim === undefined
      ? 0
      : Math.max(0, Math.ceil(config.COOLDOWN_SECONDS - (now - lastClaim) / 1000));
  return {
    balance: movements.reduce(
      (total, movement) => total + (movement.status === "credited" ? movement.points : 0),
      0,
    ),
    movements: movements.slice(0, 20),
    streakDays,
    cooldownRemaining,
    dailyClaimsRemaining: Math.max(0, config.DAILY_AD_LIMIT - claimedToday),
  };
}

export function countClaimsToday(userId: string, now = Date.now()): number {
  const data = readData();
  const today = new Date(now).toISOString().slice(0, 10);
  return getUserMovements(data, userId).filter(
    (movement) => movement.status === "credited" && movement.createdAt.slice(0, 10) === today,
  ).length;
}
