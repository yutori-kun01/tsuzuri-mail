import type { MiddlewareHandler } from "hono";
import { DEFAULT_RULES } from "../http/ratelimit.js";
import type { Env, RateLimiter } from "./bindings.js";

/**
 * Cloudflare の Rate Limiting バインディングを使う IP ごとの制限。
 * どのリクエストに掛けるかは VPS 版と同じ DEFAULT_RULES を使い、回数と間隔は wrangler.jsonc の ratelimits で決める。
 * IP は Cloudflare が付ける CF-Connecting-IP を使う（読者が偽れない）。バインディングが無いルールは掛けない。
 */
export function cloudflareRateLimit(env: Env): MiddlewareHandler {
  const limiters: Record<string, RateLimiter | undefined> = { signup: env.RL_SIGNUP, login: env.RL_LOGIN, all: env.RL_ALL };
  return async (c, next) => {
    const ip = c.req.header("cf-connecting-ip") ?? "unknown";
    for (const rule of DEFAULT_RULES) {
      const limiter = limiters[rule.name];
      if (!limiter || !rule.match(c)) continue;
      const { success } = await limiter.limit({ key: `${rule.name}:${ip}` });
      if (!success) {
        c.header("Retry-After", "60");
        return c.text("too many requests", 429);
      }
    }
    await next();
  };
}
