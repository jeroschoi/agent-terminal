import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// 번들러가 node:sqlite 를 외부 패키지로 오인하지 않도록 런타임 내장 모듈 로더로 가져온다 (Node 22.3+).
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export interface WorkspaceRow { id: string; name: string; cwd: string; group_id: string; sort_index: number; created_at: number; claude_account?: string | null; failover?: number }
export interface SurfaceRow { id: string; workspace_id: string; created_at: number }
// 페어링된 기기. public_key 는 base64 X25519 공개키. local=1 은 같은 맥의 기본 기기(폐기 불가).
export interface DeviceRow { id: string; name: string; public_key: string; local: number; created_at: number; last_seen_at: number | null }
// 관찰자 스레드의 글(2026-09-22). role user | observer, status pending | done | error. account/model 은 답을 만든 관찰자.
export interface ObserverMessageRow { id: string; workspace_id: string; role: string; text: string; at: number; status: string; account: string | null; model: string | null }
// 워크스페이스마다 관찰자 자신의 Claude 세션(-p --resume 으로 이어 가는 별도 세션). 관찰 대상 세션과 무관하다.
export interface ObserverSessionRow { workspace_id: string; session_id: string; account: string | null; model: string }

// 워크스페이스·surface 목록과 페어링된 기기를 SQLite 에 보존한다. 데몬이 재시작해도 목록은 살아남고,
// 셸 프로세스는 새로 띄운다 (에이전트 세션 resume 은 후속 단계).
export class Store {
  private db: DatabaseSyncType;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "state.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL,
        sort_index INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS surfaces (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE,
        local INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS observer_messages (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
        at INTEGER NOT NULL, status TEXT NOT NULL, account TEXT, model TEXT
      );
      CREATE INDEX IF NOT EXISTS observer_messages_ws ON observer_messages(workspace_id, at);
      CREATE TABLE IF NOT EXISTS observer_sessions (
        workspace_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, account TEXT, model TEXT NOT NULL
      );
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
  }

  // 컬럼 추가 마이그레이션. group_id: 창(그룹)별 워크스페이스 분리 (2026-09-10). 기존 행은 "default".
  private migrate() {
    const cols = this.db.prepare("PRAGMA table_info(workspaces)").all() as unknown as { name: string }[];
    if (!cols.some((c) => c.name === "group_id")) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'");
    }
    // claude_account: 워크스페이스가 쓰는 Claude Code 계정 이름 (2026-09-18). NULL = 기본 계정. 재시작 뒤에도 같은 계정으로 셸을 띄우려고 저장한다.
    if (!cols.some((c) => c.name === "claude_account")) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN claude_account TEXT");
    }
    // failover: 한도 자동 전환 켜짐(1)/꺼짐(0) (2026-09-23). 다른 계정의 한도를 쓰는 기능이라 기존 행은 모두 꺼짐으로 둔다.
    if (!cols.some((c) => c.name === "failover")) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN failover INTEGER NOT NULL DEFAULT 0");
    }
  }

  listWorkspaces(): WorkspaceRow[] {
    return this.db.prepare("SELECT * FROM workspaces ORDER BY sort_index, created_at").all() as unknown as WorkspaceRow[];
  }
  listSurfaces(workspaceId: string): SurfaceRow[] {
    return this.db.prepare("SELECT * FROM surfaces WHERE workspace_id = ? ORDER BY created_at").all(workspaceId) as unknown as SurfaceRow[];
  }
  insertWorkspace(row: WorkspaceRow) {
    this.db.prepare("INSERT INTO workspaces (id, name, cwd, group_id, sort_index, created_at, claude_account) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.cwd, row.group_id, row.sort_index, row.created_at, row.claude_account ?? null);
  }
  updateWorkspaceCwd(id: string, cwd: string) {
    this.db.prepare("UPDATE workspaces SET cwd = ? WHERE id = ?").run(cwd, id);
  }

  // 한도 자동 전환이 계정을 바꾸면 재시작 뒤에도 넘겨받은 계정으로 셸을 띄우도록 저장한다.
  updateWorkspaceAccount(id: string, account: string | null) {
    this.db.prepare("UPDATE workspaces SET claude_account = ? WHERE id = ?").run(account, id);
  }
  updateWorkspaceFailover(id: string, enabled: boolean) {
    this.db.prepare("UPDATE workspaces SET failover = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }

  renameWorkspace(id: string, name: string) {
    this.db.prepare("UPDATE workspaces SET name = ? WHERE id = ?").run(name, id);
  }
  deleteWorkspace(id: string) {
    this.db.prepare("DELETE FROM surfaces WHERE workspace_id = ?").run(id);
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
    this.clearObserver(id);
  }

  // ---- 관찰자 ----
  listObserverMessages(workspaceId: string): ObserverMessageRow[] {
    return this.db.prepare("SELECT * FROM observer_messages WHERE workspace_id = ? ORDER BY at, rowid").all(workspaceId) as unknown as ObserverMessageRow[];
  }
  insertObserverMessage(row: ObserverMessageRow) {
    this.db.prepare("INSERT INTO observer_messages (id, workspace_id, role, text, at, status, account, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.workspace_id, row.role, row.text, row.at, row.status, row.account, row.model);
  }
  finishObserverMessage(id: string, text: string, status: string) {
    this.db.prepare("UPDATE observer_messages SET text = ?, status = ? WHERE id = ?").run(text, status, id);
  }
  getObserverSession(workspaceId: string): ObserverSessionRow | undefined {
    return this.db.prepare("SELECT * FROM observer_sessions WHERE workspace_id = ?").get(workspaceId) as unknown as ObserverSessionRow | undefined;
  }
  setObserverSession(row: ObserverSessionRow) {
    this.db.prepare("INSERT OR REPLACE INTO observer_sessions (workspace_id, session_id, account, model) VALUES (?, ?, ?, ?)")
      .run(row.workspace_id, row.session_id, row.account, row.model);
  }
  clearObserver(workspaceId: string) {
    this.db.prepare("DELETE FROM observer_messages WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM observer_sessions WHERE workspace_id = ?").run(workspaceId);
  }
  insertSurface(row: SurfaceRow) {
    this.db.prepare("INSERT INTO surfaces (id, workspace_id, created_at) VALUES (?, ?, ?)").run(row.id, row.workspace_id, row.created_at);
  }
  deleteSurface(id: string) {
    this.db.prepare("DELETE FROM surfaces WHERE id = ?").run(id);
  }

  // ---- 기기 ----
  listDevices(): DeviceRow[] {
    return this.db.prepare("SELECT * FROM devices ORDER BY local DESC, created_at").all() as unknown as DeviceRow[];
  }
  getDevice(id: string): DeviceRow | undefined {
    return this.db.prepare("SELECT * FROM devices WHERE id = ?").get(id) as unknown as DeviceRow | undefined;
  }
  insertDevice(row: DeviceRow) {
    this.db.prepare("INSERT INTO devices (id, name, public_key, local, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.public_key, row.local, row.created_at, row.last_seen_at);
  }
  touchDevice(id: string, at: number) {
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(at, id);
  }
  deleteDevice(id: string) {
    this.db.prepare("DELETE FROM devices WHERE id = ?").run(id);
  }
}
