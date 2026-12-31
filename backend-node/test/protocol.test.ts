/**
 * 协议内核 TS 移植离线测试：mock transport，不联网。
 * 断言对照 shell/tests/test_scheduler.py、test_protocol_extras.py、
 * test_protocol_media.py、test_openai_api.py 的关键用例。
 * 运行：npm run test:protocol（tsx --test）
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  CandBag,
  ChunkAssembler,
  GatewayCredsCache,
  LineBuffer,
  PbWriter,
  ProtocolFallback,
  QuotaExhausted,
  anthropicMessageBody,
  anthropicSseFrames,
  anthropicTurns,
  appendUploadedManifest,
  approvalDecideRequest,
  assertPublicHttpUrl,
  buildMediaPrompt,
  buildPrompt,
  buildServiceRequest,
  candidates,
  chatCompletionBody,
  chatCompletionSseFrames,
  chatStreamBody,
  chatTurns,
  chunkServiceRequest,
  classifyActivity,
  classifyProtocolError,
  classifyQuota,
  clampN,
  collectMediaCandidates,
  collectMediaFromText,
  contentText,
  cookieHeader,
  cooldownSeconds,
  decodeVideoDataUrl,
  detectMediaQuotaExhausted,
  downloadHeaders,
  durationKwarg,
  extractDaemonPayloadBytes,
  extractImageUrls,
  extractMediaFromHistory,
  extractSessionId,
  fetchGatewayCreds,
  fileDataUrl,
  fileRefItem,
  filterUploaded,
  fmtLeft,
  historyLatestSeq,
  imagesResponseBody,
  inlineImageItem,
  isApprovalActivity,
  isSubagentEvent,
  isTerminalToolEvent,
  looksLikeRefusal,
  markCooldown,
  mergeDeltaText,
  messageDoneHasPendingWork,
  modelsListBody,
  normalizeDaemonRelPath,
  normalizeTools,
  openaiErrorBody,
  anthropicErrorBody,
  parseDataUrl,
  parseEventLine,
  parseMultipart,
  parsePendingApprovals,
  parseServiceResponse,
  parseSessionThreadUrl,
  parseSse,
  parseToolCalls,
  parseVideoTasks,
  planAttachmentItems,
  proxyKind,
  proxyUrl,
  resetRoundRobinForTest,
  resolveModel,
  resolveNoiseWsUrl,
  responsesBody,
  responsesSseFrames,
  responsesTurns,
  runWithFallback,
  serializeVideoTasks,
  serviceForPath,
  sessionThreadUrl,
  sizeKwarg,
  stripMediaPlaceholders,
  stripWidgetPlaceholders,
  videoObject,
  videoTaskFromKernelResult,
  type AccountPool,
  type AccountRecord,
  type JsonTransport,
  type MediaCandidate,
} from "../src/protocol/index.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(32).fill(0)]);
const MP4 = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  ...new Array(32).fill(0),
]);
const GRANT_URL =
  "https://vm.metaaivm.com/media/raw/workspace/rain.png?media_grant=abc.def";
const kinds = (cands: MediaCandidate[]): [string, string, string][] =>
  cands.map((c) => [c.kind, c.sourceType, c.value]);

class FakePool implements AccountPool {
  accts: AccountRecord[];
  constructor(accts: AccountRecord[]) {
    this.accts = accts.map((a) => ({ ...a }));
  }
  listAccounts(): AccountRecord[] {
    return this.accts.map((a) => ({ ...a }));
  }
  updateAccount(id: string, patch: Partial<AccountRecord>): void {
    const a = this.accts.find((x) => x.id === id);
    if (!a) throw new Error(id);
    Object.assign(a, patch);
  }
}
const acct = (i: number, extra: Partial<AccountRecord> = {}): AccountRecord => ({
  id: `a${i}`,
  label: `号${i}`,
  enabled: true,
  ok: true,
  ...extra,
});

// ---------- scheduler：额度分类 / 冷却 / 换号（test_scheduler.py） ----------

describe("classifyQuota", () => {
  test("中文视频周额度", () => {
    const c = classifyQuota("这次也没生成出来：还是视频生成额度限制，近 7 天的额度已达上限");
    assert.equal(c?.kind, "video_weekly");
    assert.equal(c?.scope, "video");
  });
  test("英文与地区与无额度", () => {
    assert.equal(classifyQuota("reached your weekly video limit")?.kind, "video_weekly");
    assert.equal(classifyQuota("not available in your region")?.kind, "region");
    assert.equal(classifyQuota("生成好了"), null);
    assert.equal(classifyQuota("网络超时"), null);
  });
  test("图片/日额度/通用", () => {
    assert.equal(classifyQuota("图片生成额度已达上限")?.kind, "image_limit");
    assert.equal(classifyQuota("视频今日额度已用完")?.kind, "video_daily");
    assert.equal(classifyQuota("生成额度已达上限限制")?.kind, "limit");
  });
});

describe("cooldown", () => {
  test("指数退让与封顶", () => {
    assert.equal(cooldownSeconds("video_limit", 1), 3600);
    assert.equal(cooldownSeconds("video_limit", 2), 7200);
    assert.equal(cooldownSeconds("video_limit", 9), 86400);
    assert.equal(cooldownSeconds("video_weekly", 9), 7 * 86400);
    assert.equal(fmtLeft(90061), "1 天 1 小时");
    assert.equal(fmtLeft(3661), "1 小时 1 分");
    assert.equal(fmtLeft(30), "30 秒");
  });
  test("周额度冷却到重置时间", () => {
    const pool = new FakePool([acct(1, { quota: { weekly_reset_at: 9999999999 } })]);
    const info = markCooldown(
      pool,
      pool.accts[0] as AccountRecord,
      classifyQuota("视频周额度已用完") as NonNullable<ReturnType<typeof classifyQuota>>,
      1000,
    );
    assert.equal(info.cooldown_until, 9999999999);
    assert.equal(pool.accts[0]?.video_quota_streak, 1);
  });
});

describe("runWithFallback", () => {
  test("额度失败自动换号", async () => {
    resetRoundRobinForTest();
    const pool = new FakePool([acct(1), acct(2)]);
    const calls: string[] = [];
    const { result, account } = await runWithFallback(pool, "video", async (a) => {
      calls.push(a.id);
      if (a.id === "a1") throw new Error("视频生成额度限制，近 7 天的额度已达上限");
      return { url: "/media/x.mp4" };
    });
    assert.equal(account.id, "a2");
    assert.deepEqual(calls, ["a1", "a2"]);
    assert.equal((result as { account_label?: string }).account_label, "号2");
    assert.ok((pool.accts[0]?.video_cooldown_until ?? 0) > 0);
    assert.equal(pool.accts[1]?.gen_ok, 1);
  });
  test("全部额度失败结构化", async () => {
    resetRoundRobinForTest();
    const pool = new FakePool([acct(1), acct(2)]);
    await assert.rejects(
      runWithFallback(pool, "video", async () => {
        throw new Error("视频周额度已用完");
      }),
      (e: unknown) => {
        assert.ok(e instanceof QuotaExhausted);
        assert.equal(e.detail.code, "quota_exhausted");
        assert.equal(e.detail.tried.length, 2);
        assert.match(e.detail.message, /最早恢复/);
        assert.match(e.detail.message, /API 渠道/);
        return true;
      },
    );
  });
  test("全部冷却中", async () => {
    const pool = new FakePool([
      acct(1, {
        video_cooldown_until: Math.floor(Date.now() / 1000) + 3600,
        video_cooldown_reason: "视频周额度已用完",
      }),
    ]);
    await assert.rejects(
      runWithFallback(pool, "video", async () => ({ url: "x" })),
      (e: unknown) =>
        e instanceof QuotaExhausted && e.detail.code === "all_cooling",
    );
  });
  test("视频冷却不挡生图", async () => {
    const pool = new FakePool([
      acct(1, { video_cooldown_until: Math.floor(Date.now() / 1000) + 3600 }),
    ]);
    const { account } = await runWithFallback(pool, "image", async () => ({
      url: "/media/i.png",
    }));
    assert.equal(account.id, "a1");
  });
  test("pinned 不换号但标记冷却", async () => {
    const pool = new FakePool([acct(1), acct(2)]);
    await assert.rejects(
      runWithFallback(
        pool,
        "video",
        async () => {
          throw new Error("视频周额度已用完");
        },
        { pinnedId: "a1" },
      ),
      QuotaExhausted,
    );
    assert.ok((pool.accts[0]?.video_cooldown_until ?? 0) > 0);
    assert.equal(pool.accts[1]?.video_cooldown_until, undefined);
  });
  test("100 号排序跳过冷却", () => {
    resetRoundRobinForTest();
    const now = Date.now() / 1000;
    const accts = Array.from({ length: 100 }, (_, i) =>
      acct(i, { quota: { weekly_used_pct: i % 100 }, last_used: now - i }),
    );
    (accts[0] as AccountRecord).video_cooldown_until = Math.floor(now) + 3600;
    const cands = candidates(accts, "video", now);
    assert.equal(cands.length, 99);
    assert.ok(!cands.some((a) => a.id === "a0"));
    assert.ok((cands[0]?.quota?.weekly_used_pct ?? 99) <= 2);
  });
});

// ---------- errors / activity / 审批（test_protocol_extras.py） ----------

describe("protocol extras", () => {
  test("service 路由：审批走 sentinel", () => {
    assert.equal(serviceForPath("/approvals"), 1);
    assert.equal(serviceForPath("/approvals/x/decide"), 1);
    assert.equal(serviceForPath("/chat/stream"), 0);
    assert.equal(serviceForPath("/chat/history?limit=5"), 0);
  });
  test("activity 分类", () => {
    assert.equal(classifyActivity("idle"), "idle");
    assert.equal(classifyActivity("waiting_for_user"), "idle");
    assert.equal(classifyActivity("thinking"), "waiting");
    assert.equal(classifyActivity("running_tool"), "waiting");
    assert.equal(classifyActivity("composing"), "active");
    assert.ok(isApprovalActivity("permission_required"));
    assert.ok(isSubagentEvent({ stream_lane: "subagent" }));
    assert.ok(isTerminalToolEvent("tool_result"));
  });
  test("审批解析与决定", () => {
    const items = parsePendingApprovals({
      data: {
        pending: [
          {
            approval_id: "a1",
            title: "访问外网",
            command: "curl x",
            session_id: "s1",
            options: ["allow_once", "deny_once"],
            expected_message_revision: 3,
          },
          { approval_id: "a2", status: "approved", title: "旧的" },
        ],
      },
    });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.approvalId, "a1");
    const { path, body } = approvalDecideRequest("a1", "allow", {
      expectedMessageRevision: 3,
    });
    assert.equal(path, "/approvals/a1/decide");
    assert.equal(body.decision, "allow_once");
    assert.equal(body.expected_message_revision, 3);
    assert.equal(
      approvalDecideRequest("a1", "allow_always").body.always_scope,
      "destination_domain",
    );
    assert.throws(() => approvalDecideRequest("../etc", "allow"));
    assert.throws(() => approvalDecideRequest("a1", "maybe"));
  });
  test("错误分类", () => {
    assert.equal(classifyProtocolError("HTTP 401"), "auth");
    assert.equal(classifyProtocolError("session not found"), "session_not_found");
    assert.equal(classifyProtocolError("VM 暂未分配"), "startup_not_ready");
    assert.equal(classifyProtocolError("connection closed"), "transport");
    assert.equal(classifyProtocolError("HTTP 400 bad request"), "http_rejected");
  });
  test("文本与 session 辅助", () => {
    assert.equal(mergeDeltaText("你好世", "世界"), "你好世界");
    assert.equal(mergeDeltaText("你好", "你好"), "你好");
    assert.equal(stripWidgetPlaceholders("好了[[hatch_widget:widget-1]]"), "好了");
    assert.equal(extractSessionId({ result: { session_id: "abc123" } }), "abc123");
    assert.equal(parseSessionThreadUrl(sessionThreadUrl("abc12345")), "abc12345");
    assert.equal(historyLatestSeq({ messages: [{ seq: 1 }, { seq: 5 }, { seq: 3 }] }), 5);
  });
});

// ---------- transport / wire ----------

describe("transport", () => {
  test("cookie 与 proxy 构造", () => {
    assert.equal(cookieHeader({ cookies: { a: "1", b: "2" } }), "a=1; b=2");
    assert.equal(
      proxyUrl({
        proxy: { server: "socks5://1.2.3.4:1080", username: "u@x", password: "p:ss" },
      }),
      "socks5://u%40x:p%3Ass@1.2.3.4:1080",
    );
    assert.equal(proxyUrl({ proxy: "http://5.6.7.8:8080" }), "http://5.6.7.8:8080");
    assert.equal(proxyUrl({}), "");
    assert.equal(proxyKind("socks5h://h:1080"), "socks5");
    assert.equal(proxyKind(""), "none");
  });
  test("Noise WS URL 归一与非官方域回退", () => {
    assert.equal(
      resolveNoiseWsUrl("https://vm-1.metaaivm.com/some/path?x=1"),
      "wss://vm-1.metaaivm.com/v1/noise",
    );
    assert.equal(
      resolveNoiseWsUrl("https://evil.example.com"),
      "wss://hatch.metaaivm.com/v1/noise",
    );
    assert.equal(resolveNoiseWsUrl(""), "wss://hatch.metaaivm.com/v1/noise");
  });
  test("SSRF 守卫与 cookie 策略", () => {
    assert.throws(() => assertPublicHttpUrl("http://127.0.0.1/x.png"), /内网/);
    assert.throws(() => assertPublicHttpUrl("http://192.168.1.1/x.png"), /内网/);
    assert.throws(() => assertPublicHttpUrl("http://localhost/x.png"), /内网/);
    assert.throws(() => assertPublicHttpUrl("file:///etc/passwd"));
    assert.equal(assertPublicHttpUrl("https://cdn.example.com/a.png").hostname, "cdn.example.com");
    // media_grant 直链不带 cookie；第一方无 grant 带 cookie；第三方不带
    assert.equal(downloadHeaders(GRANT_URL, "c=1").Cookie, undefined);
    assert.equal(
      downloadHeaders("https://muse.ai/media/a.png", "c=1").Cookie,
      "c=1",
    );
    assert.equal(downloadHeaders("https://example.com/a.png", "c=1").Cookie, undefined);
  });
});

function mockTransport(
  handler: (url: string, body: Record<string, unknown>) => { status: number; body: unknown },
): { transport: JsonTransport; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    transport: {
      async postJson(url, _headers, body) {
        calls.push(url);
        return handler(url, body);
      },
    },
  };
}

describe("gateway creds（mock transport）", () => {
  test("wake+lease+token+notary 全链", async () => {
    const { transport, calls } = mockTransport((url) => {
      if (url.endsWith("/api/hatch/vm/wake")) return { status: 200, body: { ok: true } };
      if (url.endsWith("/api/hatch/lease-vm")) {
        return {
          status: 200,
          body: {
            status: "assigned",
            gatewayUrl: "https://vm-1.metaaivm.com",
            vmId: "vm-1",
            vmName: "vm-1",
          },
        };
      }
      if (url.endsWith("/api/hatch/token")) return { status: 200, body: { token: "tok" } };
      if (url.endsWith("/api/hatch/noise-notary-token")) {
        return { status: 200, body: { notaryToken: "notary-1" } };
      }
      return { status: 404, body: {} };
    });
    const creds = await fetchGatewayCreds("c=1", transport, { sleep: () => undefined });
    assert.equal(creds.vmId, "vm-1");
    const ws = creds.wsUrl("req-1");
    assert.ok(ws.startsWith("wss://vm-1.metaaivm.com/v1/noise?"));
    assert.match(ws, /vm_id=vm-1/);
    assert.match(ws, /notary_token=notary-1/);
    assert.match(ws, /request_id=req-1/);
    assert.equal(calls.length, 4);
  });
  test("delegation notary 回退网页端", async () => {
    const { transport } = mockTransport((url) => {
      if (url.endsWith("/lease-vm")) {
        return {
          status: 200,
          body: { status: "assigned", gatewayUrl: "https://vm.metaaivm.com", vmId: "v" },
        };
      }
      if (url.endsWith("/token")) {
        return { status: 200, body: { token: "t", notary_token: "delegation.xyz" } };
      }
      return { status: 200, body: {} };
    });
    await assert.rejects(
      fetchGatewayCreds("c=1", transport, { sleep: () => undefined }),
      ProtocolFallback,
    );
  });
  test("401 抛 NeedsAuth，VM 异常抛 ProtocolFallback", async () => {
    const auth = mockTransport(() => ({ status: 401, body: {} }));
    await assert.rejects(
      fetchGatewayCreds("c=1", auth.transport, { sleep: () => undefined }),
      /登录已过期/,
    );
    const banned = mockTransport((url) =>
      url.endsWith("/lease-vm")
        ? { status: 200, body: { status: "banned" } }
        : { status: 200, body: {} },
    );
    await assert.rejects(
      fetchGatewayCreds("c=1", banned.transport, { sleep: () => undefined }),
      /VM 状态异常/,
    );
  });
  test("凭据缓存 TTL 与失效", async () => {
    let leases = 0;
    const { transport } = mockTransport((url) => {
      if (url.endsWith("/lease-vm")) {
        leases++;
        return {
          status: 200,
          body: { status: "assigned", gatewayUrl: "https://vm.metaaivm.com", vmId: "v" },
        };
      }
      if (url.endsWith("/token")) return { status: 200, body: { token: "t" } };
      return { status: 200, body: {} };
    });
    const cache = new GatewayCredsCache();
    const a = await cache.get("c=1", transport, { nowSeconds: 1000 });
    const b = await cache.get("c=1", transport, { nowSeconds: 1100 });
    assert.equal(a, b);
    assert.equal(leases, 1);
    await cache.get("c=1", transport, { nowSeconds: 1000 + 241 });
    assert.equal(leases, 2);
    cache.invalidate("c=1");
    await cache.get("c=1", transport, { nowSeconds: 2000 });
    assert.equal(leases, 3);
  });
});

describe("wire 帧", () => {
  test("service request + chunk 重组（乱序）", () => {
    const req = buildServiceRequest(2, 0, "POST", "/chat/stream", new TextEncoder().encode("{}"));
    const chunks = chunkServiceRequest(req, 42n, 10);
    assert.ok(chunks.length > 1);
    const asm = new ChunkAssembler();
    let whole: Uint8Array | null = null;
    for (const c of [...chunks].reverse()) {
      whole = asm.feedPlainFrame(c) ?? whole;
    }
    assert.deepEqual(whole, req);
  });
  test("service 响应解析 response/reset", () => {
    const rf = new PbWriter()
      .uint(1, 201)
      .bytes(3, new TextEncoder().encode("hello"))
      .bool(4, true)
      .finish();
    const sf = new PbWriter().uint(1, 7).bytes(3, rf).finish();
    const whole = new PbWriter().bytes(1, sf).finish();
    const ev = parseServiceResponse(whole);
    assert.equal(ev?.kind, "response");
    assert.equal(ev?.streamId, 7);
    assert.equal(ev?.status, 201);
    assert.equal(new TextDecoder().decode(ev?.body), "hello");
    assert.equal(ev?.endBody, true);

    const rst = new PbWriter().uint(1, 3).string(2, "boom").finish();
    const sf2 = new PbWriter().uint(1, 9).bytes(5, rst).finish();
    const ev2 = parseServiceResponse(new PbWriter().bytes(1, sf2).finish());
    assert.equal(ev2?.kind, "reset");
    assert.equal(ev2?.code, 3);
    assert.equal(ev2?.reason, "boom");
  });
  test("chat body items 在 text 前", () => {
    const { body, nodeId } = chatStreamBody("hi", {
      sessionId: "s",
      nodeId: "n",
      items: [inlineImageItem("image/png", PNG, "r.png")],
    });
    const d = JSON.parse(new TextDecoder().decode(body)) as {
      items: { type: string }[];
      node_id: string;
    };
    assert.deepEqual(d.items.map((i) => i.type), ["image", "text"]);
    assert.equal(nodeId, "n");
  });
});

// ---------- SSE / 事件解析 ----------

describe("sse 与事件", () => {
  test("parseEventLine delta/done/tool", () => {
    const delta = parseEventLine(
      JSON.stringify({ event: "delta.text_append", payload: { text: "你好" } }),
    );
    assert.equal(delta?.textDelta, "你好");
    assert.equal(delta?.done, false);
    const done = parseEventLine(
      `data: ${JSON.stringify({ event: "delta.message_done", payload: { display_text: "全文" } })}`,
    );
    assert.equal(done?.done, true);
    assert.equal(done?.textDelta, "全文");
    const tool = parseEventLine(
      JSON.stringify({
        event: "agent.status",
        payload: { activity_code: "running_tool", tool_name: "gen" },
      }),
    );
    assert.equal(tool?.tool?.name, "gen");
    assert.equal(parseEventLine("not json"), null);
    assert.equal(parseEventLine(""), null);
  });
  test("LineBuffer 粘包/半包", () => {
    const lb = new LineBuffer();
    const enc = new TextEncoder();
    assert.deepEqual(lb.feed(enc.encode('{"a":1}\n{"b":')), ['{"a":1}']);
    assert.deepEqual(lb.feed(enc.encode("2}\n")), ['{"b":2}']);
    assert.deepEqual(lb.feed(enc.encode('{"c":3}')), ['{"c":3}']);
  });
  test("SSE 格式化与解析往返", () => {
    const frames = chatCompletionSseFrames({
      model: "muse-spark",
      content: "你好世界",
      calls: [],
      id: "chatcmpl-x",
      created: 1,
    });
    const parsed = parseSse(frames.join(""));
    assert.equal(parsed[parsed.length - 1]?.data, "[DONE]");
    const first = parsed[0]?.data as { choices: { delta: { role?: string } }[] };
    assert.equal(first.choices[0]?.delta.role, "assistant");
  });
});

// ---------- 媒体（test_protocol_media.py） ----------

describe("media 文本形态", () => {
  test("markdown daemon", () => {
    assert.deepEqual(kinds(collectMediaFromText("好了 ![cat](/fs/raw/workspace/cat.png)")), [
      ["image", "daemon", "workspace/cat.png"],
    ]);
  });
  test("方括号标签", () => {
    const c = collectMediaFromText("[video: video/mp4 workspace/out/clip.mp4]");
    assert.deepEqual(kinds(c), [["video", "daemon", "workspace/out/clip.mp4"]]);
    assert.equal(c[0]?.mimeType, "video/mp4");
  });
  test("方括号 http 与 hex16", () => {
    const c = collectMediaFromText(`[image: image/png ${GRANT_URL}] [0123456789abcdef.png]`);
    assert.ok(kinds(c).some((k) => k[0] === "image" && k[1] === "http" && k[2] === GRANT_URL));
    assert.ok(
      kinds(c).some((k) => k[0] === "image" && k[1] === "daemon" && k[2] === "0123456789abcdef.png"),
    );
  });
  test("裸路径与上传回显排除", () => {
    assert.deepEqual(
      kinds(collectMediaFromText("成品 workspace/out/a.mp4 参考 workspace/user/files/ref_0_x.png")),
      [["video", "daemon", "workspace/out/a.mp4"]],
    );
  });
  test("占位清理", () => {
    const t = stripMediaPlaceholders("生成好了 ![x](sandbox://workspace/a.png) 请查收");
    assert.ok(!t.includes("sandbox"));
    assert.match(t, /生成好了/);
  });
});

describe("media 结构化形态", () => {
  test("variants path fallback 合并", () => {
    const c = collectMediaCandidates({
      event: "delta.message_done",
      payload: {
        media: [{ type: "image", path: "workspace/rain.png", variants: { original: GRANT_URL } }],
      },
    });
    assert.equal(c.length, 1);
    assert.equal(c[0]?.sourceType, "daemon");
    assert.equal(c[0]?.fallbackUrl, GRANT_URL);
  });
  test("variants only http", () => {
    const c = collectMediaCandidates({
      payload: {
        attachments: [
          { type: "video", variants: { original: "https://cdn.example.com/v.mp4?media_grant=xyz" } },
        ],
      },
    });
    assert.equal(c[0]?.sourceType, "http");
    assert.equal(c[0]?.kind, "video");
  });
  test("tool metadata media_paths / file_paths", () => {
    const ev = {
      payload: {
        content: [
          {
            type: "tool_call",
            result: {
              metadata: {
                output: JSON.stringify({ media_type: "video", media_paths: ["workspace/v.mp4"] }),
              },
            },
          },
        ],
      },
    };
    assert.deepEqual(kinds(collectMediaCandidates(ev)), [["video", "daemon", "workspace/v.mp4"]]);
    const ev2 = {
      payload: {
        content: [
          {
            type: "tool_call",
            result: {
              metadata: { file_type: "image", file_paths: ["/home/hatch/workspace/pic.jpg"] },
            },
          },
        ],
      },
    };
    assert.deepEqual(kinds(collectMediaCandidates(ev2)), [["image", "daemon", "workspace/pic.jpg"]]);
  });
  test("data_base64 与 image_url 对象", () => {
    const b64 = Buffer.from(PNG).toString("base64");
    const c = collectMediaCandidates({
      payload: {
        images: [
          { type: "image", mime_type: "image/png", data_base64: b64 },
          { type: "image_url", image_url: { url: "/fs/raw/workspace/out.jpg" } },
        ],
      },
    });
    assert.equal(c[0]?.sourceType, "data");
    assert.ok(c[0]?.value.startsWith("data:image/png;base64,"));
    assert.deepEqual(kinds(c)[1], ["image", "daemon", "workspace/out.jpg"]);
  });
  test("media_grant 直链归一 daemon、普通链接忽略", () => {
    const c = collectMediaCandidates({
      payload: {
        resources: [
          { type: "file", url: GRANT_URL },
          { type: "link", url: "https://example.com/page" },
        ],
      },
    });
    assert.deepEqual(kinds(c), [["image", "daemon", "workspace/rain.png"]]);
    assert.equal(c[0]?.fallbackUrl, GRANT_URL);
  });
  test("user 回显跳过与上传过滤", () => {
    const ev = {
      payload: {
        messages: [
          { role: "user", content: [{ type: "image", path: "workspace/user/files/r.png" }] },
          {
            role: "assistant",
            content: [
              { type: "image", path: "workspace/user/files/r.png" },
              { type: "image", path: "workspace/new.png" },
            ],
          },
        ],
      },
    };
    const c = filterUploaded(collectMediaCandidates(ev), ["workspace/user/files/r.png"]);
    assert.deepEqual(kinds(c), [["image", "daemon", "workspace/new.png"]]);
  });
  test("display_text 扫描", () => {
    const c = collectMediaCandidates({
      event: "message.assistant",
      payload: { display_text: "![v](/media/raw/workspace/v.mp4)" },
    });
    assert.deepEqual(kinds(c), [["video", "daemon", "workspace/v.mp4"]]);
  });
});

describe("media history 与辅助", () => {
  const HIST = {
    chat_events: [
      { event: "message.user", node_id: "old", payload: { display_text: "旧" } },
      { event: "message.assistant", payload: { display_text: "![o](/fs/raw/workspace/old.png)" } },
      { event: "message.user", payload: { node_id: "node-1" } },
      {
        event: "delta.presentation",
        payload: { media: [{ type: "video", path: "workspace/clip.mp4" }] },
      },
      { event: "message.user", node_id: "next", payload: {} },
      { event: "message.assistant", payload: { display_text: "![n](/fs/raw/workspace/next.png)" } },
    ],
  };
  test("本轮窗口按 node_id", () => {
    assert.deepEqual(kinds(extractMediaFromHistory(HIST, "node-1")), [
      ["video", "daemon", "workspace/clip.mp4"],
    ]);
  });
  test("不匹配不回退 / fallback_latest", () => {
    assert.deepEqual(extractMediaFromHistory(HIST, "nope"), []);
    assert.deepEqual(kinds(extractMediaFromHistory(HIST, "nope", true)), [
      ["image", "daemon", "workspace/next.png"],
    ]);
  });
  test("路径归一", () => {
    assert.equal(normalizeDaemonRelPath("sandbox://workspace/a/b.png?x=1"), "workspace/a/b.png");
    assert.equal(
      normalizeDaemonRelPath("https://h/fs/raw/workspace/a.png?media_grant=z"),
      "workspace/a.png",
    );
    assert.equal(normalizeDaemonRelPath("workspace/../etc/passwd"), null);
    assert.equal(normalizeDaemonRelPath(""), null);
  });
  test("pending 与额度", () => {
    assert.ok(messageDoneHasPendingWork({ stop_reason: "tool_use" }));
    assert.ok(messageDoneHasPendingWork({ placeholders: [{ resolved: false }] }));
    assert.equal(messageDoneHasPendingWork({ stop_reason: "end_turn" }), false);
    assert.equal(detectMediaQuotaExhausted("video_weekly_budget_exhausted"), "视频周额度已用完");
    assert.equal(detectMediaQuotaExhausted("生成好了"), null);
  });
  test("prompt 与附件清单", () => {
    const p = buildMediaPrompt("video", "一只猫跑", {
      hasRefs: true,
      aspectRatio: "9:16",
      duration: 10,
    });
    assert.match(p, /第一张作为起始帧/);
    assert.match(p, /内置通道/);
    assert.match(p, /9:16/);
    assert.match(p, /时长严格为 10 秒/);
    const p2 = appendUploadedManifest(p, [
      fileRefItem("image/png", "workspace/user/files/r.png", "r.png"),
    ]);
    assert.match(p2, /\[已上传至工作区的参考附件\]/);
    assert.match(p2, /workspace\/user\/files\/r\.png/);
    const img = buildMediaPrompt("image", "一只猫", { size: "1024x1024" });
    assert.match(img, /全新文生图创作/);
    assert.match(img, /尺寸\/比例：1024x1024/);
  });
  test("data URL 与 daemon 载荷", () => {
    const parsed = parseDataUrl(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
    assert.equal(parsed?.mime, "image/png");
    assert.deepEqual(parsed?.data, PNG);
    assert.deepEqual(extractDaemonPayloadBytes(PNG, 1024), { data: PNG, mime: "image/png" });
    const wrapped = new TextEncoder().encode(
      JSON.stringify({
        result: { mime_type: "video/mp4", data_base64: Buffer.from(MP4).toString("base64") },
      }),
    );
    assert.deepEqual(extractDaemonPayloadBytes(wrapped, 1024), {
      data: MP4,
      mime: "video/mp4",
    });
    assert.equal(extractDaemonPayloadBytes(PNG, 4), null);
  });
  test("附件分流：小图内联、大文件 file_ref", () => {
    const plan = planAttachmentItems([
      { mime: "image/png", data: PNG, filename: "a.png" },
      { mime: "video/mp4", data: MP4, filename: "b.mp4" },
    ]);
    assert.equal(plan[0]?.needsUpload, false);
    assert.equal(plan[0]?.item.type, "image");
    assert.equal(plan[1]?.needsUpload, true);
    assert.equal(plan[1]?.item.type, "file_ref");
    const bag = new CandBag();
    bag.addDaemon("workspace/x.png");
    bag.addDaemon("/fs/raw/workspace/x.png", null, null, null, GRANT_URL);
    assert.equal(bag.items.length, 1);
    assert.equal(bag.items[0]?.fallbackUrl, GRANT_URL);
  });
});

// ---------- /v1 格式化（test_openai_api.py 关键断言） ----------

describe("openai 兼容层", () => {
  test("模型别名与列表", () => {
    assert.equal(resolveModel("gpt-4o"), "muse-spark");
    assert.equal(resolveModel("dall-e-3"), "muse-image");
    assert.equal(resolveModel("sora-2"), "muse-video");
    assert.equal(resolveModel(""), "muse-spark");
    assert.equal(resolveModel("muse-image-2.0"), "muse-image");
    const list = modelsListBody() as { object: string; data: { id: string }[] };
    assert.equal(list.object, "list");
    assert.ok(list.data.some((m) => m.id === "muse-spark"));
  });
  test("错误体形状", () => {
    assert.deepEqual(openaiErrorBody(401, "bad key", "invalid_request_error", "invalid_api_key"), {
      error: { message: "bad key", type: "invalid_request_error", param: null, code: "invalid_api_key" },
    });
    assert.deepEqual(anthropicErrorBody(429, "slow"), {
      type: "error",
      error: { type: "rate_limit_error", message: "slow" },
    });
  });
  test("content 拍平", () => {
    assert.equal(contentText("hi"), "hi");
    assert.equal(
      contentText([
        { type: "text", text: "a" },
        { type: "image_url", image_url: { url: "http://x/y.png" } },
      ]),
      "a\n[图片: http://x/y.png]",
    );
    assert.equal(contentText(null), "");
  });
  test("chat turns 与单轮 prompt 不加脚手架", () => {
    const parsed = chatTurns([
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
    ]);
    assert.ok(parsed);
    assert.equal(buildPrompt(parsed.system, parsed.turns, []), "你是助手\n\n你好");
    const multi = chatTurns([
      { role: "user", content: "问题" },
      { role: "assistant", content: "回答" },
      { role: "user", content: "追问" },
    ]);
    assert.ok(multi);
    const prompt = buildPrompt(multi.system, multi.turns, []);
    assert.match(prompt, /\[用户\]\n问题/);
    assert.match(prompt, /\[助手\]\n回答/);
    assert.equal(chatTurns([]), null);
    assert.equal(chatTurns([{ role: "system", content: "x" }]), null);
  });
  test("工具注入与解析：代码块/XML/函数式/拒绝", () => {
    const tools = normalizeTools(
      [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "查天气",
            parameters: { type: "object" },
          },
        },
      ],
      "chat",
    );
    const prompt = buildPrompt("", [{ role: "user", text: "北京天气" }], tools, "auto");
    assert.match(prompt, /客户端函数调用协议/);
    assert.ok(prompt.indexOf("客户端函数调用协议") > prompt.indexOf("北京天气"));

    const fence = parseToolCalls(
      '```json\n{"tool_calls": [{"name": "get_weather", "arguments": {"city": "北京"}}]}\n```',
      tools,
    );
    assert.equal(fence.calls[0]?.name, "get_weather");
    assert.deepEqual(fence.calls[0]?.arguments_obj, { city: "北京" });
    assert.equal(fence.content, "");

    const xml = parseToolCalls(
      '<function_calls><invoke name="get_weather"><parameter name="city">上海</parameter></invoke></function_calls>',
      tools,
    );
    assert.deepEqual(xml.calls[0]?.arguments_obj, { city: "上海" });

    const syntax = parseToolCalls('get_weather(city="广州")', tools);
    assert.deepEqual(syntax.calls[0]?.arguments_obj, { city: "广州" });

    const unknown = parseToolCalls(
      '```json\n{"tool_calls": [{"name": "nope", "arguments": {}}]}\n```',
      tools,
    );
    assert.equal(unknown.calls.length, 0);
    assert.ok(looksLikeRefusal("我无法直接调用工具，也访问不了你的本地文件"));
    assert.equal(looksLikeRefusal("北京今天晴"), false);
  });
  test("chat completion 响应与 tool_calls finish", () => {
    const body = chatCompletionBody({
      model: "muse-spark",
      content: "",
      calls: [
        { id: "call_1", name: "get_weather", arguments_obj: { city: "北京" }, arguments: '{"city":"北京"}' },
      ],
      id: "chatcmpl-1",
      created: 1,
    }) as { choices: { message: { content: unknown; tool_calls?: unknown[] }; finish_reason: string }[] };
    assert.equal(body.choices[0]?.finish_reason, "tool_calls");
    assert.equal(body.choices[0]?.message.content, null);
    assert.equal(body.choices[0]?.message.tool_calls?.length, 1);
  });
  test("responses turns/body/流式帧", () => {
    const parsed = responsesTurns({ instructions: "sys", input: "你好" });
    assert.deepEqual(parsed?.turns, [{ role: "user", text: "你好" }]);
    const body = responsesBody({
      model: "muse-spark",
      content: "回复",
      calls: [],
      system: "sys",
      id: "resp_1",
      created: 1,
    }) as { object: string; output_text: string; status: string };
    assert.equal(body.object, "response");
    assert.equal(body.output_text, "回复");
    const frames = parseSse(
      responsesSseFrames({ model: "muse-spark", content: "回复", calls: [] }).join(""),
    );
    assert.equal(frames[0]?.event, "response.created");
    assert.equal(frames[frames.length - 1]?.event, "response.completed");
  });
  test("anthropic turns/body/流式帧", () => {
    const parsed = anthropicTurns({
      system: "sys",
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "结果" }],
        },
      ],
    });
    assert.equal(parsed?.turns[0]?.role, "tool");
    assert.equal(parsed?.turns[0]?.text, "结果");
    const body = anthropicMessageBody({
      model: "muse-spark",
      content: "",
      calls: [{ id: "call_abc", name: "f", arguments_obj: {}, arguments: "{}" }],
      id: "msg_1",
    }) as { stop_reason: string; content: { type: string; id?: string }[] };
    assert.equal(body.stop_reason, "tool_use");
    assert.equal(body.content[0]?.id, "toolu_abc");
    const frames = parseSse(
      anthropicSseFrames({ model: "muse-spark", content: "你好", calls: [] }).join(""),
    );
    assert.equal(frames[0]?.event, "message_start");
    assert.equal(frames[frames.length - 1]?.event, "message_stop");
  });
  test("images 参数与响应", () => {
    assert.equal(clampN(10), 4);
    assert.equal(clampN(0), 1);
    assert.equal(clampN("x"), null);
    assert.deepEqual(sizeKwarg(" 1024x1024 "), { size: "1024x1024" });
    assert.deepEqual(sizeKwarg(""), {});
    assert.deepEqual(durationKwarg("10"), { duration: 10 });
    assert.deepEqual(durationKwarg("-1"), {});
    assert.deepEqual(
      extractImageUrls({ url: "u1", media: [{ url: "u1" }, { url: "u2" }] }),
      ["u1", "u2"],
    );
    assert.deepEqual(extractImageUrls("u"), ["u"]);
    assert.deepEqual(imagesResponseBody(["u"], 5), { created: 5, data: [{ url: "u" }] });
  });
  test("videos 任务对象与落盘序列化", () => {
    const done = videoTaskFromKernelResult("https://cdn.example.com/v.mp4", {
      model: "muse-video",
      seconds: 10,
      size: "1280x720",
      accountId: "a1",
    });
    assert.equal(done?.status, "completed");
    assert.equal(done?.progress, 100);
    assert.ok(done?.id.startsWith("video_"));
    const pending = videoTaskFromKernelResult("task-123", { model: "muse-video" });
    assert.equal(pending?.id, "task-123");
    assert.equal(pending?.status, "in_progress");
    assert.equal(videoTaskFromKernelResult("", { model: "muse-video" }), null);
    const obj = videoObject({ ...(pending as NonNullable<typeof pending>), error: "失败" });
    assert.deepEqual(obj.error, { message: "失败", code: "video_failed" });

    const big = `data:video/mp4;base64,${"A".repeat(1_000_001)}`;
    const json = serializeVideoTasks([
      {
        id: "video_big",
        model: "muse-video",
        status: "completed",
        progress: 100,
        created_at: 1,
        url: big,
      },
    ]);
    assert.ok(!json.includes("AAAA"));
    const restored = parseVideoTasks(json);
    assert.equal(restored.get("video_big")?.url, null);
    assert.equal(parseVideoTasks("not json").size, 0);

    const decoded = decodeVideoDataUrl(
      `data:video/mp4;base64,${Buffer.from(MP4).toString("base64")}`,
    );
    assert.equal(decoded?.mime, "video/mp4");
    assert.deepEqual(decoded?.data, MP4);
  });
  test("multipart 解析与文件转 data URL", () => {
    const boundary = "----testboundary";
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n一只猫\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="ref.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      Buffer.from(PNG),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const parsed = parseMultipart(`multipart/form-data; boundary=${boundary}`, body);
    assert.equal(parsed?.fields.prompt, "一只猫");
    assert.equal(parsed?.files.length, 1);
    assert.equal(parsed?.files[0]?.filename, "ref.png");
    assert.deepEqual(parsed?.files[0]?.data, PNG);
    assert.equal(parseMultipart("multipart/form-data", body), null);
    const url = fileDataUrl("ref.bin", "application/octet-stream", PNG);
    assert.ok(url.startsWith("data:image/png;base64,"));
  });
});
