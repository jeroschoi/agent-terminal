import { AgentTracker } from "./agents.js";
import { startSlackBridge } from "./bridge.js";
import { config } from "./config.js";
import { AccountFailover } from "./failover.js";
import { ensureLocalDevice, loadDaemonKeys } from "./keys.js";
import { errorInfo, log } from "./log.js";
import { Observer } from "./observer.js";
import { ResumeTracker } from "./resume.js";
import { broadcast, startServer } from "./server.js";
import { Store } from "./store.js";
import { UsageWatcher } from "./usage.js";
import { WorkspaceManager } from "./workspace.js";

// 1. 저장소 열기 → 2. 데몬 신원 키·로컬 기기 준비 → 3. 워크스페이스 복원 → 4. 에이전트 추적기 준비(서버가 Codex hook 을 넘겨준다) → 5. HTTP/WS 서버 기동 → 6. 추적·한도 감시 시작 → 7. Slack 다리(설정돼 있으면) 자식으로 기동
const store = new Store(config.dataDir);
const daemonKeys = loadDaemonKeys(config.dataDir);
const localDevice = ensureLocalDevice(config.dataDir, daemonKeys, store);
const manager = new WorkspaceManager(store);
// 재시작 전 세션 기록(resume.json). 복원 때 읽고, 에이전트 매핑이 바뀔 때마다 다시 쓴다.
const resume = new ResumeTracker(config.dataDir);
manager.restore(resume);
const agents = new AgentTracker(() => manager.allSurfaces(), () => {
  resume.record(manager.workspaces.values(), (surfaceId, sessionId) => agents.transcriptOf(surfaceId, sessionId));
  manager.emitChange();
});
// 한도가 바뀌면 붙어 있는 모든 창에 뿌린다(계정별 화면 필터는 클라이언트가 한다).
const usage = new UsageWatcher((accounts) => broadcast({ t: "claude.usage", accounts }));
// 관찰자 스레드는 워크스페이스 단위라 모든 창에 뿌리고, 클라이언트가 자기 워크스페이스 것만 그린다.
const observer = new Observer(store, manager, agents, (workspaceId, messages, busy) => broadcast({ t: "observer.thread", workspaceId, messages, busy }));
// 한도 자동 전환은 StopFailure hook 을 서버에서 넘겨받고, 대상 계정은 한도 감시의 최신 값으로 고른다.
const failover = new AccountFailover(manager, () => usage.current());
const server = startServer({ manager, store, daemonKeys, localDevice, agents, usage, observer, failover });
agents.start();
usage.start();
const slackBridge = startSlackBridge();

function shutdown(signal: string) {
  log.info("shutting down", { signal, pid: process.pid });
  // 추적기를 먼저 멈춰야 아래에서 셸을 죽일 때 "세션 사라짐" 으로 resume 기록이 비워지지 않는다.
  agents.stop();
  resume.stop();
  usage.stop();
  slackBridge.stop();
  for (const ws of manager.workspaces.values()) for (const s of ws.surfaces.values()) s.kill();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("uncaughtException", (e) => log.error("uncaught exception", errorInfo(e)));
process.on("unhandledRejection", (e) => log.error("unhandled rejection", errorInfo(e)));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGHUP", () => shutdown("SIGHUP"));
