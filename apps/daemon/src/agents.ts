import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, AgentInfo } from "@agent-terminal/protocol";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";
import type { Surface } from "./surface.js";

// Claude Code 가 실행 중인 세션마다 남기는 레지스트리 파일(~/.claude/sessions/<pid>.json)의 우리가 쓰는 필드.
// 내부 형식이라 필드가 없을 수 있으므로 전부 선택 값으로 읽는다.
interface ClaudeRegistryEntry {
  pid?: number;
  sessionId?: string;
  cwd?: string;
  name?: string;
  status?: string;
  waitingFor?: string;
  updatedAt?: number;
  startedAt?: number;
}

type RegistryEntry = ClaudeRegistryEntry & { pid: number; sessionId: string };

// Codex hook(scripts/codex-hook.sh → POST /hook/codex)이 넘겨 주는 페이로드 중 쓰는 필드. 2026-09-11 codex-cli 0.154.0 실측.
// 2026-09-18 codex-cli 0.154.0 `codex exec` 실측: SessionStart{source} · UserPromptSubmit{turn_id, prompt} · Stop{turn_id, stop_hook_active, last_assistant_message},
// 세 사건 모두 transcript_path(~/.codex/sessions/<날짜>/rollout-…-<세션ID>.jsonl)·model·permission_mode 를 싣는다.
export interface CodexHookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  permission_mode?: string;
  turn_id?: string;
  transcript_path?: string;
  prompt?: string;
  last_assistant_message?: string;
}

// Claude Code hook(scripts/claude-hook.sh → POST /hook/claude)이 넘겨 주는 페이로드 중 쓰는 필드. 2026-09-18 실측(claude -p 로 캡처):
// Stop 에는 last_assistant_message 가 그대로 들어 있어 transcript 를 읽지 않아도 답변 본문을 안다. 필드가 없는 버전이면 transcript 로 대체한다.
export interface ClaudeHookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  prompt_id?: string;
  prompt?: string;
  last_assistant_message?: string;
  message?: string;
  notification_type?: string;
  // StopFailure: 턴을 끝낸 API 오류 종류(rate_limit·overloaded·authentication_failed 등). 2026-09-23 Claude Code 2.1.280 실측.
  error?: string;
  // PreToolUse(matcher AskUserQuestion): tool_input.questions[{question, header, options[{label, description}], multiSelect}] (2026-09-18 실측)
  tool_name?: string;
  tool_input?: { questions?: { question?: string; header?: string; multiSelect?: boolean; options?: { label?: string; description?: string }[] }[] };
}

// hook 이름 → 밖으로 흘려보내는 사건 이름. 목록에 없는 hook(PreToolUse 등)은 보고해도 무시한다.
const CLAUDE_EVENT: Record<string, AgentEvent["event"]> = {
  SessionStart: "session_start", UserPromptSubmit: "prompt", Stop: "stop", Notification: "notification", SessionEnd: "session_end",
  // PreToolUse 는 AskUserQuestion 일 때만 받는다(reportClaude 에서 tool_name 확인). 다른 도구는 422.
  PreToolUse: "ask",
};
// 답변 본문 상한. Slack 등으로 나가는 크기이지 transcript 자체의 상한은 아니다.
const MAX_EVENT_TEXT = 200_000;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

// hook 사건 → 뱃지 상태. SessionStart 직후는 프롬프트를 기다리는 idle, 턴이 시작되면 busy, 승인 요청은 waiting, Stop 은 idle.
const CODEX_STATUS: Record<string, AgentInfo["status"]> = {
  SessionStart: "idle", UserPromptSubmit: "busy", PreToolUse: "busy", PostToolUse: "busy", SubagentStart: "busy", SubagentStop: "busy",
  PermissionRequest: "waiting", Stop: "idle",
};

// Codex hook → 밖으로 흘려보내는 사건 이름(Claude 와 같은 어휘). 목록에 없는 hook 은 상태만 갱신한다.
const CODEX_EVENT: Record<string, AgentEvent["event"]> = { SessionStart: "session_start", UserPromptSubmit: "prompt", Stop: "stop", PermissionRequest: "notification" };
const STATUSES = new Set<AgentInfo["status"]>(["busy", "idle", "waiting"]);
const WATCH_DEBOUNCE_MS = 300;
const POLL_MS = 10_000;
const MAX_ANCESTOR_HOPS = 20;

// 에이전트 세션 레지스트리를 감시해 각 세션을 surface 에 묶는다.
// 매핑 근거는 프로세스 조상 사슬이다: claude(pid) → zsh(surface 셸) → 데몬. 다른 프로세스의 env 는 macOS 가 읽지 못하게 막지만
// ppid 는 읽히므로, 레지스트리의 pid 에서 부모를 따라 올라가다 surface 셸 pid 를 만나면 그 surface 의 세션으로 본다.
export class AgentTracker {
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private refreshing = false;
  private queued = false;
  // 마지막으로 브로드캐스트한 매핑(surfaceId → 직렬화한 AgentInfo). 바뀐 것이 없으면 state 를 다시 뿌리지 않는다.
  private last = new Map<string, string>();
  // Codex 는 레지스트리 파일이 없어 hook 보고로만 안다. surfaceId → 마지막 보고. pid 가 죽으면 refresh 에서 걷어낸다.
  private codex = new Map<string, AgentInfo>();
  // hook 이 마지막으로 알려 준 transcript 경로(surfaceId → {sessionId, path}). 관찰자가 세션 기록을 읽는 1순위 근거다(2026-09-22).
  // 레지스트리에는 경로가 없고, 경로 규칙(<configDir>/projects/<cwd 인코딩>/<sessionId>.jsonl)은 내부 형식이라 hook 값을 우선한다.
  private transcripts = new Map<string, { sessionId: string; path: string }>();

  constructor(
    private readonly surfaces: () => Iterable<Surface>,
    private readonly onChange: () => void,
  ) {}

  start() {
    const dir = config.claudeSessionsDir;
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 세션이 뜨거나 끝나면 파일이 생기거나 지워지고, 상태가 바뀌면 덮어써진다 → 디렉토리 감시 하나로 전부 잡힌다.
      this.watcher = fs.watch(dir, () => this.schedule());
      this.watcher.on("error", (e) => log.warn("agent registry watch error", { dir, ...errorInfo(e) }));
    } catch (e) {
      log.warn("agent registry watch unavailable, polling only", { dir, ...errorInfo(e) });
    }
    // 감시 이벤트가 누락되거나(rename 폭주 등) 셸이 새로 떠서 매핑이 달라질 때를 위한 백스톱.
    this.timer = setInterval(() => void this.refresh(), POLL_MS);
    this.timer.unref();
    log.info("agent tracker started", { dir, pollMs: POLL_MS });
    void this.refresh();
  }

  // hook 이 알려 준 transcript 경로를 기억한다. 처음 알게 됐거나 세션·경로가 바뀌었으면 매핑이 그대로여도 알린다 —
  // 재시작 뒤 되살리기 기록(resume.ts)이 그 경로를 싣고, 파일이 없는 세션은 되살리지 않기 위해서다(2026-11-05).
  private rememberTranscript(surfaceId: string, sessionId: string, path: string) {
    const prev = this.transcripts.get(surfaceId);
    this.transcripts.set(surfaceId, { sessionId, path });
    if (!prev || prev.sessionId !== sessionId || prev.path !== path) this.onChange();
  }

  // 관찰자용: 이 surface 의 세션 transcript 경로. hook 이 알려 준 것이 지금 붙은 세션의 것일 때만 돌려준다.
  transcriptOf(surfaceId: string, sessionId: string | undefined): string | undefined {
    const t = this.transcripts.get(surfaceId);
    return t && (!sessionId || t.sessionId === sessionId) ? t.path : undefined;
  }

  stop() {
    this.watcher?.close();
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
  }

  // 외부 사건(surface 생성·종료)에도 곧 다시 매핑한다.
  schedule() {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.refresh(), WATCH_DEBOUNCE_MS);
  }

  // Codex hook 보고. surface 는 hook 이 물려받은 AT_SURFACE_ID, pid 는 hook 의 부모(codex 프로세스)다.
  // 상태(뱃지)를 갱신하고, Claude 와 같은 사건(prompt·stop·notification·session_start)도 만들어 돌려준다 — Slack 다리가 Codex 답변을 받는 경로(2026-09-18).
  reportCodex(surfaceId: string, pid: number, p: CodexHookPayload): { accepted: boolean; event: AgentEvent | null } {
    const event = p.hook_event_name ?? "";
    const status = CODEX_STATUS[event];
    if (!status || typeof p.session_id !== "string" || !Number.isInteger(pid) || pid <= 1) return { accepted: false, event: null };
    // 살아 있는 다른 Codex 가 이미 붙어 있는 surface 에 곁가지 pid 가 보고하면(스크립트가 띄운 codex exec 등) 무시한다 — Claude 가드와 같은 이유.
    const surface = [...this.surfaces()].find((s) => s.id === surfaceId);
    const attached = this.codex.get(surfaceId);
    if (attached && attached.pid !== pid && isAlive(attached.pid)) {
      log.debug("codex hook from a side process ignored", { surfaceId, pid, attachedPid: attached.pid, event, sessionId: p.session_id });
      return { accepted: false, event: null };
    }
    const prev = this.codex.get(surfaceId);
    this.codex.set(surfaceId, {
      kind: "codex",
      pid,
      sessionId: p.session_id,
      name: prev?.sessionId === p.session_id && prev.name ? prev.name : codexThreadName(p.session_id),
      status,
      waitingFor: status === "waiting" ? p.tool_name ?? "permission" : null,
      cwd: p.cwd ?? "",
      updatedAt: Date.now(),
    });
    if (p.transcript_path) this.rememberTranscript(surfaceId, p.session_id, p.transcript_path);
    log.debug("codex hook", { surfaceId, pid, event, sessionId: p.session_id, tool: p.tool_name, keys: Object.keys(p as object) });
    this.schedule();
    const kind = CODEX_EVENT[event];
    if (!kind || !surface) return { accepted: true, event: null };
    const out: AgentEvent = { t: "agent.event", surfaceId, workspaceId: surface.workspaceId, kind: "codex", event: kind, sessionId: p.session_id, cwd: p.cwd ?? "", at: Date.now() };
    if (p.turn_id) out.promptId = p.turn_id;
    if (p.transcript_path) out.transcriptPath = p.transcript_path;
    if (kind === "prompt" && typeof p.prompt === "string") out.prompt = p.prompt.slice(0, MAX_EVENT_TEXT);
    if (kind === "stop") out.text = (p.last_assistant_message ?? lastCodexText(p.transcript_path)).slice(0, MAX_EVENT_TEXT);
    if (kind === "notification") { out.message = `권한 요청: ${p.tool_name ?? "도구"}`; out.notificationType = "permission_prompt"; }
    return { accepted: true, event: out };
  }

  // Claude Code hook 보고. 상태는 레지스트리 파일이 곧 알려 주므로 여기서는 사건만 만들어 돌려주고(서버가 브로드캐스트) 레지스트리 재읽기를 앞당긴다.
  reportClaude(surfaceId: string, pid: number, p: ClaudeHookPayload): AgentEvent | null {
    const event = CLAUDE_EVENT[p.hook_event_name ?? ""];
    if (!event || typeof p.session_id !== "string" || !Number.isInteger(pid) || pid <= 1) return null;
    const surface = [...this.surfaces()].find((s) => s.id === surfaceId);
    if (!surface) return null;
    // 이 surface 에 살아 있는 Claude 가 이미 붙어 있으면 그 프로세스의 hook 만 받는다. surface 안에서 곁가지로 뜬
    // `claude -p`(hook·스크립트가 띄운 채점기 등)는 AT_SURFACE_ID 를 물려받아 같은 surface 로 보고하므로, 받으면
    // 그 세션의 사건이 되어 Slack 다리 같은 구독자에게 남의 대화로 흘러간다 (2026-09-18 실측).
    const attached = surface.agent;
    if (attached && attached.kind === "claude" && attached.pid !== pid && isAlive(attached.pid)) {
      log.debug("claude hook from a side process ignored", { surfaceId, pid, attachedPid: attached.pid, event, sessionId: p.session_id });
      return null;
    }
    const out: AgentEvent = { t: "agent.event", surfaceId, workspaceId: surface.workspaceId, kind: "claude", event, sessionId: p.session_id, cwd: p.cwd ?? "", at: Date.now() };
    if (p.transcript_path) this.rememberTranscript(surfaceId, p.session_id, p.transcript_path);
    // 세션이 일하는 디렉토리. 세션 안에서 cd 하면 다음 hook 의 cwd 가 바뀌어 따라온다(transcript 로 확인, 2026-10-07).
    if (event === "session_end") surface.setAgentCwd(null);
    else if (typeof p.cwd === "string" && p.cwd.startsWith("/")) surface.setAgentCwd(p.cwd);
    if (p.prompt_id) out.promptId = p.prompt_id;
    if (p.transcript_path) out.transcriptPath = p.transcript_path;
    if (event === "prompt" && typeof p.prompt === "string") out.prompt = p.prompt.slice(0, MAX_EVENT_TEXT);
    if (event === "stop") out.text = (p.last_assistant_message ?? lastAssistantText(p.transcript_path)).slice(0, MAX_EVENT_TEXT);
    if (event === "notification") { if (p.message) out.message = p.message; if (p.notification_type) out.notificationType = p.notification_type; }
    if (event === "ask") {
      if (p.tool_name !== "AskUserQuestion") return null;
      out.questions = (p.tool_input?.questions ?? []).map((q) => ({
        question: q.question ?? "", header: q.header, multiSelect: q.multiSelect,
        options: (q.options ?? []).map((o) => ({ label: o.label ?? "", description: o.description })),
      }));
    }
    log.info("claude hook", { surfaceId, pid, event, sessionId: p.session_id, promptId: p.prompt_id, textLength: out.text?.length, notificationType: out.notificationType });
    this.schedule();
    return out;
  }

  // 1. 레지스트리 읽기 → 2. 살아 있는 pid 만 남기기 → 3. 조상 사슬로 surface 매핑 → 4. Codex 보고와 병합 → 5. 달라졌으면 surface 에 반영·브로드캐스트
  async refresh() {
    if (this.refreshing) { this.queued = true; return; }
    this.refreshing = true;
    try {
      const entries = readClaudeRegistry(config.claudeSessionsDir).filter((e) => isAlive(e.pid));
      const surfaces = [...this.surfaces()].filter((s) => s.pid !== null);
      const mapping = surfaces.length && entries.length ? await mapToSurfaces(entries, surfaces) : new Map<string, AgentInfo>();
      // Codex: 죽은 프로세스의 보고는 버리고, 한 surface 에 Claude 와 Codex 가 같이 있으면 더 최근에 갱신된 쪽을 보인다.
      for (const [surfaceId, info] of [...this.codex]) {
        if (!isAlive(info.pid)) { this.codex.delete(surfaceId); continue; }
        const other = mapping.get(surfaceId);
        if (!other || other.updatedAt < info.updatedAt) mapping.set(surfaceId, info);
      }
      this.apply(surfaces, mapping);
    } catch (e) {
      log.error("agent refresh failed", errorInfo(e));
    } finally {
      this.refreshing = false;
      if (this.queued) { this.queued = false; this.schedule(); }
    }
  }

  private apply(surfaces: Surface[], mapping: Map<string, AgentInfo>) {
    let changed = false;
    for (const s of surfaces) {
      const next = mapping.get(s.id) ?? null;
      const key = next ? JSON.stringify(next) : "";
      if ((this.last.get(s.id) ?? "") === key) continue;
      changed = true;
      this.last.set(s.id, key);
      const prev = s.agent;
      s.agent = next;
      if (!prev && next) log.info("agent session attached", { surfaceId: s.id, kind: next.kind, pid: next.pid, sessionId: next.sessionId, name: next.name, status: next.status });
      else if (prev && !next) { log.info("agent session gone", { surfaceId: s.id, kind: prev.kind, pid: prev.pid, sessionId: prev.sessionId }); s.setAgentCwd(null); }
      else if (prev && next && (prev.status !== next.status || prev.sessionId !== next.sessionId)) log.debug("agent session changed", { surfaceId: s.id, status: next.status, waitingFor: next.waitingFor, sessionId: next.sessionId });
    }
    // 사라진 surface 의 기록은 정리한다.
    const live = new Set(surfaces.map((s) => s.id));
    for (const id of [...this.last.keys()]) if (!live.has(id)) this.last.delete(id);
    for (const id of [...this.transcripts.keys()]) if (!live.has(id)) this.transcripts.delete(id);
    if (changed) this.onChange();
  }
}

// Codex rollout(JSONL) 꼬리에서 마지막 assistant 메시지 텍스트를 모은다 — Stop 페이로드에 last_assistant_message 가 없는 버전용 대체 경로.
//   레코드: {"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"…"}]}}
function lastCodexText(transcriptPath?: string): string {
  if (!transcriptPath) return "";
  try {
    const lines = fs.readFileSync(transcriptPath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line) continue;
      const rec = JSON.parse(line) as { type?: string; payload?: { type?: string; role?: string; content?: { type?: string; text?: string }[] } };
      if (rec.type !== "response_item" || rec.payload?.type !== "message" || rec.payload.role !== "assistant") continue;
      return (rec.payload.content ?? []).filter((c) => c.type === "output_text" && typeof c.text === "string").map((c) => c.text).join("\n");
    }
  } catch (e) {
    log.debug("codex rollout read failed", { transcriptPath, ...errorInfo(e) });
  }
  return "";
}

function readClaudeRegistry(dir: string): RegistryEntry[] {
  let files: string[];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: RegistryEntry[] = [];
  for (const f of files) {
    try {
      const e = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as ClaudeRegistryEntry;
      if (typeof e.pid === "number" && typeof e.sessionId === "string") out.push(e as RegistryEntry);
    } catch {
      // 쓰는 도중 읽었거나 형식이 다른 파일. 다음 갱신에서 다시 읽는다.
    }
  }
  return out;
}

// Codex 세션 이름: ~/.codex/session_index.jsonl 의 thread_name (없으면 null → 뱃지는 sessionId 앞 8자).
function codexThreadName(sessionId: string): string | null {
  const file = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "session_index.jsonl");
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.includes(sessionId)) continue;
      const row = JSON.parse(line) as { id?: string; thread_name?: string };
      if (row.id === sessionId && row.thread_name) return row.thread_name;
    }
  } catch { /* 인덱스 없음 */ }
  return null;
}

// Stop 페이로드에 last_assistant_message 가 없을 때의 대체: transcript(JSONL) 꼬리에서 마지막 사용자 프롬프트 이후의 assistant 텍스트 블록을 모은다.
// 도구 결과(tool_result)만 담긴 user 항목은 턴 경계가 아니다.
function lastAssistantText(transcriptPath: string | undefined): string {
  if (!transcriptPath) return "";
  let tail: string;
  try {
    const size = fs.statSync(transcriptPath).size;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    tail = buf.toString("utf8");
  } catch (e) {
    log.warn("transcript unreadable", { transcriptPath, ...errorInfo(e) });
    return "";
  }
  const texts: string[] = [];
  for (const line of tail.split("\n").reverse()) {
    let row: { type?: string; message?: { content?: unknown } };
    try { row = JSON.parse(line); } catch { continue; }
    const content = row.message?.content;
    const blocks = Array.isArray(content) ? (content as { type?: string; text?: string }[]) : [];
    if (row.type === "user" && !(blocks.length && blocks.every((b) => b.type === "tool_result"))) break;
    if (row.type === "assistant") for (const b of blocks.reverse()) if (b.type === "text" && b.text) texts.push(b.text);
  }
  return texts.reverse().join("\n\n");
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 전체 프로세스의 pid→ppid 표를 한 번 읽는다 (macOS 에 /proc 이 없어 ps 를 쓴다).
function readParentTable(): Promise<Map<number, number>> {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-axo", "pid=,ppid="], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const table = new Map<number, number>();
      if (err) { log.warn("ps failed", errorInfo(err)); return resolve(table); }
      for (const line of stdout.split("\n")) {
        const m = line.trim().match(/^(\d+)\s+(\d+)$/);
        if (m) table.set(Number(m[1]), Number(m[2]));
      }
      resolve(table);
    });
  });
}

// 각 레지스트리 항목의 조상 사슬에서 surface 셸 pid 를 찾는다. 한 surface 에 세션이 둘이면(중첩 실행 등) 최근에 갱신된 것을 고른다.
async function mapToSurfaces(entries: RegistryEntry[], surfaces: Surface[]): Promise<Map<string, AgentInfo>> {
  const parents = await readParentTable();
  const byShellPid = new Map<number, Surface>();
  for (const s of surfaces) if (s.pid !== null) byShellPid.set(s.pid, s);
  const result = new Map<string, AgentInfo>();
  for (const e of entries) {
    const surface = findOwningSurface(e.pid, parents, byShellPid);
    if (!surface) continue;
    const info = toAgentInfo(e);
    const prev = result.get(surface.id);
    if (!prev || prev.updatedAt < info.updatedAt) result.set(surface.id, info);
  }
  return result;
}

function findOwningSurface(pid: number, parents: Map<number, number>, byShellPid: Map<number, Surface>): Surface | undefined {
  let cur: number | undefined = pid;
  for (let hop = 0; cur !== undefined && cur > 1 && hop < MAX_ANCESTOR_HOPS; hop++) {
    const s = byShellPid.get(cur);
    if (s) return s;
    cur = parents.get(cur);
  }
  return undefined;
}

function toAgentInfo(e: RegistryEntry): AgentInfo {
  const status = e.status && STATUSES.has(e.status as AgentInfo["status"]) ? (e.status as AgentInfo["status"]) : "unknown";
  return {
    kind: "claude",
    pid: e.pid,
    sessionId: e.sessionId,
    name: e.name ?? null,
    status,
    waitingFor: status === "waiting" ? e.waitingFor ?? null : null,
    cwd: e.cwd ?? "",
    updatedAt: e.updatedAt ?? e.startedAt ?? 0,
  };
}
