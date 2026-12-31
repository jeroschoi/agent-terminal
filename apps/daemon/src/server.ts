import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { pairingUrl, type ClientMessage, type DeviceInfo, type KeyPair, type ServerMessage } from "@agent-terminal/protocol";
import { createAccount, listAccounts, removeAccount } from "./accounts.js";
import type { AgentTracker, ClaudeHookPayload, CodexHookPayload } from "./agents.js";
import type { AccountFailover } from "./failover.js";
import { ServerChannel } from "./channel.js";
import { config, expandHome } from "./config.js";
import type { LocalDeviceFile } from "./keys.js";
import { errorInfo, log } from "./log.js";
import { PairingCodes, reachableHosts } from "./pairing.js";
import type { DeviceRow, Store } from "./store.js";
import type { Observer } from "./observer.js";
import { searchTranscript } from "./transcriptSearch.js";
import type { UsageWatcher } from "./usage.js";
import type { WorkspaceManager } from "./workspace.js";

export interface ServerDeps { manager: WorkspaceManager; store: Store; daemonKeys: KeyPair; localDevice: LocalDeviceFile; agents: AgentTracker; usage: UsageWatcher; observer: Observer; failover: AccountFailover }

// 소켓별 보안 채널과 group (hello 로 결정)
const channels = new Map<WebSocket, ServerChannel>();
const clientGroups = new WeakMap<WebSocket, string>();
const pairing = new PairingCodes();

const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".map": "application/json", ".svg": "image/svg+xml" };
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// 데몬이 실제로 묶을 주소들. 데스크톱 앱·로컬 브라우저는 항상 루프백으로 붙으므로 루프백은 언제나 포함하고,
// 폰이 닿아야 하는 Tailscale(또는 지정) 주소를 함께 연다. 0.0.0.0 은 그 자체로 루프백을 포함한다.
function bindHosts(): string[] {
  if (config.host === "0.0.0.0" || config.host === "::") return [config.host];
  if (config.host === "127.0.0.1" || config.host === "::1") return ["127.0.0.1"];
  return ["127.0.0.1", config.host];
}

// 정적 웹 UI(빌드 산출물)와 WebSocket(/ws) 을 같은 포트에서 제공한다. 주소마다 서버를 하나씩 열되 핸들러는 공유한다.
export function startServer(deps: ServerDeps) {
  deps.manager.setChangeListener(() => broadcastState(deps.manager));
  const hosts = bindHosts();
  const servers = hosts.map((host) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/local-device") return serveLocalDevice(req, res, deps.localDevice);
      if (req.method === "POST" && req.url?.startsWith("/hook/codex")) return void serveCodexHook(req, res, deps.agents);
      if (req.method === "POST" && req.url?.startsWith("/hook/claude")) return void serveClaudeHook(req, res, deps);
      if (req.method === "POST" && req.url === "/open-local") return void serveOpenLocal(req, res);
      serveStatic(req, res);
    });
    new WebSocketServer({ server, path: "/ws" }).on("connection", (ws) => handleClient(ws, deps));
    server.listen(config.port, host, () => {
      log.info("daemon listening", { host, port: config.port, requestedHost: config.requestedHost, pid: process.pid, hosts: reachableHosts(config.port) });
    });
    server.on("error", (e) => log.error("server error", { host, error: (e as Error).message }));
    return server;
  });
  return servers[0]!;
}

// 같은 맥의 클라이언트만 로컬 기기 자격증명을 받는다. 원격 주소에서 오면 거부 → 코드 페어링을 거쳐야 한다.
function serveLocalDevice(req: http.IncomingMessage, res: http.ServerResponse, local: LocalDeviceFile) {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) {
    log.warn("local-device refused", { from: req.socket.remoteAddress });
    res.writeHead(403); return res.end("local only");
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(local));
}

// 에이전트 hook(같은 맥의 surface 셸 아래에서 실행)의 공통 수신: 루프백만 받고, 쿼리의 surface/pid 로 어느 surface 의 어느 프로세스인지 안다.
// 본문(JSON)을 돌려주고, 거부했으면 null (응답은 이미 보냈다).
async function readHookRequest<T>(req: http.IncomingMessage, res: http.ServerResponse): Promise<{ surfaceId: string; pid: number; payload: T } | null> {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) { res.writeHead(403); res.end("local only"); return null; }
  const url = new URL(req.url ?? "/", "http://x");
  const surfaceId = url.searchParams.get("surface") ?? "";
  const pid = Number(url.searchParams.get("pid"));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 1024 * 1024) { res.writeHead(413); res.end(); return null; } chunks.push(c as Buffer); }
  try { return { surfaceId, pid, payload: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as T }; } catch { res.writeHead(400); res.end("bad json"); return null; }
}

// Codex hook 은 뱃지 상태만 갱신한다.
async function serveCodexHook(req: http.IncomingMessage, res: http.ServerResponse, agents: AgentTracker) {
  const r = await readHookRequest<CodexHookPayload>(req, res);
  if (!r) return;
  const { accepted, event } = agents.reportCodex(r.surfaceId, r.pid, r.payload);
  if (!accepted) log.debug("codex hook ignored", { surfaceId: r.surfaceId, pid: r.pid, event: r.payload.hook_event_name });
  if (event) broadcast(event);
  res.writeHead(accepted ? 204 : 422); res.end();
}

// Claude Code hook 은 사건(프롬프트·답변 완료·알림)을 만들어 붙어 있는 모든 클라이언트에 뿌린다. 뱃지 상태는 레지스트리 파일이 따로 알린다.
// StopFailure(API 오류로 턴이 끝남)는 사건으로 흘려보내지 않고 한도 자동 전환에 넘긴다. 전환은 그 claude 를 끝내므로 hook 에 먼저 답하고 뒤에서 돈다.
async function serveClaudeHook(req: http.IncomingMessage, res: http.ServerResponse, { agents, failover, manager, usage }: ServerDeps) {
  const r = await readHookRequest<ClaudeHookPayload>(req, res);
  if (!r) return;
  if (r.payload.hook_event_name === "StopFailure") {
    res.writeHead(204); res.end();
    return void failover.handle(r.surfaceId, r.payload);
  }
  const event = agents.reportClaude(r.surfaceId, r.pid, r.payload);
  if (!event) { log.debug("claude hook ignored", { surfaceId: r.surfaceId, pid: r.pid, event: r.payload.hook_event_name }); res.writeHead(422); return res.end(); }
  broadcast(event);
  res.writeHead(204); res.end();
  // 턴이 끝났으니 그 계정의 한도를 새로 받는다(.claude.json 캐시는 /usage 를 열어야만 바뀐다). 응답을 먼저 보내고 뒤에서 돈다.
  if (event.event === "stop" || event.event === "session_end") usage.requestRefresh(manager.workspaces.get(event.workspaceId)?.claudeAccount ?? null, event.event);
}

// 터미널에 찍힌 로컬 HTML 파일 경로를 클릭하면 맥의 기본 앱(보통 브라우저)으로 연다.
// 렌더러(http 출처)는 file:// 를 직접 열 수 없어 데몬이 대신 `open` 을 부른다. 루프백만 받고, 실재하는 .html/.htm 파일로 제한한다.
async function serveOpenLocal(req: http.IncomingMessage, res: http.ServerResponse) {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) { res.writeHead(403); return res.end("local only"); }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 16 * 1024) { res.writeHead(413); return res.end(); } chunks.push(c as Buffer); }
  let file = "";
  try { file = String((JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { path?: unknown }).path ?? ""); } catch { res.writeHead(400); return res.end("bad json"); }
  const ok = path.isAbsolute(file) && /\.html?$/i.test(file) && fs.existsSync(file) && fs.statSync(file).isFile();
  if (!ok) { log.warn("open-local refused", { file: file.slice(0, 300) }); res.writeHead(422); return res.end("not an html file"); }
  execFile("/usr/bin/open", [file], (err) => {
    if (err) { log.error("open-local failed", { file, ...errorInfo(err) }); res.writeHead(500); return res.end(); }
    log.info("open-local", { file });
    res.writeHead(204); res.end();
  });
}

function handleClient(ws: WebSocket, { manager, store, daemonKeys, localDevice, usage, observer }: ServerDeps) {
  // 이 클라이언트가 붙어 있는 surface 별 구독 해제 함수
  const attached = new Map<string, () => void>();
  const clientId = randomUUID();
  const channel = new ServerChannel(ws, clientId, daemonKeys, store, pairing, {
    onReady: () => {},
    onMessage: (m) => {
      try { dispatch(m); } catch (e) {
        log.error("client message failed", { clientId, type: m.t, ...errorInfo(e) });
        channel.send({ t: "error", message: (e as Error).message });
      }
    },
    onPaired: (device) => broadcast({ t: "pair.done", device: toInfo(device) }),
  });
  channels.set(ws, channel);
  const send = (m: ServerMessage) => channel.send(m);

  // 워크스페이스 목록은 hello 로 group 을 알린 뒤에 보낸다 (다른 창의 목록이 잠깐 보이는 일이 없도록).
  log.info("client connected", { clientId, from: (ws as unknown as { _socket?: { remoteAddress?: string } })._socket?.remoteAddress });

  ws.on("close", (code) => {
    log.info("client disconnected", { clientId, code, deviceId: channel.deviceId, attached: [...attached.keys()] });
    for (const id of [...attached.keys()]) detach(id);
    channels.delete(ws);
  });

  async function answerTranscriptSearch(m: Extract<ClientMessage, { t: "transcript.search" }>) {
    const base = { t: "transcript.results" as const, requestId: m.requestId, workspaceId: m.workspaceId };
    const located = observer.locateTranscript(m.workspaceId);
    if (!located) return send({ ...base, file: null, live: false, hits: [], total: 0, truncated: false });
    const started = Date.now();
    try {
      const r = await searchTranscript(located.path, m);
      log.info("transcript.search", { clientId, workspaceId: m.workspaceId, chars: m.query.length, regex: m.regex, hits: r.hits.length, total: r.total, ms: Date.now() - started });
      send({ ...base, file: located.path, live: located.live, ...r });
    } catch (e) {
      log.warn("transcript.search failed", { clientId, workspaceId: m.workspaceId, file: located.path, ...errorInfo(e) });
      send({ ...base, file: located.path, live: located.live, hits: [], total: 0, truncated: false, error: (e as Error).message });
    }
  }

  function dispatch(m: ClientMessage) {
    switch (m.t) {
      case "hello": {
        clientGroups.set(ws, m.group ?? "default");
        log.info("client hello", { clientId, client: m.client, group: m.group ?? "default", deviceId: channel.deviceId });
        send({ t: "state", workspaces: manager.snapshot(clientGroups.get(ws)), claudeAccounts: listAccounts() });
        // 한도는 state 와 별개 메시지다. 옛 클라이언트는 모르는 메시지를 버리므로 그냥 보낸다.
        return send({ t: "claude.usage", accounts: usage.current() });
      }
      case "client.log": return log.client(clientId, m.level, m.msg, m.data);
      case "workspace.create": return void createWorkspace(m.cwd, m.name, m.fromWorkspaceId, m.command, m.group, m.claudeAccount);
      // 계정 디렉토리 생성/삭제 뒤에는 모든 창이 새 목록을 받도록 state 를 다시 뿌린다.
      // 계정이 생기고 없어지면 한도 감시 대상도 함께 바뀐다(usage.start 는 멱등).
      case "accounts.create": { createAccount(m.name); log.info("claude account created", { clientId, name: m.name }); usage.start(); return broadcastState(manager); }
      case "accounts.remove": { removeAccount(m.name); log.info("claude account removed", { clientId, name: m.name }); usage.start(); return broadcastState(manager); }
      case "workspace.rename": return manager.renameWorkspace(m.workspaceId, m.name);
      case "workspace.failover": log.info("workspace.failover", { clientId, workspaceId: m.workspaceId, enabled: m.enabled }); return manager.setWorkspaceFailover(m.workspaceId, m.enabled);
      case "workspace.close": return manager.closeWorkspace(m.workspaceId);
      case "surface.create": return void manager.createSurface(m.workspaceId, m.command);
      case "surface.close": return manager.closeSurface(m.surfaceId);
      case "surface.attach": return attach(m.surfaceId, m.cols, m.rows);
      case "surface.detach": return detach(m.surfaceId);
      // 붙지 않고 화면만 한 번. 크기를 바꾸지 않으므로 앱에서 보고 있는 화면이 Slack 요청 때문에 줄어들지 않는다.
      case "surface.peek": {
        const surface = manager.findSurface(m.surfaceId);
        if (!surface) throw new Error(`surface not found: ${m.surfaceId}`);
        return send({ t: "surface.snapshot", surfaceId: m.surfaceId, ...surface.snapshot() });
      }
      case "surface.input": return manager.findSurface(m.surfaceId)?.input(m.data);
      case "surface.resize": return manager.findSurface(m.surfaceId)?.setClientSize(clientId, m.cols, m.rows);
      // 관찰자: 질문은 비동기라 결과를 기다리지 않는다(observer.thread 방송으로 돌아온다). 거절 사유(바쁨·없는 워크스페이스)는 error 로 돌려준다.
      case "observer.ask": {
        log.info("observer.ask", { clientId, workspaceId: m.workspaceId, chars: m.question.length });
        observer.ask(m.workspaceId, m.question).catch((e) => channel.send({ t: "error", message: (e as Error).message }));
        return;
      }
      case "observer.history": { const t = observer.thread(m.workspaceId); return send({ t: "observer.thread", workspaceId: m.workspaceId, ...t }); }
      case "observer.clear": return observer.clear(m.workspaceId);
      // 세션 기록 찾기: 파일을 끝까지 읽으므로 비동기로 돌리고 요청한 클라이언트에만 답한다. 검색어는 로그에 남기지 않는다(글자 수만).
      case "transcript.search": return void answerTranscriptSearch(m);
      case "pair.offer": {
        const { code, expiresAt } = pairing.issue();
        const hosts = reachableHosts(config.port);
        log.info("pair.offer", { clientId, deviceId: channel.deviceId, hosts });
        return send({ t: "pair.offer", code, hosts, url: pairingUrl(hosts, code, daemonKeys.publicKey), expiresAt });
      }
      case "devices.list": return send({ t: "devices", devices: store.listDevices().map(toInfo) });
      case "devices.revoke": {
        const target = store.getDevice(m.deviceId);
        if (!target || target.local) throw new Error(`cannot revoke device: ${m.deviceId}`);
        store.deleteDevice(m.deviceId);
        log.info("device revoked", { clientId, by: channel.deviceId, deviceId: m.deviceId, name: target.name });
        // 폐기된 기기가 지금 붙어 있으면 바로 끊는다. 다음 접속의 핸드셰이크는 unknown-device 로 거부된다.
        for (const [sock, ch] of channels) if (ch.deviceId === m.deviceId) sock.close(1008, "device revoked");
        return broadcast({ t: "devices", devices: store.listDevices().map(toInfo) });
      }
    }
  }

  // 새 워크스페이스 위치: 명시 cwd > 기준 워크스페이스 셸의 현재 디렉토리 > 홈
  async function createWorkspace(cwd: string | undefined, name: string | undefined, fromWorkspaceId: string | undefined, command?: string, groupOverride?: string, claudeAccount?: string) {
    let dir = cwd ? expandHome(cwd) : undefined;
    if (!dir && fromWorkspaceId) dir = await manager.currentCwd(fromWorkspaceId).catch(() => undefined);
    if (!dir || !fs.existsSync(dir)) dir = os.homedir();
    // 관찰자("*")가 group 없이 만들면 default 창에 둔다 — "*" 그룹의 워크스페이스는 어느 창에도 보이지 않는다.
    const requested = groupOverride ?? clientGroups.get(ws) ?? "default";
    const group = requested === "*" ? "default" : requested;
    // 계정: 지정이 없으면 원본 워크스페이스(Cmd+N)의 계정을 잇는다. 모르는 계정 이름은 기본 계정으로 떨어뜨리고 로그를 남긴다.
    let account: string | null = claudeAccount ?? (fromWorkspaceId ? manager.workspaces.get(fromWorkspaceId)?.claudeAccount ?? null : null);
    if (account && !listAccounts().some((a) => a.name === account)) { log.warn("unknown claude account — using default", { clientId, claudeAccount: account }); account = null; }
    const created = manager.createWorkspace(dir, name, group, command, account);
    const surfaceId = created.surfaces.keys().next().value as string | undefined;
    log.info("workspace created", { clientId, workspaceId: created.id, surfaceId, cwd: dir, requestedCwd: cwd, fromWorkspaceId, group, claudeAccount: account, command: command?.slice(0, 200) });
    send({ t: "workspace.created", workspaceId: created.id, surfaceId, command });
  }

  // attach: 크기 맞추고 → 스냅샷 한 번 → 이후 실시간 출력 구독
  function attach(surfaceId: string, cols: number, rows: number) {
    const surface = manager.findSurface(surfaceId);
    if (!surface) throw new Error(`surface not found: ${surfaceId}`);
    detach(surfaceId);
    surface.setClientSize(clientId, cols, rows);
    const snap = surface.snapshot();
    log.info("surface attached", { clientId, surfaceId, cols, rows, snapshotBytes: snap.data.length, alive: surface.alive });
    send({ t: "surface.snapshot", surfaceId, ...snap });
    const off = surface.subscribe({
      output: (data) => send({ t: "surface.output", surfaceId, data }),
      title: (title) => send({ t: "surface.title", surfaceId, title }),
      // cwd·브랜치 변경은 manager 가 state 로 다시 뿌린다.
      cwd: () => {},
      branch: () => {},
      agentDir: () => {},
      goals: () => {},
      // 셸이 끝나면 더 볼 것이 없으므로 구독을 풀고 장부에서 지운다.
      // (남겨 두면 죽은 surface 가 접속이 끊길 때까지 참조로 붙잡히고, disconnect 로그의 attached 목록도 실제와 어긋난다.)
      exit: (exitCode) => {
        log.info("surface exited", { clientId, surfaceId, exitCode });
        send({ t: "surface.exit", surfaceId, exitCode });
        attached.get(surfaceId)?.();
        attached.delete(surfaceId);
      },
    });
    attached.set(surfaceId, off);
  }

  function detach(surfaceId: string) {
    attached.get(surfaceId)?.();
    attached.delete(surfaceId);
    manager.findSurface(surfaceId)?.removeClient(clientId);
  }
  void localDevice;
}

const toInfo = (d: DeviceRow): DeviceInfo => ({ id: d.id, name: d.name, local: d.local === 1, createdAt: d.created_at, lastSeenAt: d.last_seen_at });

// 인증된(봉인 채널이 열린) 모든 클라이언트에 보낸다.
export function broadcast(m: ServerMessage) {
  for (const ch of channels.values()) if (ch.ready) ch.send(m);
}

// 클라이언트(창)마다 자기 group 의 워크스페이스만 보낸다. hello 전 클라이언트는 아직 목록을 받지 않는다.
function broadcastState(manager: WorkspaceManager) {
  const accounts = listAccounts();
  for (const [ws, ch] of channels) {
    const group = clientGroups.get(ws);
    if (group) ch.send({ t: "state", workspaces: manager.snapshot(group), claudeAccounts: accounts });
  }
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  let file = path.join(config.webDist, url.pathname === "/" ? "index.html" : url.pathname);
  if (!file.startsWith(config.webDist) || !fs.existsSync(file)) file = path.join(config.webDist, "index.html");
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end("web UI not built (pnpm build)"); }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}
