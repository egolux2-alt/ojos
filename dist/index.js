import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import { ads, findAd } from "./ads.js";
import { config } from "./config.js";
import { countClaimsToday, createSession, creditWebhookEvent, activityPage, getSession, markSession, walletSnapshot, } from "./store.js";
const app = express();
const userId = "demo-user";
app.use(cors({ origin: [config.CLIENT_ORIGIN, "https://localhost", "capacitor://localhost"] }));
app.use(express.json({
    verify: (request, _response, buffer) => {
        request.rawBody = Buffer.from(buffer);
    },
}));
const startSchema = z.object({ adId: z.string().min(1).max(80) });
const activityQuerySchema = z.object({
    offset: z.coerce.number().int().nonnegative().default(0),
    limit: z.coerce.number().int().positive().max(50).default(20),
});
const claimSchema = z.object({
    sessionId: z.string().uuid(),
    nonce: z.string().min(16).max(128),
});
const webhookSchema = z
    .object({
    eventId: z.string().min(1).max(200).optional(),
    transactionId: z.string().min(1).max(200).optional(),
    event: z.string().min(1).max(100).optional(),
    type: z.string().min(1).max(100).optional(),
    status: z.string().min(1).max(100).optional(),
    sessionId: z.string().uuid().optional(),
    points: z.number().int().positive().max(1_000_000).optional(),
    adId: z.string().min(1).max(80).optional(),
})
    .refine((payload) => payload.event || payload.type || payload.status, {
    message: "Indica el evento, tipo o estado del callback.",
})
    .refine((payload) => payload.eventId || payload.transactionId, {
    message: "Indica el identificador del evento o de la transacción.",
});
const approvedWebhookEvents = new Set([
    "approved",
    "completed",
    "rewarded",
    "reward_approved",
    "reward_earned",
    "reward_granted",
    "success",
    "verified",
]);
function isApprovedWebhook(payload) {
    const status = payload.status?.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (status && !approvedWebhookEvents.has(status))
        return false;
    return [payload.event, payload.type, payload.status].some((value) => value !== undefined && approvedWebhookEvents.has(value.trim().toLowerCase().replace(/[\s-]+/g, "_")));
}
function clientIp(request) {
    return request.ip || request.socket.remoteAddress || "unknown";
}
app.get("/api/health", (_request, response) => response.json({ status: "ok" }));
app.get("/api/ads", (_request, response) => {
    response.json({
        ads,
        limits: {
            sessionTtlSeconds: config.SESSION_TTL_SECONDS,
            cooldownSeconds: config.COOLDOWN_SECONDS,
            dailyAdLimit: config.DAILY_AD_LIMIT,
        },
    });
});
app.get("/api/wallet", (request, response) => {
    response.json(walletSnapshot(userId, clientIp(request)));
});
app.get("/api/activity", (request, response) => {
    const parsed = activityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
        response.status(400).json({ error: "Paginación inválida", details: parsed.error.flatten() });
        return;
    }
    response.json(activityPage(userId, parsed.data.offset, parsed.data.limit));
});
app.post("/api/ads/start", (request, response) => {
    const parsed = startSchema.safeParse(request.body);
    if (!parsed.success) {
        response.status(400).json({ error: "Solicitud inválida", details: parsed.error.flatten() });
        return;
    }
    const ad = findAd(parsed.data.adId);
    if (!ad) {
        response.status(404).json({ error: "Anuncio no encontrado" });
        return;
    }
    const now = Date.now();
    const wallet = walletSnapshot(userId, clientIp(request), now);
    if (wallet.cooldownRemaining > 0) {
        response.status(429).json({ error: "Espera a que termine el cooldown.", retryAfterSeconds: wallet.cooldownRemaining });
        return;
    }
    if (countClaimsToday(userId, now) >= config.DAILY_AD_LIMIT) {
        response.status(429).json({ error: "Alcanzaste el límite diario." });
        return;
    }
    const sessionId = randomUUID();
    const nonce = randomBytes(24).toString("hex");
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + config.SESSION_TTL_SECONDS * 1000).toISOString();
    createSession({
        sessionId,
        nonce,
        adId: ad.id,
        userId,
        ip: clientIp(request),
        rewardPoints: ad.rewardPoints,
        minimumViewSeconds: ad.durationSeconds,
        createdAt,
        expiresAt,
        status: "pending",
    });
    response.status(201).json({
        sessionId,
        nonce,
        expiresAt,
        minimumViewSeconds: ad.durationSeconds,
        ad,
    });
});
app.post("/api/ads/claim", (request, response) => {
    const parsed = claimSchema.safeParse(request.body);
    if (!parsed.success) {
        response.status(400).json({ error: "Solicitud inválida", details: parsed.error.flatten() });
        return;
    }
    const session = getSession(parsed.data.sessionId);
    if (!session || session.userId !== userId) {
        response.status(404).json({ error: "Sesión no encontrada" });
        return;
    }
    if (session.nonce !== parsed.data.nonce) {
        response.status(403).json({ error: "Nonce inválido" });
        return;
    }
    if (session.status === "credited") {
        response.json({ status: "credited", balance: walletSnapshot(userId, session.ip).balance, idempotent: true });
        return;
    }
    if (session.status === "rejected") {
        response.status(409).json({ error: "Esta sesión ya fue rechazada.", status: "rejected" });
        return;
    }
    const now = Date.now();
    if (now > Date.parse(session.expiresAt)) {
        markSession(session.sessionId, "rejected");
        response.status(410).json({ error: "La sesión expiró.", status: "rejected" });
        return;
    }
    const elapsedSeconds = (now - Date.parse(session.createdAt)) / 1000;
    if (elapsedSeconds < session.minimumViewSeconds) {
        markSession(session.sessionId, "rejected");
        response.status(422).json({ error: "El tiempo mínimo de visualización no se cumplió.", status: "rejected" });
        return;
    }
    if (countClaimsToday(userId, now) >= config.DAILY_AD_LIMIT ||
        walletSnapshot(userId, session.ip, now).cooldownRemaining > 0) {
        markSession(session.sessionId, "rejected");
        response.status(429).json({ error: "El límite diario o cooldown impide acreditar esta sesión.", status: "rejected" });
        return;
    }
    markSession(session.sessionId, "credited");
    response.json({
        status: "credited",
        points: session.rewardPoints,
        balance: walletSnapshot(userId, session.ip, now).balance,
        idempotent: false,
    });
});
app.post("/api/ads/webhook", (request, response) => {
    if (!config.WEBHOOK_SECRET) {
        response.status(503).json({ error: "Webhook deshabilitado: configura WEBHOOK_SECRET." });
        return;
    }
    const signature = request.header("x-ad-signature") ?? "";
    const rawBody = request.rawBody;
    if (!rawBody || !/^[a-f0-9]{64}$/i.test(signature)) {
        response.status(401).json({ error: "Firma ausente o inválida." });
        return;
    }
    const expected = createHmac("sha256", config.WEBHOOK_SECRET).update(rawBody).digest();
    const received = Buffer.from(signature, "hex");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        response.status(401).json({ error: "Firma inválida." });
        return;
    }
    const parsed = webhookSchema.safeParse(request.body);
    if (!parsed.success) {
        response.status(400).json({ error: "Payload inválido", details: parsed.error.flatten() });
        return;
    }
    if (!isApprovedWebhook(parsed.data)) {
        response.status(202).json({ received: true, credited: false, message: "Evento recibido; no requiere acreditación." });
        return;
    }
    if (!parsed.data.sessionId && parsed.data.points === undefined) {
        response.status(400).json({ error: "Un evento aprobado requiere sessionId o points." });
        return;
    }
    const session = parsed.data.sessionId ? getSession(parsed.data.sessionId) : undefined;
    if (parsed.data.sessionId && (!session || session.userId !== userId)) {
        response.status(404).json({ error: "Sesión no encontrada" });
        return;
    }
    const eventId = parsed.data.eventId ?? parsed.data.transactionId;
    if (!eventId) {
        response.status(400).json({ error: "Indica el identificador del evento o de la transacción." });
        return;
    }
    const points = session?.rewardPoints ?? parsed.data.points;
    if (points === undefined) {
        response.status(400).json({ error: "Un evento aprobado requiere sessionId o points." });
        return;
    }
    const result = creditWebhookEvent({
        eventId,
        userId,
        ip: clientIp(request),
        points,
        adId: session?.adId ?? parsed.data.adId ?? "webhook-reward",
        ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
    });
    response.status(200).json({
        received: true,
        credited: true,
        alreadyCredited: result.alreadyCredited,
        eventId,
        points: result.points,
        balance: result.balance,
    });
});
app.use((error, _request, response, _next) => {
    console.error(error);
    response.status(500).json({ error: "Error interno del servidor." });
});
app.listen(config.PORT, () => {
    console.log(`RewardLoop API escuchando en http://localhost:${config.PORT}`);
});
