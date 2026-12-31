import fs from "node:fs";
import path from "node:path";

// Slack 다리 접근 권한의 파일 쪽 조작. Electron 에 의존하지 않아 tsx 테스트에서 그대로 부른다.
//   허용 목록  <dataDir>/slack.json 의 allowedUsers (다리가 메시지마다 다시 읽으므로 고치면 즉시 반영, 다른 키는 보존)
//   접근 요청  <dataDir>/slack-access.json 의 requests (다리가 허용 목록 밖 사용자의 글을 받을 때 기록)
export const SLACK_CONFIG = "slack.json";
export const SLACK_ACCESS = "slack-access.json";

export interface AccessRequestView { id: string; name?: string; channel: string; lastSeen: number; count: number }
// tokens: slack.json 에 봇 토큰이 있는지와 끝자리(메뉴에 "xoxb-…1234" 로 보여 어느 앱인지 알아보게). 환경변수(~/.zshrc)의 토큰은 앱이 볼 수 없다.
export interface SlackAccessView { configured: boolean; allowed: string[]; requests: AccessRequestView[]; tokens: { present: boolean; botHint?: string } }

interface AccessRequest { name?: string; channel: string; firstSeen: number; lastSeen: number; count: number }

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return null; }
}

// 임시 파일 + rename 으로 다리가 반쯤 쓰인 파일을 읽지 않게 한다.
function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

// 메뉴가 그릴 현재 상태: 허용 ID 목록과 아직 허용되지 않은 요청(최근 순).
export function readSlackAccess(dataDir: string): SlackAccessView {
  const config = readJson<{ allowedUsers?: unknown; botToken?: unknown; appToken?: unknown }>(path.join(dataDir, SLACK_CONFIG));
  const allowed = strings(config?.allowedUsers);
  const bot = typeof config?.botToken === "string" ? config.botToken : "";
  const app = typeof config?.appToken === "string" ? config.appToken : "";
  const tokens = { present: !!bot && !!app, botHint: bot ? `${bot.slice(0, 5)}…${bot.slice(-4)}` : undefined };
  const access = readJson<{ requests?: Record<string, AccessRequest> }>(path.join(dataDir, SLACK_ACCESS));
  const requests = Object.entries(access?.requests ?? {})
    .filter(([id]) => !allowed.includes(id))
    .map(([id, r]) => ({ id, name: r.name, channel: r.channel, lastSeen: r.lastSeen, count: r.count }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
  return { configured: config !== null, allowed, requests, tokens };
}

// 설정 편집 창이 다루는 값 전부. 모르는 키는 파일에 남겨 둔다(extra).
export interface SlackConfigForm { botToken: string; appToken: string; defaultCwd: string; projectsRoot: string; group: string; claudeArgs: string[]; allowedUsers: string[] }
const CONFIG_DEFAULTS: SlackConfigForm = { botToken: "", appToken: "", defaultCwd: "~/IdeaProjects", projectsRoot: "~/IdeaProjects", group: "default", claudeArgs: [], allowedUsers: [] };

export function readSlackConfig(dataDir: string): SlackConfigForm {
  const json = readJson<Record<string, unknown>>(path.join(dataDir, SLACK_CONFIG)) ?? {};
  const str = (k: keyof SlackConfigForm) => (typeof json[k] === "string" ? (json[k] as string) : (CONFIG_DEFAULTS[k] as string));
  return { botToken: str("botToken"), appToken: str("appToken"), defaultCwd: str("defaultCwd"), projectsRoot: str("projectsRoot"), group: str("group"), claudeArgs: strings(json.claudeArgs), allowedUsers: strings(json.allowedUsers) };
}

// 1. 기존 파일의 모르는 키 보존 → 2. 폼 값으로 덮어쓰기(빈 토큰은 키 자체를 지워 환경변수가 쓰이게) → 3. 저장, 토큰이 있으면 0600
export function writeSlackConfig(dataDir: string, form: SlackConfigForm) {
  const file = path.join(dataDir, SLACK_CONFIG);
  const prev = readJson<Record<string, unknown>>(file) ?? {};
  const { botToken, appToken, ...rest } = form;
  const next: Record<string, unknown> = { ...prev, ...rest };
  if (botToken.trim()) next.botToken = botToken.trim(); else delete next.botToken;
  if (appToken.trim()) next.appToken = appToken.trim(); else delete next.appToken;
  writeJson(file, next);
  if (next.botToken || next.appToken) fs.chmodSync(file, 0o600);
}

// 봇 토큰(xoxb-)과 앱 토큰(xapp-)을 slack.json 에 넣는다(다른 키 보존, 파일이 없으면 기본값으로 만든다). 토큰이 들어가므로 파일은 소유자만 읽게(0600).
// 데몬이 이 파일을 감시해 다리를 켜거나 재시작하므로 앱을 다시 띄울 필요가 없다.
export function setSlackTokens(dataDir: string, tokens: { botToken: string; appToken: string }) {
  const file = path.join(dataDir, SLACK_CONFIG);
  const config = readJson<Record<string, unknown>>(file) ?? { allowedUsers: [], defaultCwd: "~/IdeaProjects", projectsRoot: "~/IdeaProjects", group: "default", claudeArgs: [] };
  writeJson(file, { ...config, botToken: tokens.botToken.trim(), appToken: tokens.appToken.trim() });
  fs.chmodSync(file, 0o600);
}

// 1. slack.json 을 읽고(없으면 빈 객체) → 2. allowedUsers 에 ID 추가(중복 없음, 다른 키 보존) → 3. 저장 → 4. 요청 목록에서 제거
export function allowSlackUser(dataDir: string, id: string) {
  const file = path.join(dataDir, SLACK_CONFIG);
  const config = readJson<Record<string, unknown>>(file) ?? {};
  const allowed = strings(config.allowedUsers);
  if (!allowed.includes(id)) allowed.push(id);
  writeJson(file, { ...config, allowedUsers: allowed });
  dismissSlackRequest(dataDir, id);
}

export function revokeSlackUser(dataDir: string, id: string) {
  const file = path.join(dataDir, SLACK_CONFIG);
  const config = readJson<Record<string, unknown>>(file);
  if (!config) return;
  writeJson(file, { ...config, allowedUsers: strings(config.allowedUsers).filter((x) => x !== id) });
}

export function dismissSlackRequest(dataDir: string, id: string) {
  const file = path.join(dataDir, SLACK_ACCESS);
  const access = readJson<{ requests?: Record<string, AccessRequest> }>(file);
  if (!access?.requests?.[id]) return;
  const { [id]: _removed, ...rest } = access.requests;
  writeJson(file, { ...access, requests: rest });
}
