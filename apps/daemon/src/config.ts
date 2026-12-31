import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tailscaleAddress } from "./pairing.js";
import { log } from "./log.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.AT_DATA_DIR ?? path.join(os.homedir(), ".agent-terminal");

// 분리 계정 워크스페이스의 셸에서 데몬을 다시 띄우면 그 계정의 CLAUDE_CONFIG_DIR 을 물려받는다(2026-09-22 실측).
// 그대로 두면 기본 계정의 한도·세션 기록·새 셸이 모두 그 계정으로 바뀌므로, 우리 계정 디렉토리를 가리킬 때만 지운다.
// 사용자가 셸 프로필에서 직접 정한 다른 경로는 기본 계정의 진짜 설정이라 건드리지 않는다.
function dropInheritedAccountDir() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (!dir) return;
  const accountsRoot = path.join(dataDir, "claude-accounts") + path.sep;
  if (!path.resolve(dir).startsWith(accountsRoot)) return;
  delete process.env.CLAUDE_CONFIG_DIR;
  log.warn("ignoring inherited CLAUDE_CONFIG_DIR of a separated account (daemon was started from a workspace shell)", { dir });
}
dropInheritedAccountDir();

// 데이터 디렉토리의 config.json 으로 바인드 주소·포트를 고정할 수 있다 (패키징된 앱은 환경변수를 넘길 방법이 없으므로).
// host 값:
//   "tailscale" (권장) → 이 기기의 Tailscale 주소(100.x)에만 묶는다. 폰은 tailnet 으로만 닿고, 사무실 LAN 에서는 포트 자체가 안 보인다.
//   "0.0.0.0"          → 모든 인터페이스. 같은 Wi-Fi 실측용. (봉인 계층이 있어 셸은 안 열리지만 포트는 보인다.)
//   생략/"127.0.0.1"   → 로컬 전용(기본).
// 환경변수 AT_HOST 가 있으면 그것이 우선.
function readFileConfig(): { host?: string; port?: number } {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")); } catch { return {}; }
}
const fileConfig = readFileConfig();
const requestedHost = process.env.AT_HOST ?? fileConfig.host ?? "127.0.0.1";

// host: "tailscale" 은 실제 100.x 주소로 바꾼다. 아직 Tailscale 이 없으면 안전하게 루프백으로 떨어진다(외부 노출 방지).
function resolveHost(requested: string): string {
  if (requested !== "tailscale") return requested;
  const addr = tailscaleAddress();
  if (addr) { log.info("binding to tailscale address", { addr }); return addr; }
  log.warn("host=tailscale but no tailscale address found — falling back to 127.0.0.1 (start Tailscale, then restart daemon)");
  return "127.0.0.1";
}

export const config = {
  host: resolveHost(requestedHost),
  requestedHost,
  port: Number(process.env.AT_PORT ?? fileConfig.port ?? 7420),
  dataDir,
  shell: process.env.AT_SHELL ?? process.env.SHELL ?? "/bin/zsh",
  scrollback: Number(process.env.AT_SCROLLBACK ?? 5000),
  webDist: process.env.AT_WEB_DIST ?? path.resolve(here, "../../web/dist"),
  // Claude Code 세션 레지스트리 디렉토리. 테스트는 AT_CLAUDE_SESSIONS_DIR 로 격리한다.
  claudeSessionsDir: process.env.AT_CLAUDE_SESSIONS_DIR ?? path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "sessions"),
  // 관찰자가 띄우는 명령(기본 claude). 테스트는 AT_OBSERVER_CMD 로 가짜 스크립트를 넣어 모델 호출 없이 돌린다.
  observerCmd: process.env.AT_OBSERVER_CMD ?? "claude",
  // 한도 자동 전환이 셸에 입력하는 Claude 명령(기본 claude). 테스트는 AT_FAILOVER_CLAUDE_CMD 로 가짜 명령이나 --settings 붙은 명령을 넣는다.
  failoverClaudeCmd: process.env.AT_FAILOVER_CLAUDE_CMD ?? "claude",
  // 재시작 뒤 세션 되살리기(resume.ts)가 띄우는 명령. 테스트는 AT_RESUME_CLAUDE_CMD='echo FAKE_CLAUDE' 로 바꿔 모델 호출 없이 돌린다.
  resumeClaudeCmd: process.env.AT_RESUME_CLAUDE_CMD ?? "claude",
  resumeCodexCmd: process.env.AT_RESUME_CODEX_CMD ?? "codex",
  // 기본 계정의 .claude.json(사용량 캐시가 든 파일). CLAUDE_CONFIG_DIR 이 없으면 홈 바로 아래 ~/.claude.json 이다(~/.claude/ 안이 아니다).
  // 테스트는 AT_CLAUDE_JSON 으로 격리한다. 분리 계정은 <configDir>/.claude.json 이라 따로 정하지 않는다.
  claudeDefaultJson: process.env.AT_CLAUDE_JSON ?? (process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(os.homedir(), ".claude.json")),
  // 기본 계정의 설정 디렉토리(키체인 항목 이름을 정할 때 쓴다). CLAUDE_CONFIG_DIR 이 없으면 null = 접미사 없는 기본 항목.
  claudeDefaultConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  // Claude Code 가 /usage 때 부르는 한도 엔드포인트(2026-10-07 바이너리 실측). 테스트는 AT_USAGE_URL 로 가짜 서버를 넣는다.
  usageUrl: process.env.AT_USAGE_URL ?? "https://api.anthropic.com/api/oauth/usage?at_wall=1&skip_spend=1",
  // OAuth 토큰을 키체인 대신 이 파일(.credentials.json 형식)에서 읽는다. 테스트 전용 — 모든 계정에 같은 파일을 쓴다.
  claudeCredentialsFile: process.env.AT_CLAUDE_CREDENTIALS ?? null,
};

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}
