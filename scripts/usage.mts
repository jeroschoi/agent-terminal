// 시나리오: Claude 한도 감시. 격리 데몬(AT_PORT/AT_DATA_DIR + AT_CLAUDE_JSON=<scratch>/claude.json)에서 돌린다. 모델 호출 없음.
//   1. hello 직후 claude.usage 가 오고, 기본 계정(account null)이 실려 있다(파일이 없으면 limits 빈 배열)
//   2. 기본 계정 파일에 cachedUsageUtilization 을 쓰면 limits[] 가 kind·percent·severity·resetsAt(ms)·model 로 바뀌어 방송된다
//   3. 같은 값을 다시 쓰면 방송이 없고, percent 를 바꾸면 다시 온다
//   4. limits[] 가 없는 옛 캐시는 five_hour/seven_day 로 session/weekly_all 을 만든다
//   5. accounts.create 한 계정의 .claude.json 도 감시된다(account 이름으로 실림) · accounts.remove 하면 빠진다
//   6. (AT_USAGE_URL + AT_CLAUDE_CREDENTIALS 를 데몬과 같이 줬을 때만) Stop hook → 데몬이 엔드포인트를 그 토큰으로 한 번 부르고, 받은 값이 낡은 파일 캐시를 대신한다 ·
//      60초 안의 두 번째 Stop 은 부르지 않는다 · 파일이 더 새 값으로 바뀌면 파일이 이긴다 (2026-10-07)
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { SecureClient, localCredentials, DATA_DIR, PORT, wait } from "./lib/client.mts";

type Limit = { kind: string; percent: number; severity: string; resetsAt: number | null; isActive: boolean; model: string | null };
type Info = { account: string | null; fetchedAt: number | null; limits: Limit[] };
type UsageMsg = { t: "claude.usage"; accounts: Info[] };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const file = process.env.AT_CLAUDE_JSON;
if (!file) { console.error("AT_CLAUDE_JSON 을 격리 데몬과 같은 값으로 주세요"); process.exit(2); }
fs.rmSync(file, { force: true });

const c = await new SecureClient(localCredentials(), "usage-test").connect();
const usages = () => c.events.filter((e) => e.t === "claude.usage") as unknown as UsageMsg[];
const latest = () => usages().at(-1);
const acct = (name: string | null) => latest()?.accounts.find((a) => a.account === name);
const RESET = "2026-09-22T10:30:00.860591+00:00";
const cache = (session: number, fable: number, fetchedAtMs = 1_758_000_000_000) => ({
  cachedUsageUtilization: {
    fetchedAtMs,
    utilization: {
      five_hour: { utilization: session, resets_at: RESET },
      seven_day: { utilization: 64, resets_at: "2026-09-24T06:00:00.860621+00:00" },
      limits: [
        { kind: "session", percent: session, severity: "normal", resets_at: RESET, is_active: false },
        { kind: "weekly_all", percent: 64, severity: "normal", resets_at: "2026-09-24T06:00:00.860621+00:00", is_active: false },
        { kind: "weekly_scoped", percent: fable, severity: fable >= 100 ? "critical" : "normal", resets_at: "2026-09-24T05:59:59.860941+00:00", is_active: true, scope: { model: { display_name: "Fable" } } },
      ],
    },
  },
});
const writeCache = (target: string, body: unknown) => fs.writeFileSync(target, JSON.stringify(body));

// 1. hello 직후
await c.until(() => usages().length > 0, 5000).catch(() => undefined);
check("claude.usage arrives right after hello", usages().length > 0);
check("default account (null) is listed with empty limits when the file is missing", acct(null)?.limits.length === 0 && acct(null)?.fetchedAt === null);

// 2. 캐시 작성 → 방송
let base = c.events.length;
writeCache(file, cache(14, 100));
await c.until(() => c.events.slice(base).some((e) => e.t === "claude.usage"), 8000).catch(() => undefined);
const d = acct(null);
const fable = d?.limits.find((l) => l.kind === "weekly_scoped");
check("limits are broadcast after the file changes (3 limits)", d?.limits.length === 3);
check("session limit: percent 14, resetsAt is epoch ms of resets_at", d?.limits[0]?.kind === "session" && d?.limits[0]?.percent === 14 && d?.limits[0]?.resetsAt === Date.parse(RESET));
check("weekly_scoped carries model display name, critical severity, isActive", fable?.model === "Fable" && fable?.severity === "critical" && fable?.isActive === true && fable?.percent === 100);
check("fetchedAt is copied from fetchedAtMs", d?.fetchedAt === 1_758_000_000_000);

// 3. 같은 값 → 침묵, 다른 값 → 방송
base = c.events.length;
writeCache(file, cache(14, 100));
await wait(5000);
check("rewriting identical content does not broadcast", !c.events.slice(base).some((e) => e.t === "claude.usage"));
base = c.events.length;
writeCache(file, cache(20, 100, 1_758_000_100_000));
await c.until(() => c.events.slice(base).some((e) => e.t === "claude.usage"), 8000).catch(() => undefined);
check("changed percent is broadcast again", acct(null)?.limits[0]?.percent === 20);

// 4. limits[] 없는 옛 캐시
base = c.events.length;
writeCache(file, { cachedUsageUtilization: { fetchedAtMs: 1, utilization: { five_hour: { utilization: 5, resets_at: RESET }, seven_day: { utilization: 40, resets_at: null } } } });
await c.until(() => c.events.slice(base).some((e) => e.t === "claude.usage"), 8000).catch(() => undefined);
const old = acct(null);
check("cache without limits[] is synthesized from five_hour/seven_day", old?.limits.map((l) => `${l.kind}=${l.percent}`).join(",") === "session=5,weekly_all=40" && old?.limits[1]?.resetsAt === null);

// 5. 분리 계정
const name = `u${process.pid % 10000}`;
base = c.events.length;
c.send({ t: "accounts.create", name } as never);
await c.until(() => c.events.slice(base).some((e) => e.t === "claude.usage" && (e as unknown as UsageMsg).accounts.some((a) => a.account === name)), 8000).catch(() => undefined);
check("accounts.create adds the account to claude.usage (empty limits before login)", acct(name)?.limits.length === 0);
const acctFile = path.join(DATA_DIR, "claude-accounts", name, ".claude.json");
base = c.events.length;
writeCache(acctFile, cache(1, 52, 2));
await c.until(() => acct(name)?.limits.length === 3, 8000).catch(() => undefined);
check("that account's .claude.json is watched and parsed under its name", acct(name)?.limits.find((l) => l.kind === "weekly_scoped")?.percent === 52 && acct(null)?.limits.length === 2);
base = c.events.length;
c.send({ t: "accounts.remove", name } as never);
await c.until(() => latest() !== undefined && !latest()!.accounts.some((a) => a.account === name), 8000).catch(() => undefined);
check("accounts.remove drops the account from claude.usage", !latest()!.accounts.some((a) => a.account === name));

// 6. 턴 종료 hook → 엔드포인트 직접 호출
const usageUrl = process.env.AT_USAGE_URL;
const credsFile = process.env.AT_CLAUDE_CREDENTIALS;
if (usageUrl && credsFile) {
  fs.writeFileSync(credsFile, JSON.stringify({ claudeAiOauth: { accessToken: "test-token-123" } }));
  let hits = 0;
  let seenAuth = "";
  const srv = http.createServer((req, res) => {
    hits++;
    seenAuth = req.headers.authorization ?? "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ five_hour: { utilization: 33, resets_at: RESET }, seven_day: { utilization: 70, resets_at: RESET }, limits: [{ kind: "session", percent: 33, severity: "normal", resets_at: RESET, is_active: false }] }));
  });
  const u = new URL(usageUrl);
  await new Promise<void>((r) => srv.listen(Number(u.port), "127.0.0.1", r));
  // 파일 캐시는 낡은 값(fetchedAtMs 2025)
  writeCache(file, cache(14, 100));
  await c.until(() => acct(null)?.limits.length === 3, 8000).catch(() => undefined);
  base = c.events.length;
  c.send({ t: "workspace.create", cwd: "~", name: "usage-t6" } as never);
  const created = (await c.nextFrom(base, "workspace.created", 10000)) as { workspaceId: string };
  type Ws = { id: string; surfaces: { id: string }[] };
  await c.until(() => (c.state as Ws[] | null)?.some((w) => w.id === created.workspaceId));
  const surfaceId = (c.state as Ws[]).find((w) => w.id === created.workspaceId)!.surfaces[0]!.id;
  const stop = () => fetch(`http://127.0.0.1:${PORT}/hook/claude?surface=${surfaceId}&pid=${process.pid}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hook_event_name: "Stop", session_id: "5477f6a2-0000-4000-8000-000000000006", cwd: "/tmp", last_assistant_message: "done" }) }).then((r) => r.status);
  check("Stop hook accepted", (await stop()) === 204);
  await c.until(() => acct(null)?.limits.length === 1, 8000).catch(() => undefined);
  check("daemon called the usage endpoint once with the account's bearer token", hits === 1 && seenAuth === "Bearer test-token-123");
  check("fetched limits replace the older file cache (session=33, fetchedAt is now)", acct(null)?.limits[0]?.percent === 33 && (acct(null)?.fetchedAt ?? 0) > Date.now() - 60_000);
  await stop();
  await wait(800);
  check("a second Stop within 60s does not call the endpoint again", hits === 1);
  writeCache(file, cache(50, 10, Date.now() + 5000));
  await c.until(() => acct(null)?.limits.length === 3, 8000).catch(() => undefined);
  check("a newer file cache wins over the fetched value", acct(null)?.limits[0]?.percent === 50);
  c.send({ t: "workspace.close", workspaceId: created.workspaceId } as never);
  await wait(300);
  srv.close();
  fs.rmSync(credsFile, { force: true });
} else {
  console.log("SKIP endpoint refresh (give AT_USAGE_URL=http://127.0.0.1:7431/usage and AT_CLAUDE_CREDENTIALS=<scratch>/creds.json to the daemon and this test)");
}

fs.rmSync(file, { force: true });
c.close();
const ok = results.every(Boolean);
console.log(ok ? "USAGE OK" : "USAGE FAIL");
process.exit(ok ? 0 : 1);
