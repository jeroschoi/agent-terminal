import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeUsageInfo, ClaudeUsageLimit } from "@agent-terminal/protocol";
import { listAccounts } from "./accounts.js";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";

// Claude Code 한도 감시(2026-09-22). Claude Code 는 /usage 로 받은 한도를 계정 디렉토리의 .claude.json 에
// cachedUsageUtilization 으로 캐시하고 세션이 도는 동안 계속 새로 쓴다(실측 시 10초 전 값). 그 파일을 보고 있으면
// 서버를 부르지 않고도 준실시간 잔량을 얻는다 — ccusage(15~18초)·`claude -p /usage`(사용량을 재려고 사용량을 씀)는 기각.
//
// 감시는 fs.watchFile(stat 폴링)로 한다. Claude Code 가 파일을 통째로 바꿔 쓰므로 inode 기반 fs.watch 는 첫 교체 뒤에 끊기고,
// 홈 디렉토리를 fs.watch 로 보면 무관한 파일 변경까지 다 들어온다. 파일이 아직 없어도(로그인 전) 생기는 순간을 같은 감시로 잡는다.
const POLL_MS = 2000;
// 2026-10-07 교정: 그 캐시는 Claude Code 가 /usage 화면을 열 때만 새로 쓴다(세션이 돌아도 갱신되지 않는다 — 두 계정 모두 09:40 값이 16:09 까지 그대로였다).
// 그래서 턴이 끝날 때(stop·session_end hook) 데몬이 같은 엔드포인트를 직접 불러 잔량을 받는다. 파일은 건드리지 않고(Claude Code 와 쓰기 경합)
// 메모리에 들고 있다가 파일 값과 비교해 더 새 것을 보인다. 계정당 60초에 한 번만 부른다.
const REFRESH_THROTTLE_MS = 60_000;
const FETCH_TIMEOUT_MS = 8000;

interface CachedLimit { kind?: string; percent?: number; severity?: string; resets_at?: string | null; is_active?: boolean; scope?: { model?: { display_name?: string } } }
interface CachedWindow { utilization?: number; resets_at?: string | null }
interface CachedUsage { fetchedAtMs?: number; utilization?: { five_hour?: CachedWindow; seven_day?: CachedWindow; limits?: CachedLimit[] } }

export class UsageWatcher {
  private files = new Map<string | null, string>();
  private last = new Map<string | null, string>();
  private snapshot: ClaudeUsageInfo[] = [];
  private removed = false;
  // 엔드포인트에서 직접 받은 최신값(계정별). 파일보다 새로우면 이쪽을 보인다.
  private fetched = new Map<string | null, ClaudeUsageInfo>();
  private lastFetchAt = new Map<string | null, number>();
  private inflight = new Set<string | null>();

  constructor(private readonly onChange: (accounts: ClaudeUsageInfo[]) => void) {}

  current(): ClaudeUsageInfo[] { return this.snapshot; }

  // 기본 계정 + 등록된 계정 디렉토리마다 .claude.json 을 감시한다. 계정이 생기고 없어질 때 다시 부른다(멱등).
  start() {
    const wanted = new Map<string | null, string>([[null, config.claudeDefaultJson]]);
    for (const a of listAccounts()) wanted.set(a.name, path.join(a.configDir, ".claude.json"));
    // 사라진 계정은 refresh 의 비교 대상에서 빠지므로 "바뀌었다" 로 잡히지 않는다 — 지웠다는 사실을 따로 기억한다.
    for (const [account, file] of this.files) if (wanted.get(account) !== file) { fs.unwatchFile(file); this.files.delete(account); this.last.delete(account); this.removed = true; }
    for (const [account, file] of wanted) {
      if (this.files.get(account) === file) continue;
      this.files.set(account, file);
      fs.watchFile(file, { interval: POLL_MS, persistent: false }, () => this.refresh());
    }
    this.refresh();
  }

  stop() {
    for (const file of this.files.values()) fs.unwatchFile(file);
    this.files.clear();
  }

  // 턴이 끝났을 때 부른다. 모르는 계정·60초 안의 재요청·진행 중인 요청은 무시한다. 실패는 로그만 남기고 파일 값으로 산다.
  requestRefresh(account: string | null, reason: string) {
    if (!this.files.has(account)) return;
    const now = Date.now();
    if (this.inflight.has(account) || now - (this.lastFetchAt.get(account) ?? 0) < REFRESH_THROTTLE_MS) return;
    this.lastFetchAt.set(account, now);
    this.inflight.add(account);
    log.debug("claude usage fetch", { account, reason });
    void fetchUsage(account).then((info) => {
      if (!info) return;
      this.fetched.set(account, info);
      this.refresh();
    }).catch((e) => log.warn("claude usage fetch failed", { account, ...errorInfo(e) })).finally(() => this.inflight.delete(account));
  }

  // 1. 계정마다 파일을 읽어 한도로 바꾼다 → 2. 직전과 같으면 아무것도 하지 않는다 → 3. 하나라도 바뀌었으면 전체 목록을 알린다.
  private refresh() {
    let changed = this.removed;
    this.removed = false;
    const next: ClaudeUsageInfo[] = [];
    for (const [account, file] of this.files) {
      const info = newer(readUsage(account, file), this.fetched.get(account));
      const key = JSON.stringify(info);
      if (this.last.get(account) !== key) { this.last.set(account, key); changed = true; }
      next.push(info);
    }
    if (!changed) return;
    this.snapshot = next;
    log.debug("claude usage changed", { accounts: next.map((a) => ({ account: a.account, limits: a.limits.map((l) => `${l.kind}${l.model ? `(${l.model})` : ""}=${l.percent}`) })) });
    this.onChange(next);
  }
}

// 파일이 없거나(로그인 전) 캐시가 아직 없으면 limits 가 빈 정보를 돌려준다. 깨진 JSON 은 쓰는 도중 읽은 것일 수 있어 로그만 남기고 빈 값으로 둔다.
export function readUsage(account: string | null, file: string): ClaudeUsageInfo {
  let cached: CachedUsage | undefined;
  try {
    cached = (JSON.parse(fs.readFileSync(file, "utf8")) as { cachedUsageUtilization?: CachedUsage }).cachedUsageUtilization;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.debug("claude usage read failed", { file, ...errorInfo(e) });
    return { account, fetchedAt: null, limits: [] };
  }
  return { account, fetchedAt: cached?.fetchedAtMs ?? null, limits: toLimits(cached?.utilization) };
}

// limits[] 가 있으면 그대로, 없는 옛 캐시는 five_hour/seven_day 로 session/weekly_all 을 만들어 준다.
function toLimits(u: CachedUsage["utilization"]): ClaudeUsageLimit[] {
  if (!u) return [];
  if (Array.isArray(u.limits) && u.limits.length) {
    return u.limits.filter((l) => typeof l.percent === "number").map((l) => ({
      kind: l.kind ?? "unknown",
      percent: l.percent!,
      severity: l.severity ?? "normal",
      resetsAt: toMs(l.resets_at),
      isActive: l.is_active === true,
      model: l.scope?.model?.display_name ?? null,
    }));
  }
  const out: ClaudeUsageLimit[] = [];
  if (typeof u.five_hour?.utilization === "number") out.push({ kind: "session", percent: u.five_hour.utilization, severity: "normal", resetsAt: toMs(u.five_hour.resets_at), isActive: false, model: null });
  if (typeof u.seven_day?.utilization === "number") out.push({ kind: "weekly_all", percent: u.seven_day.utilization, severity: "normal", resetsAt: toMs(u.seven_day.resets_at), isActive: false, model: null });
  return out;
}

function toMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

// 파일 값과 직접 받은 값 중 더 새 것. fetchedAt 이 없는 쪽(로그인 전·캐시 없음)은 진다.
function newer(fromFile: ClaudeUsageInfo, fromServer: ClaudeUsageInfo | undefined): ClaudeUsageInfo {
  if (!fromServer) return fromFile;
  if ((fromServer.fetchedAt ?? -1) > (fromFile.fetchedAt ?? -1)) return fromServer;
  return fromFile;
}

// 엔드포인트를 한 번 불러 한도로 바꾼다. 토큰이 없거나(로그인 전) 응답이 한도가 아니면 null.
// 응답 본문이 곧 utilization 객체다(Claude Code 는 받은 본문을 그대로 cachedUsageUtilization.utilization 에 넣는다 — 2.1.284 실측).
export async function fetchUsage(account: string | null): Promise<ClaudeUsageInfo | null> {
  const token = await readOauthToken(account);
  if (!token) { log.debug("claude usage fetch skipped: no oauth token", { account }); return null; }
  const res = await fetch(config.usageUrl, {
    headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json", "user-agent": "agent-terminal" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) { log.warn("claude usage fetch rejected", { account, status: res.status }); return null; }
  const body = (await res.json()) as CachedUsage["utilization"] & { error?: unknown };
  if (!body || typeof body !== "object" || "error" in body) { log.warn("claude usage fetch returned an error body", { account }); return null; }
  const limits = toLimits(body);
  if (!limits.length) return null;
  return { account, fetchedAt: Date.now(), limits };
}

// 계정의 설정 디렉토리. 기본 계정은 CLAUDE_CONFIG_DIR(없으면 null = 키체인 기본 항목).
function configDirOf(account: string | null): string | null {
  if (account === null) return config.claudeDefaultConfigDir;
  return listAccounts().find((a) => a.name === account)?.configDir ?? null;
}

// Claude Code 의 OAuth 토큰. 순서: AT_CLAUDE_CREDENTIALS(테스트) → macOS 키체인 → <configDir>/.credentials.json.
// 키체인 항목 이름은 "Claude Code-credentials"(기본) 또는 "-<sha256(configDir) 앞 8자>"(CLAUDE_CONFIG_DIR 계정), account 는 맥 사용자명(2026-10-07 실측).
// 같은 service 에 mcpOAuth 만 든 다른 account("unknown") 항목도 있어 -a 로 골라야 한다. 토큰 값은 로그에 남기지 않는다.
async function readOauthToken(account: string | null): Promise<string | null> {
  if (config.claudeCredentialsFile) return tokenFromFile(config.claudeCredentialsFile);
  const dir = configDirOf(account);
  if (account !== null && !dir) return null;
  const fromKeychain = process.platform === "darwin" ? await tokenFromKeychain(keychainService(dir)) : null;
  if (fromKeychain) return fromKeychain;
  return tokenFromFile(path.join(dir ?? path.join(os.homedir(), ".claude"), ".credentials.json"));
}

export function keychainService(configDir: string | null): string {
  if (!configDir) return "Claude Code-credentials";
  return `Claude Code-credentials-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;
}

function tokenFromKeychain(service: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/security", ["find-generic-password", "-s", service, "-a", os.userInfo().username, "-w"], { timeout: 5000 }, (err, stdout) => {
      if (err) { log.debug("keychain read failed", { service, code: (err as { code?: unknown }).code }); return resolve(null); }
      resolve(parseToken(stdout));
    });
  });
}

function tokenFromFile(file: string): string | null {
  try { return parseToken(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function parseToken(raw: string): string | null {
  try {
    const token = (JSON.parse(raw.trim()) as { claudeAiOauth?: { accessToken?: unknown } }).claudeAiOauth?.accessToken;
    return typeof token === "string" && token ? token : null;
  } catch { return null; }
}
