import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const environmentSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3001),
  CLIENT_ORIGIN: z.string().url().default("http://localhost:5173"),
  DATA_FILE: z.string().default("./data/db.json"),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(30),
  DAILY_AD_LIMIT: z.coerce.number().int().positive().default(10),
  WEBHOOK_SECRET: z.string().default(""),
});

const parsed = environmentSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Configuración inválida: ${parsed.error.message}`);
}

export const config = parsed.data;
