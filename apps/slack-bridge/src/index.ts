import path from "node:path";
import { Bridge } from "./bridge.js";
import { loadConfig } from "./config.js";
import { DaemonClient } from "./daemon.js";
import { errorInfo, log, setLogFile } from "./log.js";
import { SlackTransport } from "./slack.js";
import { Store } from "./store.js";

// 1. 설정 → 2. 매핑 저장소 → 3. 데몬 연결(관찰자) → 4. Slack 연결 → 5. 다리 조립
const config = loadConfig();
setLogFile(path.join(config.dataDir, "slack-bridge.log"));
const store = new Store(config.dataDir);
const daemon = new DaemonClient(`ws://127.0.0.1:${config.port}/ws`, config.dataDir);
daemon.start();

let bridge: Bridge | null = null;
const watched = new Map(config.watchChannels.map((r) => [r.channel, { includeBots: r.includeBots }]));
const slack = new SlackTransport(
  config.botToken, config.appToken,
  (m, kind) => (kind === "watch" ? bridge?.handleWatched(m) : bridge?.handleMessage(m)) ?? Promise.resolve(),
  // 채널의 일반 메시지는 이미 매핑된 스레드의 답글일 때만 받는다(멘션·DM 은 언제나). 감시 채널의 새 글(watch)은 언제나.
  (m, kind) => kind === "watch" || kind !== "thread" || (!!m.threadTs && !!store.get(`${m.channel}:${m.threadTs}`)),
  watched,
);
slack.botUserId()
  .then(async (botUserId) => {
    bridge = new Bridge(config, daemon, store, slack, botUserId);
    await slack.start();
    log.info("slack bridge started", { botUserId, port: config.port, allowedUsers: config.allowedUsers.length, defaultCwd: config.defaultCwd, group: config.group, watchChannels: config.watchChannels.map((r) => `${r.name}(${r.channel})`) });
  })
  .catch((e) => { log.error("slack bridge failed to start", errorInfo(e)); process.exit(1); });

process.on("uncaughtException", (e) => log.error("uncaught exception", errorInfo(e)));
process.on("unhandledRejection", (e) => log.error("unhandled rejection", errorInfo(e)));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { log.info("shutting down", { signal: sig }); daemon.stop(); process.exit(0); });
