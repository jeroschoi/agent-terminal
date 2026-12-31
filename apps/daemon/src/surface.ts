import { execFile, execFileSync } from "node:child_process";
import * as pty from "node-pty";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { GOALS_OSC, isEmptyBoard, parseGoalsOsc, type AgentInfo, type GoalBoard, type SurfaceInfo } from "@agent-terminal/protocol";
import { config } from "./config.js";
import { BranchWatcher } from "./git.js";
import { errorInfo, log } from "./log.js";

// 데몬을 띄운 셸이 Claude Code·cmux 안이었더라도 그 흔적을 자식 셸에 물려주지 않는다.
// (CLAUDE_CODE_CHILD_SESSION 이 상속되면 중첩 claude 가 transcript 저장을 끈다.)
const BLOCKED_ENV = /^(CLAUDECODE|CLAUDE_CODE_|CMUX_|AT_)/;
function inheritableEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !BLOCKED_ENV.test(k)) env[k] = v;
  return env;
}

// Finder/launchd 가 띄운 앱에서 온 데몬은 LANG 이 비어 있다. 그대로 물려주면 zsh 가 C 로케일로 떠서
// 한글 입력이 <0085> 같은 바이트 표기로 깨진다. Terminal.app 처럼 시스템 로케일 + UTF-8 을 기본값으로 채운다.
function defaultLocale(): string {
  try {
    const region = execFileSync("defaults", ["read", "-g", "AppleLocale"], { encoding: "utf8" }).trim();
    const candidate = `${region.split("@")[0]}.UTF-8`;
    const available = execFileSync("locale", ["-a"], { encoding: "utf8" }).split("\n");
    if (available.includes(candidate)) return candidate;
  } catch (e) {
    log.warn("system locale lookup failed, falling back", errorInfo(e));
  }
  return "en_US.UTF-8";
}
const LOCALE_ENV = process.env.LANG || process.env.LC_ALL || process.env.LC_CTYPE ? {} : { LANG: defaultLocale() };

export interface SurfaceEvents {
  output: (data: string) => void;
  title: (title: string) => void;
  exit: (exitCode: number) => void;
  // 셸이 cd 로 옮겨 가 현재 디렉토리가 바뀌었을 때
  cwd: (cwd: string) => void;
  // 현재 디렉토리의 git 브랜치가 바뀌었을 때(checkout, 디렉토리 이동으로 다른 저장소에 들어감, 저장소 밖으로 나감=null)
  branch: (branch: string | null) => void;
  // 에이전트 세션의 작업 디렉토리나 그 브랜치가 바뀌었을 때(hook 보고·세션 종료)
  agentDir: () => void;
  // 에이전트 세션이 알려 온 목표·작업 목록이 바뀌었을 때(OSC 7420)
  goals: () => void;
}

// cwd 재확인 주기. Enter 직후에는 짧게, 그 외에는 백스톱으로 드물게 lsof 를 부른다.
const CWD_REFRESH_AFTER_ENTER_MS = 300;
const CWD_REFRESH_BACKSTOP_MS = 5000;

// Surface = PTY 1개 + 호스트 측 화면 상태(@xterm/headless).
// 클라이언트가 붙었다 떨어져도 프로세스와 화면은 데몬이 계속 들고 있는다.
export class Surface {
  readonly id: string;
  readonly workspaceId: string;
  readonly createdAt: number;
  title = "";
  // 에이전트 세션이 마지막으로 알려 온 목표·작업 목록. 데몬 메모리에만 둔다(재시작하면 세션도 끝나고, 이어 연 세션이 다시 보낸다).
  goals: GoalBoard | null = null;
  alive = true;
  exitCode: number | null = null;
  // 이 셸 아래에서 돌고 있는 에이전트 세션. AgentTracker 가 채운다.
  agent: AgentInfo | null = null;

  private proc: pty.IPty;
  private term: Terminal;
  private serializer: SerializeAddon;
  private listeners = new Set<SurfaceEvents>();
  // 붙어 있는 클라이언트별 화면 크기. 실제 PTY 크기는 이들 중 최소값(tmux 방식)으로 맞춘다.
  private clientSizes = new Map<string, { cols: number; rows: number }>();

  readonly initialCwd: string;
  // 셸이 지금 있는 디렉토리(cd 반영). OSC 7 또는 lsof 로 갱신한다.
  cwd: string;
  private cwdTimer: NodeJS.Timeout | null = null;
  private cwdBackstop: NodeJS.Timeout | null = null;
  private cwdRefreshing = false;
  // 현재 디렉토리의 git 브랜치(저장소 밖이면 null). cwd 가 바뀌면 다시 찾고 HEAD 를 감시한다.
  branch: string | null = null;
  private readonly branchWatcher = new BranchWatcher((branch) => {
    this.branch = branch;
    log.debug("surface branch changed", { surfaceId: this.id, branch });
    this.emit((l) => l.branch(branch));
  });
  // 에이전트 세션이 일하는 디렉토리(hook 의 cwd)와 그 브랜치. 셸은 본체 저장소에 둔 채 세션만 worktree 에서 일하는 경우가 많아
  // 셸의 cwd/branch 와 따로 둔다(2026-10-07).
  agentCwd: string | null = null;
  agentBranch: string | null = null;
  private readonly agentBranchWatcher = new BranchWatcher((branch) => {
    this.agentBranch = branch;
    log.debug("surface agent branch changed", { surfaceId: this.id, branch });
    this.emit((l) => l.agentDir());
  });

  // hook 이 알려 준 에이전트의 작업 디렉토리. null 은 에이전트가 떠났다는 뜻. 같은 값이면 아무것도 하지 않는다.
  setAgentCwd(dir: string | null) {
    if (dir === this.agentCwd) return;
    log.info("surface agent cwd changed", { surfaceId: this.id, from: this.agentCwd, to: dir });
    this.agentCwd = dir;
    if (dir) this.agentBranchWatcher.retarget(dir);
    else { this.agentBranchWatcher.close(); this.agentBranch = null; }
    this.emit((l) => l.agentDir());
  }

  // extraEnv: 셸에 더 물려줄 환경(예: Claude 계정의 CLAUDE_CONFIG_DIR). 이 셸에서 뜨는 모든 프로세스가 물려받는다.
  constructor(id: string, workspaceId: string, cwd: string, createdAt = Date.now(), command?: string, extraEnv: Record<string, string> = {}) {
    this.id = id;
    this.workspaceId = workspaceId;
    this.createdAt = createdAt;
    this.initialCwd = cwd;
    this.cwd = cwd;
    this.branchWatcher.retarget(cwd);

    // 1. 호스트 측 가상 화면. 스크롤백·커서·대체 화면을 여기서 유지한다.
    this.term = new Terminal({ cols: 120, rows: 36, scrollback: config.scrollback, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.term.onTitleChange((t) => {
      this.title = t;
      this.emit((l) => l.title(t));
      // 대부분의 셸은 프롬프트를 그릴 때마다 제목을 다시 보내므로, 명령이 끝난 시점의 공짜 신호로 쓴다.
      this.scheduleCwdRefresh(0);
    });
    // 셸 통합(OSC 7: file://host/path)을 보내는 프롬프트라면 lsof 없이 즉시 반영한다.
    this.term.parser.registerOscHandler(7, (data) => {
      const dir = parseOsc7(data);
      if (dir) this.setCwd(dir);
      return true;
    });
    // 에이전트 세션이 써 보낸 목표·작업 목록(OSC 7420, protocol 의 goals.ts). 붙어 있는 클라이언트가 없어도 여기서 읽어 state 로 뿌린다.
    // 웹이 터미널 출력에서 직접 읽으면, 사용자가 다른 워크스페이스를 보는 동안 바뀐 목록을 놓친다(2026-12-29 사용자 보고:
    // 3번째 작업에 머물러 있던 패널이 그 세션에 글을 보내자 8번째로 건너뛰었다).
    this.term.parser.registerOscHandler(GOALS_OSC, (data) => {
      const board = parseGoalsOsc(data);
      if (board) this.setGoals(isEmptyBoard(board) ? null : board);
      return true;
    });
    this.cwdBackstop = setInterval(() => { if (this.clientSizes.size > 0) void this.refreshCwd(); }, CWD_REFRESH_BACKSTOP_MS);

    // 2. PTY 생성. 셸이 식별자를 env 로 물려받아 이후 hook 이 세션을 surface 에 묶을 수 있다.
    //    command 가 있으면(워커 세션) rc 를 읽는 대화형 로그인 셸에서 명령을 먼저 실행하고, 명령이 끝나면 같은 셸을 다시 띄워 surface 를 살려 둔다.
    //    프롬프트가 뜨기를 기다렸다 입력을 흘려 넣는 방식은 rc 가 입력을 버릴 수 있어 쓰지 않는다.
    const args = command ? ["-l", "-i", "-c", `${command}; exec '${config.shell}' -l`] : ["-l"];
    this.proc = pty.spawn(config.shell, args, {
      name: "xterm-256color",
      cols: 120,
      rows: 36,
      cwd,
      env: {
        ...inheritableEnv(),
        ...LOCALE_ENV,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        AT_SURFACE_ID: id,
        AT_WORKSPACE_ID: workspaceId,
        // Codex hook 등 셸 아래 프로세스가 이 데몬(격리 포트 포함)에 보고할 수 있게 포트도 물려준다.
        AT_PORT: String(config.port),
        ...extraEnv,
      } as Record<string, string>,
    });

    // 3. PTY 출력은 화면 상태에 반영하고, 붙어 있는 클라이언트에 그대로 흘려보낸다.
    this.proc.onData((data) => {
      this.term.write(data);
      this.emit((l) => l.output(data));
    });
    log.info("surface spawned", { surfaceId: id, workspaceId, pid: this.proc.pid, cwd, shell: config.shell, command: command?.slice(0, 200) });
    this.proc.onExit(({ exitCode }) => {
      log.info("surface process exited", { surfaceId: id, pid: this.proc.pid, exitCode });
      this.alive = false;
      this.exitCode = exitCode;
      this.stopCwdTimers();
      this.emit((l) => l.exit(exitCode));
    });
  }

  get pid(): number | null {
    return this.alive ? this.proc.pid : null;
  }

  subscribe(l: SurfaceEvents): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  input(data: string) {
    if (!this.alive) return;
    this.proc.write(data);
    // Enter 가 들어왔으면 cd 였을 수 있다. 명령이 끝날 틈을 조금 주고 확인한다.
    if (data.includes("\r") || data.includes("\n")) this.scheduleCwdRefresh(CWD_REFRESH_AFTER_ENTER_MS);
  }

  private scheduleCwdRefresh(delayMs: number) {
    if (this.cwdTimer) clearTimeout(this.cwdTimer);
    this.cwdTimer = setTimeout(() => { this.cwdTimer = null; void this.refreshCwd(); }, delayMs);
  }

  // lsof 로 실제 cwd 를 읽어 바뀌었으면 알린다. 동시에 두 번 돌지 않게 막는다.
  private async refreshCwd() {
    if (!this.alive || this.cwdRefreshing) return;
    this.cwdRefreshing = true;
    try { this.setCwd(await this.currentCwd()); } finally { this.cwdRefreshing = false; }
  }

  private setCwd(dir: string) {
    if (dir === this.cwd) return;
    log.info("surface cwd changed", { surfaceId: this.id, from: this.cwd, to: dir });
    this.cwd = dir;
    this.emit((l) => l.cwd(dir));
    this.branchWatcher.retarget(dir);
  }

  setClientSize(clientId: string, cols: number, rows: number) {
    this.clientSizes.set(clientId, { cols, rows });
    this.applySize();
  }

  removeClient(clientId: string) {
    if (this.clientSizes.delete(clientId)) this.applySize();
  }

  // 여러 클라이언트가 붙어 있으면 가장 작은 화면에 맞춘다. 아무도 없으면 마지막 크기를 유지한다.
  private applySize() {
    if (this.clientSizes.size === 0) return;
    let cols = Infinity;
    let rows = Infinity;
    for (const s of this.clientSizes.values()) { cols = Math.min(cols, s.cols); rows = Math.min(rows, s.rows); }
    if (cols === this.term.cols && rows === this.term.rows) return;
    this.term.resize(cols, rows);
    if (this.alive) this.proc.resize(cols, rows);
  }

  // 재접속하는 클라이언트에게 현재 화면 전체(스크롤백 포함)를 한 번에 돌려준다.
  snapshot(): { data: string; cols: number; rows: number } {
    return {
      data: this.serializer.serialize({ scrollback: config.scrollback }),
      cols: this.term.cols,
      rows: this.term.rows,
    };
  }

  // 셸이 cd 로 옮겨 간 현재 디렉토리. macOS 에는 /proc 이 없어 lsof 로 읽는다. 실패하면 시작 디렉토리.
  currentCwd(): Promise<string> {
    if (!this.alive) return Promise.resolve(this.initialCwd);
    return new Promise((resolve) => {
      execFile("/usr/sbin/lsof", ["-a", "-p", String(this.proc.pid), "-d", "cwd", "-Fn"], { timeout: 3000 }, (err, stdout) => {
        const line = err ? undefined : stdout.split("\n").find((l) => l.startsWith("n/"));
        resolve(line ? line.slice(1) : this.initialCwd);
      });
    });
  }

  kill() {
    this.stopCwdTimers();
    this.branchWatcher.close();
    this.agentBranchWatcher.close();
    if (this.alive) this.proc.kill();
    this.term.dispose();
  }

  private stopCwdTimers() {
    if (this.cwdTimer) clearTimeout(this.cwdTimer);
    if (this.cwdBackstop) clearInterval(this.cwdBackstop);
    this.cwdTimer = null;
    this.cwdBackstop = null;
  }

  // 세션은 사용자 글을 받을 때마다 같은 목록을 다시 보내므로, 내용이 그대로면 알리지 않는다(state 를 괜히 다시 뿌리지 않게).
  private setGoals(board: GoalBoard | null) {
    if (JSON.stringify(board) === JSON.stringify(this.goals)) return;
    this.goals = board;
    this.emit((l) => l.goals());
  }

  info(): SurfaceInfo {
    return { id: this.id, workspaceId: this.workspaceId, title: this.title, cwd: this.cwd, branch: this.branch, agentCwd: this.agentCwd, agentBranch: this.agentBranch, alive: this.alive, pid: this.pid, createdAt: this.createdAt, agent: this.agent, goals: this.goals };
  }

  private emit(fn: (l: SurfaceEvents) => void) {
    for (const l of this.listeners) {
      try { fn(l); } catch (e) { log.error("surface listener error", { surfaceId: this.id, ...errorInfo(e) }); }
    }
  }
}

// OSC 7 payload "file://<host>/<percent-encoded path>" → 경로. 다른 형식이면 null.
function parseOsc7(data: string): string | null {
  try {
    const u = new URL(data);
    if (u.protocol !== "file:") return null;
    return decodeURIComponent(u.pathname) || null;
  } catch {
    return null;
  }
}
