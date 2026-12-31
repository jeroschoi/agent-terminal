import { randomUUID } from "node:crypto";
import path from "node:path";
import type { WorkspaceInfo } from "@agent-terminal/protocol";
import { accountEnv } from "./accounts.js";
import { trustProjectDir } from "./trust.js";
import { Store } from "./store.js";
import { Surface } from "./surface.js";
import { log } from "./log.js";
import type { ResumeTracker } from "./resume.js";

export class Workspace {
  readonly surfaces = new Map<string, Surface>();
  constructor(
    readonly id: string,
    public name: string,
    // 첫 surface 의 셸이 옮겨 가면 따라간다. 데몬 재시작 시 마지막 디렉토리에서 다시 뜨게 하기 위해서다.
    public cwd: string,
    readonly createdAt: number,
    // 어느 창(그룹)에 속하는지. 창마다 자기 워크스페이스만 본다.
    readonly group: string = "default",
    // 셸이 쓰는 Claude Code 계정 이름(<dataDir>/claude-accounts/<이름>). null = 기본 계정. 재시작으로 되살린 셸도 같은 계정으로 뜬다.
    // 한도 자동 전환이 세션을 다른 계정으로 넘기면 그 계정으로 바뀐다(셸에도 같은 CLAUDE_CONFIG_DIR 을 export 한다).
    public claudeAccount: string | null = null,
    // 한도 자동 전환 켜짐 여부. 기본은 꺼짐.
    public failover = false,
  ) {}

  info(): WorkspaceInfo {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      group: this.group,
      claudeAccount: this.claudeAccount,
      failover: this.failover,
      createdAt: this.createdAt,
      surfaces: [...this.surfaces.values()].map((s) => s.info()),
    };
  }
}

// 워크스페이스·surface 의 생성/삭제와 영속화를 한 곳에서 담당한다.
export class WorkspaceManager {
  readonly workspaces = new Map<string, Workspace>();
  private onChange: () => void = () => {};

  constructor(private store: Store) {}

  setChangeListener(fn: () => void) {
    this.onChange = fn;
  }

  // 목록에 영향을 주는 외부 변화(에이전트 세션 매핑 등)를 알려 state 를 다시 뿌리게 한다.
  emitChange() {
    this.onChange();
  }

  // 모든 워크스페이스의 surface 를 한 줄로 훑는다.
  *allSurfaces(): Iterable<Surface> {
    for (const ws of this.workspaces.values()) yield* ws.surfaces.values();
  }

  // 데몬 기동 시 저장된 목록을 되살린다. 셸은 새로 뜬다.
  // resume 기록이 있는 surface 는 셸 대신 그 세션을 이어 가는 명령으로 뜬다(2026-11-05, resume.ts).
  restore(resume?: ResumeTracker) {
    let resumed = 0;
    for (const row of this.store.listWorkspaces()) {
      const ws = new Workspace(row.id, row.name, row.cwd, row.created_at, row.group_id ?? "default", row.claude_account ?? null, row.failover === 1);
      this.workspaces.set(ws.id, ws);
      const rows = this.store.listSurfaces(ws.id);
      const entry = resume?.entryFor(ws.id);
      // 기록된 surface 가 아직 있으면 그 자리에, 없으면 첫 surface 에 되살린다.
      const target = entry ? (rows.find((s) => s.id === entry.surfaceId) ?? rows[0])?.id : undefined;
      for (const s of rows) {
        const command = entry && s.id === target ? (resume!.commandFor(entry, ws, resumed) ?? undefined) : undefined;
        if (command) { resumed++; log.info("resuming agent session", { workspaceId: ws.id, surfaceId: s.id, kind: entry!.kind, sessionId: entry!.sessionId, account: entry!.account }); }
        // 기록의 계정이 우선(빈 문자열은 옛 행의 기본 계정 표기). 없으면 워크스페이스의 것.
        const account = command ? (entry!.account || ws.claudeAccount) : ws.claudeAccount;
        this.attachSurface(ws, new Surface(s.id, ws.id, ws.cwd, s.created_at, command, accountEnv(account)));
      }
      if (ws.surfaces.size === 0) this.createSurface(ws.id);
    }
    log.info("restored workspaces", { count: this.workspaces.size, resumed });
  }

  createWorkspace(cwd: string, name?: string, group = "default", command?: string, claudeAccount: string | null = null): Workspace {
    // 사용자가 고른 디렉토리이므로 Claude Code 의 폴더 신뢰 확인을 미리 통과시킨다(셸을 띄우기 전에 적어야 한다).
    trustProjectDir(cwd, claudeAccount);
    const ws = new Workspace(randomUUID(), name ?? path.basename(cwd) ?? cwd, cwd, Date.now(), group, claudeAccount);
    this.workspaces.set(ws.id, ws);
    this.store.insertWorkspace({ id: ws.id, name: ws.name, cwd: ws.cwd, group_id: ws.group, sort_index: this.workspaces.size, created_at: ws.createdAt, claude_account: claudeAccount });
    this.createSurface(ws.id, command);
    return ws;
  }

  renameWorkspace(id: string, name: string) {
    const ws = this.mustGet(id);
    ws.name = name;
    this.store.renameWorkspace(id, name);
    this.onChange();
  }

  setWorkspaceFailover(id: string, enabled: boolean) {
    const ws = this.mustGet(id);
    ws.failover = enabled;
    this.store.updateWorkspaceFailover(id, enabled);
    log.info("workspace failover toggled", { workspaceId: id, enabled });
    this.onChange();
  }

  // 한도 자동 전환이 세션을 넘긴 뒤: 워크스페이스의 계정을 바꿔 저장한다. 이미 떠 있는 셸의 환경은 전환 명령이 export 로 맞춘다.
  setWorkspaceAccount(id: string, account: string | null) {
    const ws = this.mustGet(id);
    ws.claudeAccount = account;
    this.store.updateWorkspaceAccount(id, account);
    this.onChange();
  }

  closeWorkspace(id: string) {
    const ws = this.mustGet(id);
    log.info("workspace closing", { workspaceId: id, cwd: ws.cwd, surfaces: [...ws.surfaces.keys()] });
    for (const s of ws.surfaces.values()) s.kill();
    this.workspaces.delete(id);
    this.store.deleteWorkspace(id);
    this.onChange();
  }

  // command 는 첫 실행에만 쓰이고 저장하지 않는다. 데몬 재시작으로 복원된 surface 는 보통 셸로 뜬다.
  createSurface(workspaceId: string, command?: string): Surface {
    const ws = this.mustGet(workspaceId);
    const surface = new Surface(randomUUID(), ws.id, ws.cwd, Date.now(), command, accountEnv(ws.claudeAccount));
    this.store.insertSurface({ id: surface.id, workspace_id: ws.id, created_at: surface.createdAt });
    this.attachSurface(ws, surface);
    this.onChange();
    return surface;
  }

  closeSurface(surfaceId: string) {
    const surface = this.findSurface(surfaceId);
    if (!surface) return;
    surface.kill();
    this.workspaces.get(surface.workspaceId)?.surfaces.delete(surfaceId);
    this.store.deleteSurface(surfaceId);
    this.onChange();
  }

  // 워크스페이스 첫 surface 의 셸이 지금 있는 디렉토리
  async currentCwd(workspaceId: string): Promise<string> {
    const ws = this.mustGet(workspaceId);
    const first = ws.surfaces.values().next().value as Surface | undefined;
    return first ? first.currentCwd() : ws.cwd;
  }

  findSurface(surfaceId: string): Surface | undefined {
    for (const ws of this.workspaces.values()) {
      const s = ws.surfaces.get(surfaceId);
      if (s) return s;
    }
    return undefined;
  }

  // group 을 주면 그 창의 워크스페이스만 돌려준다. "*" 는 전부(관찰자 클라이언트).
  snapshot(group?: string): WorkspaceInfo[] {
    return [...this.workspaces.values()].filter((w) => !group || group === "*" || w.group === group).map((w) => w.info());
  }

  private attachSurface(ws: Workspace, surface: Surface) {
    ws.surfaces.set(surface.id, surface);
    // 제목 변경·종료·cwd 변경은 목록 상태에도 반영되므로 전체 state 를 다시 뿌린다.
    surface.subscribe({
      output: () => {},
      title: () => this.onChange(),
      exit: () => this.onChange(),
      cwd: (cwd) => {
        // 워크스페이스의 대표 디렉토리는 첫 surface 를 따른다.
        if (ws.surfaces.values().next().value === surface) { ws.cwd = cwd; this.store.updateWorkspaceCwd(ws.id, cwd); }
        this.onChange();
      },
      branch: () => this.onChange(),
      agentDir: () => this.onChange(),
      goals: () => this.onChange(),
    });
  }

  private mustGet(id: string): Workspace {
    const ws = this.workspaces.get(id);
    if (!ws) throw new Error(`workspace not found: ${id}`);
    return ws;
  }
}
