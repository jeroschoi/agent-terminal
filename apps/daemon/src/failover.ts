import fs from "node:fs";
import path from "node:path";
import type { ClaudeUsageInfo } from "@agent-terminal/protocol";
import { configDirOf, listAccounts } from "./accounts.js";
import type { ClaudeHookPayload } from "./agents.js";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";
import type { Surface } from "./surface.js";
import { trustProjectDir } from "./trust.js";
import type { Workspace, WorkspaceManager } from "./workspace.js";

// 한도 자동 전환(2026-09-23). 켜진 워크스페이스에서 Claude 세션이 사용 한도로 멈추면, 잔량이 남은 다른 계정으로 같은 세션을 이어 간다.
//   신호: StopFailure hook(error=rate_limit). 2026-09-23 Claude Code 2.1.280 실측으로 payload 에 session_id·transcript_path·cwd·error·
//         last_assistant_message 가 실린다. 사용 한도 소진과 일시적인 429 는 error 가 둘 다 rate_limit 이고 문구로만 갈린다:
//           소진  "You've hit your session limit · resets 11:13pm (Asia/Seoul)"
//           일시  "API Error: Server is temporarily limiting requests (not your usage limit) · …"
//   이어 가기: 대화 기록(<configDir>/projects/<cwd 인코딩>/<sessionId>.jsonl)을 대상 계정으로 복사하고 그 계정으로 `claude --resume` 한다.
//         복사 없이 resume 하면 "No conversation found" 이고, 복사하면 대화 내용이 그대로 복원된다(2026-09-23 실측).
// 다른 계정의 한도를 쓰는 기능이라 사람이 켠 워크스페이스에서만 돌고, 세션당 전환 횟수와 대상 계정의 최소 잔량으로 연쇄 소진을 막는다.

// <dataDir>/failover.json 으로 바꿀 수 있는 값. 매 사건마다 다시 읽으므로 데몬을 재시작하지 않아도 반영된다.
export interface FailoverSettings {
  // 한 세션이 계정을 넘겨받을 수 있는 최대 횟수. 넘으면 전환하지 않고 멈춘 채로 둔다.
  maxSwitchesPerSession: number;
  // 대상 계정의 최소 잔량(%). 가장 빡빡한 한도 기준이다. 잔량을 모르는(한 번도 /usage 값을 받지 않은) 계정은 대상에서 뺀다.
  minRemainingPercent: number;
  // 넘겨받아도 되는 계정 이름 목록("default" = 기본 계정). null 이면 등록된 모든 계정.
  accounts: string[] | null;
  // 이어 간 세션에 처음 보내는 프롬프트.
  continuePrompt: string;
}

const DEFAULT_SETTINGS: FailoverSettings = {
  maxSwitchesPerSession: 1,
  minRemainingPercent: 30,
  accounts: null,
  continuePrompt: "직전 턴이 사용 한도 때문에 중단되어 다른 계정으로 세션을 이어 왔습니다. 하던 작업을 이어서 계속해 주세요.",
};
const DEFAULT_ACCOUNT_TOKEN = "default";
const STOP_WAIT_MS = 10_000;
const STOP_POLL_MS = 200;

export function readFailoverSettings(): FailoverSettings {
  const file = path.join(config.dataDir, "failover.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<FailoverSettings>;
    return { ...DEFAULT_SETTINGS, ...raw };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn("failover.json unreadable, using defaults", { file, ...errorInfo(e) });
    return DEFAULT_SETTINGS;
  }
}

// 사용 한도 소진인지. 일시적인 429 까지 전환하면 잠깐 기다리면 풀릴 일에 다른 계정의 한도를 쓰게 된다.
export function isUsageLimit(p: ClaudeHookPayload): boolean {
  if (p.error !== "rate_limit") return false;
  const msg = p.last_assistant_message ?? "";
  return !/not your usage limit/i.test(msg) && /limit/i.test(msg);
}

// 계정의 잔량(%) = 100 - 가장 많이 쓴 한도. 초기화 시각이 지난 한도는 0 으로 본다. 값이 없으면 null(모름).
export function remainingPercent(info: ClaudeUsageInfo | undefined, now = Date.now()): number | null {
  if (!info || !info.limits.length) return null;
  const used = info.limits.map((l) => (l.resetsAt !== null && l.resetsAt <= now ? 0 : l.percent));
  return Math.max(0, 100 - Math.max(...used));
}

// 대상 계정 고르기: 현재 계정을 빼고, 허용 목록·최소 잔량을 통과한 계정 중 잔량이 가장 많은 것.
export function pickTarget(current: string | null, usage: ClaudeUsageInfo[], settings: FailoverSettings): { account: string | null; remaining: number } | null {
  const candidates: (string | null)[] = [null, ...listAccounts().map((a) => a.name)];
  const allowed = (name: string | null) => !settings.accounts || settings.accounts.includes(name ?? DEFAULT_ACCOUNT_TOKEN);
  const ranked = candidates
    .filter((name) => name !== current && allowed(name))
    .map((account) => ({ account, remaining: remainingPercent(usage.find((u) => u.account === account)) }))
    .filter((c): c is { account: string | null; remaining: number } => c.remaining !== null && c.remaining >= settings.minRemainingPercent)
    .sort((a, b) => b.remaining - a.remaining);
  return ranked[0] ?? null;
}

export class AccountFailover {
  // 세션별 전환 횟수. 데몬이 재시작되면 셸도 모두 새로 뜨므로 메모리에만 둔다.
  private switches = new Map<string, number>();
  // 전환 중인 surface. 같은 턴에서 hook 이 겹쳐 와도 한 번만 처리한다.
  private inFlight = new Set<string>();

  constructor(
    private readonly manager: WorkspaceManager,
    private readonly usage: () => ClaudeUsageInfo[],
  ) {}

  // StopFailure hook 하나를 처리한다. 무엇을 했는지(또는 왜 하지 않았는지)를 돌려주고 로그에 남긴다.
  async handle(surfaceId: string, p: ClaudeHookPayload): Promise<string> {
    const outcome = await this.tryFailover(surfaceId, p).catch((e) => { log.error("failover failed", { surfaceId, ...errorInfo(e) }); return "error"; });
    log.info("failover decision", { surfaceId, sessionId: p.session_id, error: p.error, outcome });
    return outcome;
  }

  // 1. 대상 워크스페이스·세션 확인 → 2. 한도 소진·횟수 판정 → 3. 대상 계정 고르기 → 4. 현재 claude 종료 → 5. 대화 기록 복사 → 6. 대상 계정으로 resume
  private async tryFailover(surfaceId: string, p: ClaudeHookPayload): Promise<string> {
    const found = this.locate(surfaceId);
    if (!found) return "unknown-surface";
    const { ws, surface } = found;
    if (!ws.failover) return "disabled";
    if (!isUsageLimit(p)) return "not-usage-limit";
    const agent = surface.agent;
    if (!agent || agent.kind !== "claude" || agent.sessionId !== p.session_id) return "no-attached-session";
    if (!p.transcript_path || !fs.existsSync(p.transcript_path)) return "no-transcript";
    const settings = readFailoverSettings();
    const used = this.switches.get(p.session_id) ?? 0;
    if (used >= settings.maxSwitchesPerSession) return "max-switches";
    const target = pickTarget(ws.claudeAccount, this.usage(), settings);
    if (!target) return "no-target";
    if (this.inFlight.has(surfaceId)) return "in-flight";
    this.inFlight.add(surfaceId);
    try {
      // 종료가 복사보다 먼저다: StopFailure 시점에는 대화 기록이 아직 디스크에 다 쓰이지 않았고(2026-09-23 실측: 복사본 271B, 종료 후 원본 209KB),
      // claude 가 끝나면서 나머지를 쓴다. 복사가 실패해도 원본 계정에 기록이 남아 있으므로 사람이 그 계정에서 resume 할 수 있다.
      if (!(await stopProcess(agent.pid))) return "stop-timeout";
      copyTranscript(p.transcript_path, p.session_id, target.account);
      this.resumeOn(ws, surface, p, target.account);
      this.switches.set(p.session_id, used + 1);
      log.info("failover switched", { workspaceId: ws.id, surfaceId, sessionId: p.session_id, from: ws.claudeAccount, to: target.account, remaining: target.remaining, switches: used + 1 });
      this.manager.setWorkspaceAccount(ws.id, target.account);
      return `switched:${target.account ?? DEFAULT_ACCOUNT_TOKEN}`;
    } finally {
      this.inFlight.delete(surfaceId);
    }
  }

  private locate(surfaceId: string): { ws: Workspace; surface: Surface } | null {
    const surface = this.manager.findSurface(surfaceId);
    const ws = surface ? this.manager.workspaces.get(surface.workspaceId) : undefined;
    return surface && ws ? { ws, surface } : null;
  }

  // 셸에 전환 명령을 입력한다. 셸의 CLAUDE_CONFIG_DIR 도 대상 계정으로 바꿔 두어야, 사람이 이 셸에서 claude 를 다시 띄울 때도 같은 계정이 된다.
  private resumeOn(ws: Workspace, surface: Surface, p: ClaudeHookPayload, target: string | null) {
    const cwd = p.cwd || surface.cwd;
    trustProjectDir(cwd, target);
    const settings = readFailoverSettings();
    const from = ws.claudeAccount ?? "기본";
    const to = target ?? "기본";
    const envCmd = target || process.env.CLAUDE_CONFIG_DIR ? `export CLAUDE_CONFIG_DIR=${quote(configDirOf(target))}` : "unset CLAUDE_CONFIG_DIR";
    const notice = `printf '\\n[agent-terminal] 사용 한도 소진: %s -> %s 계정으로 세션을 이어 갑니다\\n' ${quote(from)} ${quote(to)}`;
    const resume = `${config.failoverClaudeCmd} --resume ${quote(p.session_id!)} ${quote(settings.continuePrompt)}`;
    surface.input(`${notice}; ${envCmd}; ${resume}\r`);
  }
}

// 대화 기록을 대상 계정의 같은 자리(projects/<cwd 인코딩>/)로 복사한다. 원본 계정에서 이어진 최신 기록이 정본이므로 대상에 옛 사본이 있으면 덮어쓴다.
// 세션 이름과 같은 디렉토리(서브에이전트 기록 등)가 있으면 함께 복사한다.
function copyTranscript(src: string, sessionId: string, target: string | null) {
  const projectDir = path.basename(path.dirname(src));
  const dstDir = path.join(configDirOf(target), "projects", projectDir);
  fs.mkdirSync(dstDir, { recursive: true });
  fs.copyFileSync(src, path.join(dstDir, path.basename(src)));
  const sideDir = path.join(path.dirname(src), sessionId);
  if (fs.existsSync(sideDir)) fs.cpSync(sideDir, path.join(dstDir, sessionId), { recursive: true, force: true });
  log.info("failover transcript copied", { from: src, dstDir, target });
}

// 한도에 막힌 claude 를 SIGTERM 으로 끝내고 사라질 때까지 기다린다. 끝나지 않으면 강제로 죽이지 않고 전환을 포기한다(사람이 보고 판단).
async function stopProcess(pid: number): Promise<boolean> {
  try { process.kill(pid, "SIGTERM"); } catch { return true; }
  for (let waited = 0; waited < STOP_WAIT_MS; waited += STOP_POLL_MS) {
    await new Promise((r) => setTimeout(r, STOP_POLL_MS));
    if (!isAlive(pid)) return true;
  }
  log.warn("failover: claude did not exit after SIGTERM", { pid });
  return false;
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 셸 작은따옴표 인용.
function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
