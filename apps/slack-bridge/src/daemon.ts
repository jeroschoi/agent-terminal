import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
  OuterFrame, SealedChannel, ServerMessage, deriveSessionKey, fromBase64, randomBytes, sharedSecret, toBase64,
  type AgentEvent, type ClaudeAccountInfo, type ClientMessage, type WorkspaceInfo,
} from "@agent-terminal/protocol";
import { errorInfo, log } from "./log.js";

// 데몬 클라이언트. 로컬 기기 자격증명(local-device.json)으로 봉인 채널을 열고, 관찰자 그룹 "*" 로 hello 해 모든 창의 워크스페이스를 받는다.
// 끊기면 지수 백오프로 다시 붙는다(데몬 재시작 중에도 다리는 살아 있어야 한다).
interface Credentials { deviceId: string; publicKey: string; secretKey: string; daemonPub: string }

export class DaemonClient {
  workspaces: WorkspaceInfo[] = [];
  onEvent: (e: AgentEvent) => void = () => {};
  onState: () => void = () => {};
  // 데몬이 아는 Claude Code 계정 목록(state 에 실려 옴). `!at accounts` 와 `--account` 검증에 쓴다.
  claudeAccounts: ClaudeAccountInfo[] = [];
  private ws: WebSocket | null = null;
  private sealed: SealedChannel | null = null;
  private clientNonce: Uint8Array | null = null;
  private ready = false;
  private closed = false;
  private retryMs = 1000;
  // 응답을 기다리는 쪽(workspace.created 등)이 등록해 두는 일회성 대기자
  private waiters: { pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = [];

  constructor(private readonly url: string, private readonly dataDir: string) {}

  get connected() { return this.ready; }

  start() { this.connect(); }

  stop() { this.closed = true; this.ws?.close(); }

  private credentials(): Credentials {
    return JSON.parse(fs.readFileSync(path.join(this.dataDir, "local-device.json"), "utf8"));
  }

  private connect() {
    if (this.closed) return;
    let cred: Credentials;
    try { cred = this.credentials(); } catch (e) { log.error("local-device.json unreadable", { dataDir: this.dataDir, ...errorInfo(e) }); return this.scheduleReconnect(); }
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.on("open", () => {
      this.clientNonce = randomBytes(24);
      ws.send(JSON.stringify({ t: "hs.hello", deviceId: cred.deviceId, nonce: toBase64(this.clientNonce) } satisfies OuterFrame));
    });
    ws.on("message", (raw) => this.receive(String(raw), cred));
    ws.on("close", (code, reason) => {
      log.warn("daemon socket closed", { code, reason: String(reason) });
      this.ready = false; this.sealed = null;
      this.scheduleReconnect();
    });
    ws.on("error", (e) => log.warn("daemon socket error", errorInfo(e)));
  }

  private scheduleReconnect() {
    if (this.closed) return;
    setTimeout(() => this.connect(), this.retryMs).unref();
    this.retryMs = Math.min(this.retryMs * 2, 15_000);
  }

  private receive(raw: string, cred: Credentials) {
    const parsed = OuterFrame.safeParse(JSON.parse(raw));
    if (!parsed.success) return;
    const f = parsed.data;
    if (f.t === "hs.ack" && this.clientNonce) {
      const shared = sharedSecret(fromBase64(cred.daemonPub), fromBase64(cred.secretKey));
      this.sealed = new SealedChannel(deriveSessionKey(shared, this.clientNonce, fromBase64(f.nonce)), 0);
      this.ready = true; this.retryMs = 1000;
      this.send({ t: "hello", client: "slack-bridge", group: "*" });
      log.info("daemon channel established");
      return;
    }
    if (f.t === "hs.fail") { log.error("daemon handshake failed", { reason: f.reason }); return; }
    if (f.t !== "sealed" || !this.sealed) return;
    const m = ServerMessage.safeParse(this.sealed.open(f));
    if (!m.success) return;
    this.dispatch(m.data);
  }

  private dispatch(m: ServerMessage) {
    if (m.t === "state") { this.workspaces = m.workspaces; this.claudeAccounts = m.claudeAccounts ?? []; this.onState(); }
    else if (m.t === "agent.event") this.onEvent(m);
    else if (m.t === "error") log.warn("daemon error", { message: m.message });
    for (const w of [...this.waiters]) if (w.pred(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(m); }
  }

  send(m: ClientMessage) {
    if (!this.sealed || !this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error("데몬에 연결되어 있지 않습니다");
    this.ws.send(JSON.stringify(this.sealed.seal(m)));
  }

  private next<T extends ServerMessage["t"]>(type: T, pred: (m: Extract<ServerMessage, { t: T }>) => boolean, timeoutMs: number): Promise<Extract<ServerMessage, { t: T }>> {
    return new Promise((resolve, reject) => {
      const waiter = { pred: (m: ServerMessage) => m.t === type && pred(m as Extract<ServerMessage, { t: T }>), resolve: (m: ServerMessage) => resolve(m as Extract<ServerMessage, { t: T }>) };
      this.waiters.push(waiter);
      setTimeout(() => { const i = this.waiters.indexOf(waiter); if (i >= 0) { this.waiters.splice(i, 1); reject(new Error(`timeout waiting ${type}`)); } }, timeoutMs).unref();
    });
  }

  // 워크스페이스를 만들고(명령 포함) 목록에 나타날 때까지 기다린다.
  async createWorkspace(cwd: string, name: string, command: string, group: string, claudeAccount?: string | null): Promise<{ workspaceId: string; surfaceId: string }> {
    const created = this.next("workspace.created", () => true, 10_000);
    this.send({ t: "workspace.create", cwd, name, command, group, claudeAccount: claudeAccount ?? undefined });
    const m = await created;
    if (!m.command) throw new Error("데몬이 command 를 모릅니다(옛 데몬) — 데몬을 재시작하세요");
    const surfaceId = m.surfaceId ?? (await this.waitWorkspace(m.workspaceId)).surfaces[0]?.id;
    if (!surfaceId) throw new Error("workspace has no surface");
    return { workspaceId: m.workspaceId, surfaceId };
  }

  private async waitWorkspace(id: string): Promise<WorkspaceInfo> {
    const found = () => this.workspaces.find((w) => w.id === id);
    if (found()) return found()!;
    await this.next("state", () => !!found(), 10_000);
    return found()!;
  }

  input(surfaceId: string, data: string) { this.send({ t: "surface.input", surfaceId, data }); }

  // 지금 터미널 화면을 한 번 받아 온다(붙지 않으므로 화면 크기는 그대로). 옛 데몬은 surface.peek 를 모르고 답하지 않아 타임아웃된다.
  async peek(surfaceId: string): Promise<string> {
    const snapshot = this.next("surface.snapshot", (m) => m.surfaceId === surfaceId, 5_000);
    this.send({ t: "surface.peek", surfaceId });
    return (await snapshot).data;
  }

  // 관찰자에게 묻고 답(마지막 observer 글이 done/error 가 된 observer.thread)을 기다린다. 바쁨·없는 워크스페이스는 error 메시지로 거절된다.
  async askObserver(workspaceId: string, question: string): Promise<{ text: string; status: string }> {
    const answered = this.next("observer.thread", (m) => m.workspaceId === workspaceId && !m.busy && m.messages.at(-1)?.role === "observer" && m.messages.at(-1)?.status !== "pending", 190_000);
    // 거절(error)이 오지 않으면 이 대기자는 타임아웃으로 끝나는데, 그 거부가 미처리 rejection 으로 새지 않게 영원히 미결로 바꾼다.
    const refused = this.next("error", () => true, 190_000).then((m) => { throw new Error(m.message); }, () => new Promise<never>(() => {}));
    this.send({ t: "observer.ask", workspaceId, question });
    const m = await Promise.race([answered, refused]);
    const last = m.messages.at(-1)!;
    return { text: last.text, status: last.status };
  }

  // 워크스페이스를 닫고(셸·에이전트 종료) 목록에서 사라질 때까지 기다린다.
  async closeWorkspace(workspaceId: string): Promise<void> {
    this.send({ t: "workspace.close", workspaceId });
    const gone = await this.waitUntil(() => !this.workspaces.some((w) => w.id === workspaceId), 10_000);
    if (!gone) throw new Error("워크스페이스가 10초 안에 닫히지 않았습니다. 앱에서 확인하세요.");
  }

  surface(surfaceId: string) {
    for (const w of this.workspaces) for (const s of w.surfaces) if (s.id === surfaceId) return { workspace: w, surface: s };
    return undefined;
  }

  // 조건이 참이 될 때까지 state 갱신을 기다린다(에이전트 뱃지가 붙기를 기다릴 때 등).
  async waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
    return true;
  }
}
