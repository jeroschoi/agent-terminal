import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// 스레드 ↔ 워크스페이스(세션) 매핑. Slack 스레드 열쇠는 "<channel>:<thread_ts>" (뿌리 메시지의 ts).
// ended_at 이 있으면 `!at end` 로 끝낸 스레드 — 워크스페이스는 닫혔고, 글을 써도 새 세션을 만들지 않는다(attach·new 로만 다시 연결).
// agent: 이 스레드의 세션이 Claude 인지 Codex 인지(새 세션·복구 명령이 갈린다). 옛 행은 NULL = claude.
export interface ThreadRow { key: string; channel: string; thread_ts: string; workspace_id: string; surface_id: string; session_id: string | null; created_at: number; updated_at: number; ended_at: number | null; agent?: string | null }

// tsup 이 node:sqlite 를 외부 패키지로 오인하므로 데몬과 같이 getBuiltinModule 로 얻는다.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export class Store {
  private db: DatabaseSyncType;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(path.join(dataDir, "slack-bridge.db"));
    this.db.exec(`CREATE TABLE IF NOT EXISTS threads (
      key TEXT PRIMARY KEY, channel TEXT NOT NULL, thread_ts TEXT NOT NULL,
      workspace_id TEXT NOT NULL, surface_id TEXT NOT NULL, session_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_surface ON threads(surface_id)");
    // 2026-09-18 `!at end` 도입 전에 만든 DB 에는 ended_at 열이 없다.
    const cols = this.db.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "ended_at")) this.db.exec("ALTER TABLE threads ADD COLUMN ended_at INTEGER");
    if (!cols.some((c) => c.name === "agent")) this.db.exec("ALTER TABLE threads ADD COLUMN agent TEXT");
  }

  get(key: string): ThreadRow | undefined {
    return this.db.prepare("SELECT * FROM threads WHERE key = ?").get(key) as ThreadRow | undefined;
  }

  // 끝낸 스레드(ended_at)는 사건을 받지 않는다.
  bySurface(surfaceId: string): ThreadRow[] {
    return this.db.prepare("SELECT * FROM threads WHERE surface_id = ? AND ended_at IS NULL ORDER BY updated_at DESC").all(surfaceId) as unknown as ThreadRow[];
  }

  // 같은 스레드를 다시 연결하면 덮어쓴다(attach 로 다른 세션에 옮기는 경우). 끝낸 스레드를 다시 연결하면 ended_at 도 지운다.
  upsert(row: Omit<ThreadRow, "created_at" | "updated_at" | "ended_at">) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO threads (key, channel, thread_ts, workspace_id, surface_id, session_id, created_at, updated_at, ended_at, agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(key) DO UPDATE SET workspace_id = excluded.workspace_id, surface_id = excluded.surface_id, session_id = excluded.session_id, updated_at = excluded.updated_at, ended_at = NULL, agent = excluded.agent`)
      .run(row.key, row.channel, row.thread_ts, row.workspace_id, row.surface_id, row.session_id, now, now, row.agent ?? "claude");
  }

  // `!at end`: 매핑은 남기되 끝난 것으로 표시한다. 같은 surface 에 붙은 다른 스레드도 함께 끝난다(워크스페이스가 닫히므로).
  endBySurface(surfaceId: string) {
    this.db.prepare("UPDATE threads SET ended_at = ?, updated_at = ? WHERE surface_id = ? AND ended_at IS NULL").run(Date.now(), Date.now(), surfaceId);
  }

  setSession(key: string, sessionId: string) {
    this.db.prepare("UPDATE threads SET session_id = ?, updated_at = ? WHERE key = ?").run(sessionId, Date.now(), key);
  }

  touch(key: string) {
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE key = ?").run(Date.now(), key);
  }

  delete(key: string) {
    this.db.prepare("DELETE FROM threads WHERE key = ?").run(key);
  }
}
