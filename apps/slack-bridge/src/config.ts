import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 다리 설정. 토큰은 환경변수(SLACK_BOT_TOKEN / SLACK_APP_TOKEN, ~/.zshrc), 나머지는 ~/.agent-terminal/slack.json.
//   allowedUsers   메시지를 받아들일 Slack 사용자 ID 목록(비어 있으면 아무도 못 씀 — 첫 메시지에 자기 ID 를 알려 준다)
//   defaultCwd     첫 메시지로 새 세션을 만들 때의 디렉토리(기본 ~/IdeaProjects)
//   projectsRoot   `!at new <이름>` 의 <이름> 을 찾는 루트(기본 ~/IdeaProjects)
//   group          새 워크스페이스를 둘 창(기본 default)
//   claudeArgs     claude 실행에 덧붙일 인자(예: ["--permission-mode","acceptEdits","--model","sonnet"])
//   watchEnabled   채널 감시 스위치. 기본 false — true 일 때만 watchChannels 규칙이 동작한다. 규칙을 적어 둔 채 끄고 켤 수 있고,
//                  설정을 건드리지 않은 사람에게는 채널 글로 세션이 뜨는 일이 없다.
//   watchChannels  채널 감시 규칙(2026-10-07). 지정 채널에 새 최상위 글이 올라오면 notifyUser 와의 DM 에 알림 글을 하나 올리고,
//                  그 DM 스레드에 묶인 새 Claude 세션을 cwd 에서 띄워 prompt 를 첫 질의로 넣는다({ts}·{channel}·{permalink} 치환).
//                  채널에는 아무것도 쓰지 않는다 — 답변·권한 확인(⏳)·질문(❓)은 전부 DM 스레드로 간다.
export interface WatchRule {
  channel: string;
  cwd: string;
  prompt: string;
  notifyUser: string;
  // 봇(Reacji Channeler 등)이 올린 글도 받을지. 기본 true — 이슈 채널은 포워딩 봇이 글을 올린다.
  includeBots: boolean;
  name: string;
}
export interface BridgeConfig {
  botToken: string;
  appToken: string;
  port: number;
  dataDir: string;
  allowedUsers: string[];
  defaultCwd: string;
  projectsRoot: string;
  group: string;
  claudeArgs: string[];
  // 새 세션이 쓸 Claude Code 계정 이름(데몬의 <dataDir>/claude-accounts/<이름>). 비우면 기본 계정. `!at new --account <이름>` 이 스레드마다 덮어쓴다.
  claudeAccount: string | null;
  watchChannels: WatchRule[];
}

export function parseWatchRules(v: unknown): WatchRule[] {
  if (!Array.isArray(v)) return [];
  const out: WatchRule[] = [];
  for (const r of v) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.channel !== "string" || typeof o.notifyUser !== "string" || typeof o.prompt !== "string") continue;
    out.push({
      channel: o.channel,
      notifyUser: o.notifyUser,
      prompt: o.prompt,
      cwd: expandHome(typeof o.cwd === "string" && o.cwd ? o.cwd : "~/IdeaProjects"),
      includeBots: o.includeBots !== false,
      name: typeof o.name === "string" && o.name ? o.name : o.channel,
    });
  }
  return out;
}

// 스위치(watchEnabled)가 정확히 true 일 때만 규칙을 돌려준다. 꺼져 있으면 규칙이 적혀 있어도 빈 목록이라 전송 계층이 감시 채널을 모른다.
export function loadWatchRules(json: { watchEnabled?: unknown; watchChannels?: unknown }): WatchRule[] {
  return json.watchEnabled === true ? parseWatchRules(json.watchChannels) : [];
}

export function loadConfig(): BridgeConfig {
  const dataDir = process.env.AT_DATA_DIR ?? path.join(os.homedir(), ".agent-terminal");
  const file = path.join(dataDir, "slack.json");
  let json: Partial<Record<keyof BridgeConfig | "watchEnabled", unknown>> = {};
  try { json = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 없으면 기본값 */ }
  const botToken = process.env.SLACK_BOT_TOKEN ?? String(json.botToken ?? "");
  const appToken = process.env.SLACK_APP_TOKEN ?? String(json.appToken ?? "");
  if (!botToken || !appToken) throw new Error("SLACK_BOT_TOKEN / SLACK_APP_TOKEN 이 필요합니다 (환경변수 또는 ~/.agent-terminal/slack.json)");
  const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return {
    botToken, appToken, dataDir,
    port: Number(process.env.AT_PORT ?? 7420),
    allowedUsers: strings(json.allowedUsers),
    defaultCwd: expandHome(String(json.defaultCwd ?? "~/IdeaProjects")),
    projectsRoot: expandHome(String(json.projectsRoot ?? "~/IdeaProjects")),
    group: String(json.group ?? "default"),
    claudeArgs: strings(json.claudeArgs),
    claudeAccount: typeof json.claudeAccount === "string" && json.claudeAccount ? json.claudeAccount : null,
    watchChannels: loadWatchRules(json),
  };
}

// 허용 사용자 목록만 매 메시지마다 다시 읽는다 — 앱 메뉴(Slack → 접근 요청)나 손으로 파일에 넣으면 재시작 없이 바로 통한다.
// slack.json 이 없거나 깨졌으면 null 을 돌려 호출자가 기동 때 설정(테스트가 넘긴 목록)으로 대신하게 한다.
export function readAllowedUsers(dataDir: string): string[] | null {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(dataDir, "slack.json"), "utf8")) as { allowedUsers?: unknown };
    return Array.isArray(json.allowedUsers) ? json.allowedUsers.filter((x): x is string => typeof x === "string") : [];
  } catch { return null; }
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}
