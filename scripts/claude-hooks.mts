// Claude Code hook 설치기. ~/.claude/settings.json(CLAUDE_CONFIG_DIR 존중)의 hooks 에 agent-terminal hook 을 기존 hook 뒤에 덧붙인다.
//   pnpm claude:hooks install | uninstall | status
// Claude Code 는 settings.json 의 hook 을 별도 신뢰 확인 없이 실행하지만, 실행 중인 세션은 시작 때의 hook 을 쓰므로 새 세션부터 반영된다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// PreToolUse 는 AskUserQuestion 에만 matcher 로 건다(2026-09-18) — 질문·선택지를 데몬이 받아 Slack 등에서 답하게 하려는 것. 다른 도구의 PreToolUse 는 받지 않는다.
// StopFailure 는 rate_limit 에만 건다(2026-09-23) — 한도 자동 전환의 신호. 인증 실패·과부하 같은 다른 API 오류는 받지 않는다.
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "Notification", "SessionEnd", "PreToolUse", "StopFailure"] as const;
const MATCHERS: Partial<Record<(typeof EVENTS)[number], string>> = { PreToolUse: "AskUserQuestion", StopFailure: "rate_limit" };
const TIMEOUT_SEC = 3;
const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
const settingsFile = path.join(configDir, "settings.json");
const installedScript = path.join(process.env.AT_DATA_DIR ?? path.join(os.homedir(), ".agent-terminal"), "hooks", "claude-hook.sh");
const sourceScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "claude-hook.sh");

type Handler = { type: string; command: string; timeout?: number; [k: string]: unknown };
type Group = { matcher?: string; hooks: Handler[] };
type Settings = { hooks?: Record<string, Group[]>; [k: string]: unknown };

const sub = process.argv[2];
if (sub === "install") install();
else if (sub === "uninstall") uninstall();
else if (sub === "status") status();
else { console.error("usage: claude-hooks install | uninstall | status"); process.exit(2); }

function install() {
  // 1. hook 스크립트를 데이터 디렉토리에 복사한다 (repo 위치와 무관하게 동작).
  fs.mkdirSync(path.dirname(installedScript), { recursive: true });
  fs.copyFileSync(sourceScript, installedScript);
  fs.chmodSync(installedScript, 0o755);
  const command = `/bin/sh '${installedScript}'`;

  // 2. settings.json 의 이벤트마다 우리 그룹을 덧붙인다 (이미 있으면 명령만 맞춘다). 다른 키는 손대지 않는다.
  const settings = readSettings();
  const hooks = (settings.hooks ??= {});
  let changed = false;
  for (const ev of EVENTS) {
    const groups = (hooks[ev] ??= []);
    const idx = groups.findIndex(isOurs);
    const matcher = MATCHERS[ev];
    if (idx < 0) { groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: TIMEOUT_SEC }] }); changed = true; }
    else if (groups[idx]!.hooks[0]!.command !== command || groups[idx]!.matcher !== matcher) { groups[idx] = { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: TIMEOUT_SEC }] }; changed = true; }
  }
  if (changed) writeSettings(settings);
  console.log(JSON.stringify({ installed: true, script: installedScript, settingsFile, changed, events: EVENTS }, null, 2));
}

function uninstall() {
  const settings = readSettings();
  let removed = 0;
  for (const ev of Object.keys(settings.hooks ?? {})) {
    const groups = settings.hooks![ev]!;
    const kept = groups.filter((g) => !isOurs(g));
    removed += groups.length - kept.length;
    if (kept.length) settings.hooks![ev] = kept; else delete settings.hooks![ev];
  }
  if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  if (removed) writeSettings(settings);
  console.log(JSON.stringify({ uninstalled: true, removedGroups: removed }));
}

function status() {
  const settings = readSettings();
  const rows = EVENTS.map((ev) => ({ event: ev, installed: (settings.hooks?.[ev] ?? []).some(isOurs) }));
  console.log(JSON.stringify({ settingsFile, script: installedScript, scriptExists: fs.existsSync(installedScript), rows }, null, 2));
}

function readSettings(): Settings {
  try { return JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Settings; } catch { return {}; }
}

// 원본은 타임스탬프 백업으로 남긴다.
function writeSettings(settings: Settings) {
  if (fs.existsSync(settingsFile)) fs.copyFileSync(settingsFile, `${settingsFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + "\n");
}

// 우리 것인지는 설치 경로 전체로 판정한다. 이름만 보면 Orca 의 ~/.orca/agent-hooks/claude-hook.sh 같은 남의 hook 과 헷갈린다(2026-09-18 실측).
function isOurs(g: Group): boolean {
  return g.hooks.length === 1 && g.hooks[0]!.type === "command" && g.hooks[0]!.command.includes(installedScript);
}
