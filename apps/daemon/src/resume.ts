import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { handoffFile } from "./handoff.js";
import { errorInfo, log } from "./log.js";
import type { Workspace } from "./workspace.js";

// 데몬이 재시작해도 에이전트 세션을 이어 가기 위한 기록(<dataDir>/resume.json). 2026-11-05 사용자 요청.
// 워크스페이스 목록은 state.db 로 되살아나지만 그 셸 안에서 돌던 Claude/Codex 세션은 PTY 와 함께 죽는다. 대화 내용 자체는
// Claude Code 가 transcript(<configDir>/projects/<cwd 인코딩>/<세션>.jsonl)에 계속 쓰고 있으므로 따로 백업하지 않는다.
// 이 파일은 "어느 워크스페이스(surface)에 어느 세션이 붙어 있었나" 만 들고 있고, 기동 때 그 surface 의 첫 명령을
// `claude --resume <세션> '<이어가기 글>'` 로 띄워 세션이 지난 작업을 요약하고 이어 가게 한다.
//
// 쓰는 시점: 에이전트 매핑(세션 붙음·바뀜·사라짐)이 바뀔 때마다. 종료 신호 때 쓰지 않는다 — SIGKILL·패닉에는 그 기회가 없고,
// 정상 종료 때는 추적기를 먼저 멈추므로(index.ts) 셸을 죽이면서 "세션 사라짐" 으로 파일을 비우는 일도 없다.
// 사용자가 /exit 로 세션을 끝내면 매핑이 사라져 항목이 지워지므로, 끝낸 세션을 재시작 때 되살리지 않는다.
//
// 인계 메모(2026-11-06, handoff.ts): 종료 전에 `at snapshot --summarize` 가 세션마다 요약을 <dataDir>/handoff/<세션>.md 로 적어 두면,
// 기록이 지워졌거나 --resume 이 곧바로 실패한 세션은 그 메모를 첫 글로 한 새 세션으로 뜬다(commandFor).

export interface ResumeEntry {
  workspaceId: string;
  surfaceId: string;
  kind: "claude" | "codex";
  sessionId: string;
  name: string | null;
  // 세션이 일하던 디렉토리. `claude --resume` 는 그 디렉토리의 기록만 찾으므로 셸 디렉토리와 다르면 cd 하고 띄운다.
  cwd: string;
  // 워크스페이스의 Claude 계정(null = 기본). 기록이 그 계정 디렉토리에 있으므로 같은 계정으로 띄워야 한다.
  account: string | null;
  // hook 이 알려 준 transcript 경로(모르면 null). 알고 있는데 파일이 없으면 되살리지 않는다.
  transcriptPath: string | null;
  status: string;
  updatedAt: number;
}

// 사용자가 손으로 고칠 수 있는 설정은 같은 파일 머리에 둔다(데몬이 다시 쓸 때 보존).
export interface ResumeFile {
  enabled?: boolean;
  prompt?: string;
  staggerMs?: number;
  savedAt?: string;
  sessions: ResumeEntry[];
}

export const DEFAULT_PROMPT =
  "agent-terminal 이 재시작되어 이 세션을 --resume 으로 다시 열었습니다. 직전까지 하던 작업과 남은 작업을 짧게 요약해 주세요. " +
  "진행 중이던 작업은 바로 이어서 하지 말고, 이어 갈지 물어본 뒤 지시를 기다려 주세요.";
const DEFAULT_STAGGER_MS = 700;
const WRITE_DEBOUNCE_MS = 500;
// `claude --resume` 이 이 시간 안에 0 이 아닌 코드로 끝나면 "열지 못한 것" 으로 보고 인계 메모로 넘어간다(2026-11-06 실측: 없는 세션 ID 는 즉시 exit 1).
// 더 오래 돈 뒤의 비정상 종료는 사용자가 쓰다가 끝낸 것일 수 있으므로 새 세션을 띄우지 않는다.
const FALLBACK_WINDOW_S = 30;
// 인계 메모가 이보다 오래됐으면 쓰지 않는다 — 지난 재시작 때 만든 메모가 그 뒤 며칠의 작업을 모른 채 새 세션의 첫 글이 되는 일을 막는다.
const HANDOFF_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export class ResumeTracker {
  private readonly file: string;
  private settings: Pick<ResumeFile, "enabled" | "prompt" | "staggerMs"> = {};
  private entries = new Map<string, ResumeEntry>();
  private lastWritten = "";
  private timer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "resume.json");
    this.load();
  }

  get enabled(): boolean { return this.settings.enabled !== false && process.env.AT_RESUME !== "0"; }
  get prompt(): string { return this.settings.prompt ?? DEFAULT_PROMPT; }
  get staggerMs(): number { return this.settings.staggerMs ?? DEFAULT_STAGGER_MS; }

  // 기동 때 한 번 읽는다. 깨진 파일은 비어 있는 것으로 본다(세션은 못 살리지만 데몬은 뜬다).
  private load() {
    let parsed: ResumeFile | null = null;
    try { parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as ResumeFile; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn("resume file unreadable, starting without it", { file: this.file, ...errorInfo(e) });
    }
    if (!parsed || typeof parsed !== "object") return;
    this.settings = { enabled: parsed.enabled, prompt: parsed.prompt, staggerMs: parsed.staggerMs };
    for (const e of Array.isArray(parsed.sessions) ? parsed.sessions : []) {
      if (typeof e?.workspaceId === "string" && typeof e.sessionId === "string" && (e.kind === "claude" || e.kind === "codex")) this.entries.set(e.workspaceId, e);
    }
    log.info("resume file loaded", { file: this.file, sessions: this.entries.size, enabled: this.enabled });
  }

  // 기동 때 되살릴 항목. 워크스페이스마다 하나(첫 세션이 붙은 surface).
  entryFor(workspaceId: string): ResumeEntry | undefined {
    return this.enabled ? this.entries.get(workspaceId) : undefined;
  }

  // 되살릴 수 있는지 판정하고 surface 의 첫 명령을 만든다. index 는 기동 순서 — 한꺼번에 수십 개가 뜨지 않도록 조금씩 늦춘다.
  // 인계 메모(handoff.ts, `at snapshot --summarize` 가 종료 전에 쓴 것)가 있으면 두 경우에 그 메모를 첫 글로 한 새 세션을 띄운다:
  // ① 기록 파일이 없다(지워졌다) ② 기록은 있는데 `claude --resume` 이 곧바로 실패한다. resume 이 되면 메모는 쓰지 않는다.
  commandFor(entry: ResumeEntry, ws: Workspace, index: number): string | null {
    const note = entry.kind === "claude" ? this.handoffNoteFor(entry.sessionId) : null;
    const transcriptMissing = !!entry.transcriptPath && !fs.existsSync(entry.transcriptPath);
    if (transcriptMissing && !note) {
      log.warn("resume skipped: transcript missing", { workspaceId: ws.id, sessionId: entry.sessionId, transcriptPath: entry.transcriptPath });
      return null;
    }
    const label = entry.name ?? entry.sessionId.slice(0, 8);
    const delay = (index * this.staggerMs) / 1000;
    const wait = delay > 0 ? `; sleep ${delay.toFixed(1)}` : "";
    const cd = entry.cwd && entry.cwd !== ws.cwd && fs.existsSync(entry.cwd) ? `; cd ${quote(entry.cwd)}` : "";
    if (transcriptMissing) {
      log.info("resume fallback: transcript missing, starting a new session from the handoff note", { workspaceId: ws.id, sessionId: entry.sessionId, transcriptPath: entry.transcriptPath, note });
      const notice = `printf '\\n[agent-terminal] 재시작 전 세션 %s 의 기록이 없어 %s 초 뒤 인계 메모로 새 세션을 시작합니다\\n' ${quote(label)} ${quote(delay.toFixed(1))}`;
      return `${notice}${wait}${cd}; ${this.handoffRun(note!)}`;
    }
    const notice = `printf '\\n[agent-terminal] 재시작 전 세션 %s 를 %s 초 뒤 이어 갑니다\\n' ${quote(label)} ${quote(delay.toFixed(1))}`;
    const run = entry.kind === "codex"
      ? `${config.resumeCodexCmd} resume ${quote(entry.sessionId)}`
      : `${config.resumeClaudeCmd} --resume ${quote(entry.sessionId)} ${quote(this.prompt)}`;
    return `${notice}${wait}${cd}; ${note ? this.withHandoffFallback(run, note, label) : run}`;
  }

  // 이 세션의 인계 메모 경로. 없거나 너무 오래됐으면 null.
  private handoffNoteFor(sessionId: string): string | null {
    const file = handoffFile(config.dataDir, sessionId);
    let mtime: number;
    try { mtime = fs.statSync(file).mtimeMs; } catch { return null; }
    if (Date.now() - mtime > HANDOFF_MAX_AGE_MS) {
      log.warn("handoff note ignored: too old", { sessionId, file, ageHours: Math.round((Date.now() - mtime) / 3_600_000) });
      return null;
    }
    return file;
  }

  // 메모 파일 통째를 첫 글로 넣은 새 세션. 파일은 실행 시점에 셸이 읽는다(명령 문자열에 본문을 박지 않아 길이·따옴표 걱정이 없다).
  private handoffRun(note: string): string {
    return `${config.resumeClaudeCmd} "$(cat ${quote(note)})"`;
  }

  // resume 을 먼저 시도하고, FALLBACK_WINDOW_S 안에 0 이 아닌 코드로 끝났을 때만 인계 메모로 넘어간다.
  private withHandoffFallback(run: string, note: string, label: string): string {
    const notice = `printf '\\n[agent-terminal] 세션 %s 의 --resume 이 실패해(종료 코드 %s) 인계 메모로 새 세션을 시작합니다\\n' ${quote(label)} "$__at_rc"`;
    return `__at_t0=$(date +%s); ${run}; __at_rc=$?; if [ "$__at_rc" -ne 0 ] && [ $(( $(date +%s) - __at_t0 )) -lt ${FALLBACK_WINDOW_S} ]; then ${notice}; ${this.handoffRun(note)}; fi`;
  }

  // 에이전트 매핑이 바뀔 때마다 부른다. 세션이 붙은 surface 만 모아 파일과 다르면 다시 쓴다.
  record(workspaces: Iterable<Workspace>, transcriptOf: (surfaceId: string, sessionId: string) => string | undefined) {
    const next = new Map<string, ResumeEntry>();
    for (const ws of workspaces) {
      for (const s of ws.surfaces.values()) {
        const a = s.agent;
        if (!a || next.has(ws.id)) continue;
        next.set(ws.id, {
          workspaceId: ws.id, surfaceId: s.id, kind: a.kind, sessionId: a.sessionId, name: a.name,
          cwd: a.cwd || s.cwd, account: ws.claudeAccount || null, transcriptPath: transcriptOf(s.id, a.sessionId) ?? null,
          status: a.status, updatedAt: a.updatedAt,
        });
      }
    }
    this.entries = next;
    this.scheduleWrite();
  }

  stop() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private scheduleWrite() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.write(); }, WRITE_DEBOUNCE_MS);
  }

  // 임시 파일에 쓰고 바꿔 끼운다(쓰는 도중 죽어도 반쪽 파일이 남지 않게). 상태(status·updatedAt)만 바뀐 경우는 쓰지 않는다.
  private write() {
    const sessions = [...this.entries.values()].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
    const key = JSON.stringify(sessions.map((e) => [e.workspaceId, e.surfaceId, e.kind, e.sessionId, e.cwd, e.account, e.transcriptPath]));
    if (key === this.lastWritten) return;
    const body: ResumeFile = {
      enabled: this.settings.enabled ?? true,
      prompt: this.prompt,
      staggerMs: this.staggerMs,
      savedAt: new Date().toISOString(),
      sessions,
    };
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
      fs.renameSync(tmp, this.file);
      this.lastWritten = key;
      log.debug("resume file written", { sessions: sessions.length });
    } catch (e) {
      log.warn("resume file write failed", { file: this.file, ...errorInfo(e) });
    }
  }
}

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
