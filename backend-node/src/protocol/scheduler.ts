/**
 * 账号调度：额度结构化返回 + 退让冷却 + 多号（100 号）轮转。
 * 对照 scheduler.py 全量：classify_quota 在 errors.ts，其余在此。
 * 时间一律秒级 epoch（与 accounts.json 落盘字段一致），
 * now 可注入便于单测。并发上限默认 8（Python 版 env
 * SCHED_MAX_CONCURRENT，钳制 1–32）。
 */
import { classifyQuota, cooldownSeconds, fmtLeft, fmtUntil } from "./errors.js";
import type {
  AccountPool,
  AccountRecord,
  QuotaClass,
  QuotaScope,
} from "./types.js";

export interface CoolingInfo {
  id: string | undefined;
  label: string | undefined;
  cooldown_until: number;
  cooldown_left_s: number;
  reason: string;
}

export interface CooldownMark {
  id: string | undefined;
  label: string | undefined;
  quota_kind: string;
  quota_label: string;
  scope: QuotaScope;
  streak: number;
  cooldown_until: number;
  cooldown_left_s: number;
  reset_at: number | null;
}

export interface QuotaExhaustedDetail {
  code: "all_cooling" | "quota_exhausted";
  scope: string;
  message: string;
  cooling?: CoolingInfo[];
  tried: unknown[];
  soonest?: CooldownMark;
}

/** 全部候选号额度失败/冷却中。detail 给前端结构化显示。 */
export class QuotaExhausted extends Error {
  override name = "QuotaExhausted";
  constructor(readonly detail: QuotaExhaustedDetail) {
    super(detail.message || "账号额度已用完");
  }
}

/** 该号在 scope 下冷却到期时间（0=未冷却）。视频冷却只挡视频。 */
export function coolingUntil(
  a: AccountRecord,
  scope: string,
  now: number,
): number {
  let until = 0;
  if (scope === "video" || scope === "all") {
    until = Math.max(until, Number(a.video_cooldown_until ?? 0));
  }
  if (scope === "image" || scope === "all") {
    until = Math.max(until, Number(a.image_cooldown_until ?? 0));
  }
  until = Math.max(until, Number(a.quota_cooldown_until ?? 0));
  return until > now ? until : 0;
}

export function quotaScore(a: AccountRecord): number {
  const q = a.quota ?? {};
  let score = 0;
  const pct = q.weekly_used_pct;
  if (typeof pct === "number") score += Math.max(0, 100 - pct);
  else score += 50; // 没刷过额度的号给中位分，不沉底
  const extra = q.extra_balance;
  if (typeof extra === "number" && extra > 0) {
    score += Math.log10(extra + 1) * 20;
  }
  const okN = Math.trunc(Number(a.gen_ok ?? 0));
  const failN = Math.trunc(Number(a.gen_fail ?? 0));
  if (okN + failN >= 3) score += (okN / (okN + failN) - 0.5) * 40;
  return score;
}

let rrCounter = 0;
/** 仅供单测重置轮转起点。 */
export function resetRoundRobinForTest(): void {
  rrCounter = 0;
}

/** 可用号排序：未冷却 → 额度分高 → 久未用优先（轮转摊匀 100 号）。 */
export function candidates(
  accounts: AccountRecord[],
  scope = "video",
  now: number = Date.now() / 1000,
): AccountRecord[] {
  const usable = accounts.filter(
    (a) =>
      a.enabled !== false && a.ok !== false && !coolingUntil(a, scope, now),
  );
  usable.sort(
    (x, y) =>
      quotaScore(y) - quotaScore(x) ||
      Number(x.last_used ?? 0) - Number(y.last_used ?? 0),
  );
  if (usable.length > 1) {
    const top = quotaScore(usable[0] as AccountRecord);
    const tier = usable.filter((a) => quotaScore(a) >= top - 5);
    if (tier.length > 1) {
      const start = rrCounter++ % tier.length;
      return [...tier.slice(start), ...tier.slice(0, start), ...usable.slice(tier.length)];
    }
  }
  return usable;
}

export function coolingAccounts(
  accounts: AccountRecord[],
  scope = "video",
  now: number = Date.now() / 1000,
): CoolingInfo[] {
  const out: CoolingInfo[] = [];
  for (const a of accounts) {
    const until = coolingUntil(a, scope, now);
    if (until) {
      out.push({
        id: a.id,
        label: a.label ?? a.id,
        cooldown_until: Math.trunc(until),
        cooldown_left_s: Math.trunc(until - now),
        reason: a.video_cooldown_reason ?? a.quota_cooldown_reason ?? "",
      });
    }
  }
  out.sort((x, y) => x.cooldown_until - y.cooldown_until);
  return out;
}

/** 额度失败落盘冷却（指数退让）。周额度优先冷却到重置时间。 */
export function markCooldown(
  pool: AccountPool,
  account: AccountRecord,
  cls: QuotaClass,
  now: number = Date.now() / 1000,
): CooldownMark {
  const aid = account.id;
  const scope = cls.scope;
  const streakField = scope === "video" ? "video_quota_streak" : "quota_streak";
  const streak = Math.trunc(Number(account[streakField] ?? 0)) + 1;
  const secs = cooldownSeconds(cls.kind, streak);
  let until = now + secs;
  const resetAt = account.quota?.weekly_reset_at;
  if (
    (cls.kind === "video_weekly" || cls.kind === "weekly") &&
    typeof resetAt === "number" &&
    resetAt > now
  ) {
    until = Math.max(until, resetAt);
  }
  const patch: Partial<AccountRecord> = {
    [streakField]: streak,
    gen_fail: Math.trunc(Number(account.gen_fail ?? 0)) + 1,
    last_used: Math.trunc(now),
  };
  if (scope === "video") {
    patch.video_cooldown_until = Math.trunc(until);
    patch.video_cooldown_reason = cls.label;
    patch.video_cooldown_kind = cls.kind;
  } else if (scope === "image") {
    patch.image_cooldown_until = Math.trunc(until);
    patch.image_cooldown_reason = cls.label;
  } else {
    patch.quota_cooldown_until = Math.trunc(until);
    patch.quota_cooldown_reason = cls.label;
  }
  try {
    pool.updateAccount(aid, patch);
  } catch {
    /* 落盘失败不拖垮当次请求（与 Python 版同口径） */
  }
  return {
    id: aid,
    label: account.label ?? aid,
    quota_kind: cls.kind,
    quota_label: cls.label,
    scope,
    streak,
    cooldown_until: Math.trunc(until),
    cooldown_left_s: Math.trunc(until - now),
    reset_at: typeof resetAt === "number" ? Math.trunc(resetAt) : null,
  };
}

/** 成功清冷却 streak + 记成功率/最近使用。 */
export function markSuccess(
  pool: AccountPool,
  account: AccountRecord,
  now: number = Date.now() / 1000,
): void {
  try {
    pool.updateAccount(account.id, {
      video_quota_streak: 0,
      quota_streak: 0,
      gen_ok: Math.trunc(Number(account.gen_ok ?? 0)) + 1,
      last_used: Math.trunc(now),
    });
  } catch {
    /* 同上 */
  }
}

export function markFailure(
  pool: AccountPool,
  account: AccountRecord,
  now: number = Date.now() / 1000,
): void {
  try {
    pool.updateAccount(account.id, {
      gen_fail: Math.trunc(Number(account.gen_fail ?? 0)) + 1,
      last_used: Math.trunc(now),
    });
  } catch {
    /* 同上 */
  }
}

/** 简单信号量（对照 asyncio.Semaphore 全局并发上限）。 */
export class Semaphore {
  private available: number;
  private waiters: (() => void)[] = [];

  constructor(permits: number) {
    this.available = Math.max(1, Math.min(32, Math.trunc(permits) || 8));
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.available > 0) {
      this.available--;
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.available++;
    }
  }
}

let globalSem: Semaphore | null = null;
export function schedulerSemaphore(envValue?: string): Semaphore {
  if (!globalSem) {
    const raw = envValue ?? process.env.SCHED_MAX_CONCURRENT;
    const n = raw === undefined ? 8 : Number.parseInt(raw, 10);
    globalSem = new Semaphore(Number.isNaN(n) ? 8 : n);
  }
  return globalSem;
}

export interface RunWithFallbackOptions {
  maxTries?: number;
  pinnedId?: string | null;
  pinnedAccount?: AccountRecord | null;
  semaphore?: Semaphore;
}

/**
 * 按调度顺序逐号尝试 fn(account)。
 * - 额度失败：标记冷却（指数退让）→ 自动换下一个号
 * - 其他失败：记失败率 → 换下一个号（最多 maxTries 个）
 * - pinnedId：只用该号（不换号串上下文），额度失败仍标记冷却
 * - 全部失败：额度类抛 QuotaExhausted（detail 结构化），其他抛最后一个错误
 * 返回 {result, account}；result 为对象时注入 account_id/label/tried_accounts。
 */
export async function runWithFallback<T>(
  pool: AccountPool,
  scope: string,
  fn: (account: AccountRecord) => Promise<T> | T,
  opts: RunWithFallbackOptions = {},
): Promise<{ result: T; account: AccountRecord }> {
  const maxTries = opts.maxTries ?? 5;
  const accounts = pool.listAccounts();
  let cands: AccountRecord[];
  if (opts.pinnedId) {
    cands = accounts.filter((a) => a.id === opts.pinnedId);
    if (cands.length === 0 && opts.pinnedAccount) cands = [opts.pinnedAccount];
    if (cands.length === 0) throw new Error("指定账号不存在");
  } else {
    cands = candidates(accounts, scope);
  }
  const tried: (CooldownMark | { id: string; label: string; error: string })[] = [];
  let lastErr: unknown = null;
  if (cands.length === 0) {
    const cooling = coolingAccounts(accounts, scope);
    if (cooling.length > 0) {
      const soon = cooling[0] as CoolingInfo;
      throw new QuotaExhausted({
        code: "all_cooling",
        scope,
        message:
          `全部 ${cooling.length} 个账号都在冷却中，最早恢复：${soon.label}，` +
          `${fmtUntil(soon.cooldown_until)}（约 ${fmtLeft(soon.cooldown_left_s)}后）`,
        cooling,
        tried: [],
      });
    }
    throw new Error("没有可用账号（账号池为空或全部停用/异常）");
  }
  const sem = opts.semaphore ?? schedulerSemaphore();
  return sem.run(async (): Promise<{ result: T; account: AccountRecord }> => {
    for (const account of cands.slice(0, maxTries)) {
      try {
        let result = (await fn(account)) as T;
        markSuccess(pool, account);
        if (result && typeof result === "object" && !Array.isArray(result)) {
          result = {
            ...(result as Record<string, unknown>),
            account_id: account.id,
            account_label: account.label ?? account.id,
            tried_accounts: tried.map((t) => t.label),
          } as T;
        }
        return { result, account };
      } catch (e) {
        lastErr = e;
        const cls = classifyQuota(e instanceof Error ? e.message : String(e));
        if (cls) {
          tried.push(markCooldown(pool, account, cls));
          continue;
        }
        markFailure(pool, account);
        tried.push({
          id: account.id,
          label: account.label ?? account.id,
          error: (e instanceof Error ? e.message : String(e)).slice(0, 200),
        });
        if (opts.pinnedId) throw e;
      }
    }
    const quotaTried = tried.filter(
      (t): t is CooldownMark => "quota_kind" in t,
    );
    if (quotaTried.length > 0 && quotaTried.length === tried.length) {
      const soon = quotaTried.reduce((a, b) =>
        a.cooldown_until <= b.cooldown_until ? a : b,
      );
      const names = quotaTried.map((t) => t.label).join("、");
      throw new QuotaExhausted({
        code: "quota_exhausted",
        scope,
        message:
          `${soon.quota_label}：已自动切换 ${quotaTried.length} 个账号（${names}）` +
          `均额度不足，已标记冷却。最早恢复：${soon.label}，` +
          `${fmtUntil(soon.cooldown_until)}（约 ${fmtLeft(soon.cooldown_left_s)}后）。` +
          `可换 Agnes 通道或等额度恢复`,
        tried,
        soonest: soon,
      });
    }
    if (lastErr !== null) throw lastErr;
    throw new Error("生成失败");
  });
}
