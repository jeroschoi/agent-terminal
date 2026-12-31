import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ObserverMessage } from "@agent-terminal/protocol";
import { accountConfigDir } from "./accounts.js";
import type { AgentTracker } from "./agents.js";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";
import type { Store } from "./store.js";
import { excerptOf, redact } from "./transcript.js";
import type { WorkspaceManager } from "./workspace.js";

// 관찰자(2026-09-22). 워크스페이스에서 돌고 있는 에이전트 세션의 transcript 를 읽어, 그 기록만 근거로 사용자의 질문에 답하는
// 별도 대화다. aside(vignesh07/aside) 의 "대시보드는 상태를 보여 주지만 관찰자는 작업에 대한 두 번째 대화 컨텍스트를 준다" 를 옮긴 것.
// 지키는 원칙: 관찰 대상 세션에는 아무것도 넣지 않는다(입력·resume 금지). 관찰자는 자기만의 `claude -p` 세션을 워크스페이스마다 하나 갖고
// --resume 으로 이어 가므로 후속 질문에 기억이 있다. 매 질문마다 최신 기록 발췌를 다시 넣는다(관찰 대상은 그 사이에도 진행되므로).
//
// 비용: 질문 하나 = 관찰자 모델 호출 하나. 기본 관찰자 계정은 그 워크스페이스의 계정, 모델은 haiku. <dataDir>/observer.json 으로 바꾼다.
//   { "account": "work" | null, "model": "haiku", "maxTurns": 40, "maxChars": 24000 }
// transcript 발췌·비밀 마스킹은 transcript.ts 에 있다(재시작 인계 메모 at snapshot --summarize 와 공유, 2026-11-06).
const DEFAULT_MODEL = "haiku";
const DEFAULT_MAX_TURNS = 40;
const DEFAULT_MAX_CHARS = 24_000;
const TIMEOUT_MS = 180_000;
const MAX_ANSWER = 60_000;

interface ObserverConfig { account?: string | null; model?: string; maxTurns?: number; maxChars?: number }

const SYSTEM_PROMPT = [
  "당신은 코딩 에이전트 세션의 관찰자입니다. 사용자는 세션을 조종하는 사람이고, 지금 세션 밖에서 당신에게 묻고 있습니다.",
  "아래에 그 세션의 최근 기록 발췌가 주어집니다. 기록에 있는 사실만 근거로 답하고, 기록에 없으면 모른다고 말하세요.",
  "세션에 지시하거나 파일을 고치거나 명령을 실행하지 마세요. 도구를 쓰지 말고 텍스트로만 답하세요.",
  "짧고 구체적으로, 한국어로 답합니다. 파일·명령·오류 메시지는 기록에 적힌 그대로 인용합니다.",
  "응답 시각 스탬프 같은 형식 규칙은 적용하지 않습니다.",
].join(" ");

export class Observer {
  // 워크스페이스마다 동시에 하나만 답한다.
  private busy = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly manager: WorkspaceManager,
    private readonly agents: AgentTracker,
    private readonly broadcast: (workspaceId: string, messages: ObserverMessage[], busy: boolean) => void,
  ) {}

  thread(workspaceId: string): { messages: ObserverMessage[]; busy: boolean } {
    const messages = this.store.listObserverMessages(workspaceId).map((r) => ({
      id: r.id, role: r.role as ObserverMessage["role"], text: r.text, at: r.at, status: r.status as ObserverMessage["status"],
      account: r.account, model: r.model ?? undefined,
    }));
    return { messages, busy: this.busy.has(workspaceId) };
  }

  clear(workspaceId: string) {
    this.store.clearObserver(workspaceId);
    log.info("observer cleared", { workspaceId });
    this.emit(workspaceId);
  }

  // 1. 워크스페이스·세션 확인 → 2. 질문과 pending 답을 저장·방송 → 3. transcript 발췌 + 마스킹 → 4. 관찰자 모델 호출 → 5. 답 저장·방송
  async ask(workspaceId: string, question: string): Promise<void> {
    const ws = this.manager.workspaces.get(workspaceId);
    if (!ws) throw new Error(`워크스페이스가 없습니다: ${workspaceId}`);
    if (this.busy.has(workspaceId)) throw new Error("관찰자가 아직 이전 질문에 답하는 중입니다");
    const cfg = readObserverConfig();
    const account = cfg.account === undefined ? ws.claudeAccount : cfg.account;
    const model = cfg.model ?? DEFAULT_MODEL;
    const now = Date.now();
    const answerId = randomUUID();
    this.store.insertObserverMessage({ id: randomUUID(), workspace_id: workspaceId, role: "user", text: question, at: now, status: "done", account: null, model: null });
    this.store.insertObserverMessage({ id: answerId, workspace_id: workspaceId, role: "observer", text: "", at: now + 1, status: "pending", account, model });
    this.busy.add(workspaceId);
    this.emit(workspaceId);
    try {
      const located = this.locateTranscript(ws.id);
      const excerpt = located ? redact(excerptOf(located.path, cfg.maxTurns ?? DEFAULT_MAX_TURNS, cfg.maxChars ?? DEFAULT_MAX_CHARS)) : "";
      const prompt = buildPrompt(ws.name, located, excerpt, question);
      const session = this.store.getObserverSession(workspaceId);
      const resume = session && session.account === account && session.model === model ? session.session_id : null;
      const sessionId = resume ?? randomUUID();
      log.info("observer ask", { workspaceId, account, model, resume: !!resume, transcript: located?.path, excerptChars: excerpt.length, question: question.slice(0, 200) });
      const answer = await runObserver({ prompt, model, account, sessionId, resume: !!resume });
      this.store.setObserverSession({ workspace_id: workspaceId, session_id: answer.sessionId ?? sessionId, account, model });
      this.store.finishObserverMessage(answerId, answer.text.slice(0, MAX_ANSWER), "done");
      log.info("observer answered", { workspaceId, chars: answer.text.length, sessionId: answer.sessionId ?? sessionId });
    } catch (e) {
      log.error("observer failed", { workspaceId, ...errorInfo(e) });
      this.store.finishObserverMessage(answerId, `실패: ${(e as Error).message}`, "error");
    } finally {
      this.busy.delete(workspaceId);
      this.emit(workspaceId);
    }
  }

  private emit(workspaceId: string) {
    const t = this.thread(workspaceId);
    this.broadcast(workspaceId, t.messages, t.busy);
  }

  // transcript 찾기: hook 이 알려 준 경로 > 경로 규칙으로 만든 현재 세션 파일 > 그 디렉토리에서 가장 최근 파일(세션이 끝난 뒤에도 물을 수 있게).
  // 세션 기록 찾기(transcriptSearch)도 같은 파일을 쓴다.
  locateTranscript(workspaceId: string): Located | null {
    const ws = this.manager.workspaces.get(workspaceId);
    if (!ws) return null;
    const surface = ws.surfaces.values().next().value;
    const agent = surface?.agent ?? null;
    if (surface) {
      const reported = this.agents.transcriptOf(surface.id, agent?.sessionId);
      if (reported && fs.existsSync(reported)) return { path: reported, kind: agent?.kind ?? "claude", live: !!agent };
    }
    const dir = projectsDir(ws.claudeAccount, agent?.cwd || surface?.cwd || ws.cwd);
    if (agent?.kind === "claude") {
      const file = path.join(dir, `${agent.sessionId}.jsonl`);
      if (fs.existsSync(file)) return { path: file, kind: "claude", live: true };
    }
    const latest = newestJsonl(dir);
    return latest ? { path: latest, kind: "claude", live: false } : null;
  }
}

interface Located { path: string; kind: "claude" | "codex"; live: boolean }

function readObserverConfig(): ObserverConfig {
  try { return JSON.parse(fs.readFileSync(path.join(config.dataDir, "observer.json"), "utf8")) as ObserverConfig; } catch { return {}; }
}

// Claude Code 의 대화 기록 디렉토리: <configDir>/projects/<cwd 의 영숫자 외 글자를 '-' 로 바꾼 이름>/ (2026-09-22 실측: /Users/me/x → -Users-me-x).
function projectsDir(account: string | null, cwd: string): string {
  const configDir = account ? accountConfigDir(account) : (process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"));
  return path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

function newestJsonl(dir: string): string | null {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f));
    let best: { file: string; mtime: number } | null = null;
    for (const file of files) { const m = fs.statSync(file).mtimeMs; if (!best || m > best.mtime) best = { file, mtime: m }; }
    return best?.file ?? null;
  } catch { return null; }
}

// ---- 프롬프트와 실행 ---------------------------------------------------------------------------------------

function buildPrompt(workspaceName: string, located: Located | null, excerpt: string, question: string): string {
  const head = located
    ? `워크스페이스 "${workspaceName}" 의 ${located.kind === "codex" ? "Codex" : "Claude Code"} 세션 기록 발췌${located.live ? "(세션 진행 중)" : "(세션이 끝났거나 붙어 있지 않음 · 마지막 기록)"}:`
    : `워크스페이스 "${workspaceName}" 에는 아직 읽을 수 있는 세션 기록이 없습니다. 이 사실을 말하고, 질문에 기록 없이 답할 수 있으면 그렇게 답하세요.`;
  return `${head}\n\n<transcript>\n${excerpt || "(없음)"}\n</transcript>\n\n질문: ${question}`;
}

// 관찰자 자식 프로세스의 환경: 셸의 API 키·토큰 변수를 빼고(관찰자가 뜻밖의 자격증명을 쓰지 않게), surface 식별자도 뺀다(hook 이
// 어느 surface 의 사건으로 보고하지 않게). 관찰자 계정이 있으면 CLAUDE_CONFIG_DIR 로 물려준다.
function observerEnv(account: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD)/i.test(k) && !/^(HOME|PATH)$/.test(k)) continue;
    if (k.startsWith("AT_") || k === "CLAUDE_CONFIG_DIR" || k === "CLAUDECODE") continue;
    env[k] = v;
  }
  if (account) env.CLAUDE_CONFIG_DIR = accountConfigDir(account);
  env.AT_OBSERVER = "1";
  return env;
}

interface RunArgs { prompt: string; model: string; account: string | null; sessionId: string; resume: boolean }

// `claude -p` 를 띄워 JSON 결과를 받는다. 프롬프트는 stdin 으로 넣는다(인자 길이 제한 회피). 첫 질문은 --session-id 로 관찰자 세션을 만들고,
// 그 뒤는 --resume 으로 잇는다. cwd 는 데이터 디렉토리의 observer/ 라 프로젝트 CLAUDE.md 를 읽지 않는다.
// 시스템 프롬프트는 --append 가 아니라 --system-prompt 로 통째로 바꾼다(2026-09-22 실측): append 면 기본 프롬프트가 남아 "파일을 확인해 드릴까요"
// 처럼 코딩 에이전트로 되돌아가고, 사용자 CLAUDE.md 의 응답 형식 규칙(시각 스탬프)까지 답에 섞여 들어왔다. 교체하면 둘 다 사라진다.
function runObserver(a: RunArgs): Promise<{ text: string; sessionId: string | null }> {
  const cwd = path.join(config.dataDir, "observer");
  fs.mkdirSync(cwd, { recursive: true });
  const args = ["-p", "--output-format", "json", "--model", a.model, "--system-prompt", SYSTEM_PROMPT, a.resume ? "--resume" : "--session-id", a.sessionId];
  return new Promise((resolve, reject) => {
    const child = spawn(config.observerCmd, args, { cwd, env: observerEnv(a.account), stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`관찰자가 ${TIMEOUT_MS / 1000}초 안에 답하지 않았습니다`)); }, TIMEOUT_MS);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      const parsed = parseResult(stdout);
      if (parsed && !parsed.isError) return resolve({ text: parsed.text, sessionId: parsed.sessionId });
      const reason = parsed?.text || stderr.trim().split("\n").slice(-3).join(" ") || stdout.trim().slice(-300) || `exit ${code}`;
      reject(new Error(reason.slice(0, 500)));
    });
    child.stdin.end(a.prompt);
  });
}

// `claude -p --output-format json` 의 결과: {"type":"result","subtype":"success","is_error":false,"result":"…","session_id":"…"}.
function parseResult(stdout: string): { text: string; sessionId: string | null; isError: boolean } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const j = JSON.parse(trimmed) as { type?: string; result?: unknown; session_id?: unknown; is_error?: unknown };
    if (j.type !== "result") return null;
    return { text: typeof j.result === "string" ? j.result : JSON.stringify(j.result ?? ""), sessionId: typeof j.session_id === "string" ? j.session_id : null, isError: j.is_error === true };
  } catch { return null; }
}
