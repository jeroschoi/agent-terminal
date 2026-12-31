import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeAccountInfo } from "@agent-terminal/protocol";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";

// Claude Code 계정 분리(2026-09-18). Claude Code 는 CLAUDE_CONFIG_DIR 마다 자격증명(키체인 항목 포함)과 .claude.json 을 따로 두므로
// 계정 하나 = 디렉토리 하나다. 디렉토리는 <dataDir>/claude-accounts/<이름>/ 이고, 설정·스킬·hook·세션 레지스트리처럼 계정과 무관한 것은
// ~/.claude 의 것으로 심볼릭 링크를 걸어 두 계정이 같은 도구 환경을 쓰게 한다(공식 문서에 없는 공유 방식이라 자체 책임).
//   계정 고유: .claude.json(계정 정보·사용자 범위 MCP) · .credentials.json / 키체인 · projects/(대화 기록) · history · todos
//   공유(링크): settings.json settings.local.json skills agents hooks commands rules output-styles plugins CLAUDE.md statusline-command.sh templates sessions
// sessions 는 pid 별 파일이라 공유해도 충돌이 없고, 공유해야 데몬의 뱃지·Slack 다리가 그 계정의 세션도 본다.
export const ACCOUNTS_DIR = "claude-accounts";
const SHARED = ["settings.json", "settings.local.json", "skills", "agents", "hooks", "commands", "rules", "output-styles", "plugins", "CLAUDE.md", "statusline-command.sh", "templates", "sessions"];
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// AT_CLAUDE_ACCOUNTS_DIR: 격리 데몬 테스트가 이미 로그인된 실제 계정 디렉토리를 쓰게 할 때만 준다(한도 자동 전환의 실제 claude 경로 검증).
export function accountsRoot(): string {
  return process.env.AT_CLAUDE_ACCOUNTS_DIR ?? path.join(config.dataDir, ACCOUNTS_DIR);
}

export function accountConfigDir(name: string): string {
  return path.join(accountsRoot(), name);
}

export function isValidAccountName(name: string): boolean {
  return NAME_RE.test(name);
}

// 계정 목록: 디렉토리마다 .claude.json 의 oauthAccount 에서 이메일을 읽는다(로그인 전이면 없음).
export function listAccounts(): ClaudeAccountInfo[] {
  let names: string[];
  try { names = fs.readdirSync(accountsRoot(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; }
  return names.filter(isValidAccountName).map((name) => {
    let email: string | null = null;
    try {
      const json = JSON.parse(fs.readFileSync(path.join(accountConfigDir(name), ".claude.json"), "utf8")) as { oauthAccount?: { emailAddress?: string } };
      email = json.oauthAccount?.emailAddress ?? null;
    } catch { /* 아직 로그인 전 */ }
    return { name, email, configDir: accountConfigDir(name) };
  });
}

// 1. 이름 검사 → 2. 디렉토리 생성 → 3. 공유 항목을 ~/.claude 로 링크(있는 것만, 이미 있으면 그대로) → 4. 목록 반환. 멱등.
export function createAccount(name: string): ClaudeAccountInfo[] {
  if (!isValidAccountName(name)) throw new Error(`계정 이름은 소문자·숫자·-·_ 로 32자 이내여야 합니다: ${name}`);
  const dir = accountConfigDir(name);
  fs.mkdirSync(dir, { recursive: true });
  const home = path.join(os.homedir(), ".claude");
  for (const item of SHARED) {
    const target = path.join(home, item);
    const link = path.join(dir, item);
    if (!fs.existsSync(target)) continue;
    try {
      if (fs.lstatSync(link)) continue;
    } catch { /* 없음 → 만든다 */ }
    try { fs.symlinkSync(target, link); } catch (e) { log.warn("account link failed", { name, item, ...errorInfo(e) }); }
  }
  log.info("claude account created", { name, dir });
  return listAccounts();
}

// 계정 디렉토리를 통째로 지운다(자격증명 포함). 링크는 링크만 지워져 ~/.claude 원본은 남는다.
export function removeAccount(name: string): ClaudeAccountInfo[] {
  if (!isValidAccountName(name)) throw new Error(`계정 이름이 올바르지 않습니다: ${name}`);
  fs.rmSync(accountConfigDir(name), { recursive: true, force: true });
  log.info("claude account removed", { name });
  return listAccounts();
}

// 계정의 설정 디렉토리. 기본 계정(null)은 데몬이 물려받은 CLAUDE_CONFIG_DIR, 없으면 ~/.claude 다(config.ts 가 분리 계정 값은 이미 지웠다).
export function configDirOf(name: string | null): string {
  return name ? accountConfigDir(name) : process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
}

// 워크스페이스 셸에 물려줄 환경. 계정이 없으면(기본 계정) 아무것도 더하지 않는다.
export function accountEnv(name: string | null | undefined): Record<string, string> {
  return name ? { CLAUDE_CONFIG_DIR: accountConfigDir(name) } : {};
}
