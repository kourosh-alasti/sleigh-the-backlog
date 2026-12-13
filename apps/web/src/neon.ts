import { createAuthServer, extractNeonAuthCookies, serializeSetCookie } from "@neon/auth/server";
import { createRealtime, rawSql } from "@neon/realtime/server";
import { neon } from "@neondatabase/serverless";
import { getContext } from "hono/context-storage";

function requiredEnv(key: string) {
  const value = process.env[key];
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

export const port = Number(process.env.PORT ?? 3000);
export const origin = new URL(process.env.APP_ORIGIN ?? `http://localhost:${port}`).origin;

export const auth = createAuthServer({
  baseUrl: requiredEnv("NEON_AUTH_BASE_URL"),
  cookieSecret: requiredEnv("NEON_AUTH_COOKIE_SECRET"),
  sameSite: "lax",
  context: () => {
    const c = getContext();
    return {
      getCookies: () => extractNeonAuthCookies(c.req.header("cookie") ?? ""),
      setCookie: (name, value, options) => {
        c.header("Set-Cookie", serializeSetCookie({ name, value, ...options }), { append: true });
      },
      getHeader: (name) => c.req.header(name) ?? null,
      getOrigin: () => origin,
      getFramework: () => "hono",
    };
  },
});

const databaseUrl = requiredEnv("DATABASE_URL");
const sql = neon(databaseUrl);
const realtime = createRealtime({
  url: requiredEnv("NEON_REALTIME_URL"),
  secret: requiredEnv("NEON_REALTIME_SECRET"),
  db: decodeURIComponent(new URL(databaseUrl).pathname.slice(1)),
});

const profileSql = 'SELECT name FROM neon_auth."user" WHERE id = $1';

export async function readProfileName(userId: string) {
  const [row] = await sql.query(profileSql, [userId]);
  return typeof row?.name === "string" ? row.name : null;
}

export function subscribeToProfile(userId: string) {
  return realtime.subscribe(rawSql<{ name: string }>(profileSql, [userId]));
}

export function closeRealtime() {
  realtime.close();
}
