import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";

// Slack 다리(apps/slack-bridge)를 데몬의 자식 프로세스로 띄운다 — 앱만 켜면 Slack 까지 따라오게.
//   켜는 조건: <dataDir>/slack.json 이 있고 AT_SLACK_BRIDGE 가 "0" 이 아닐 때. 테스트용 격리 데몬은 slack.json 이 없어 자동으로 꺼진다.
//   실행: 로그인 셸 + ~/.zshrc 명시 source → Finder 에서 연 앱이라 환경이 비어 있어도 SLACK_BOT_TOKEN/SLACK_APP_TOKEN 을 얻는다(slack.json 에 넣어도 된다).
//   재시작: 다리는 절전 복귀·긴 단절 때 스스로 exit(1) 하므로 죽으면 다시 띄운다. 30초 안에 또 죽으면 30초, 아니면 5초 뒤.
//   감시(2026-09-18 13:12): dataDir 을 fs.watch 로 지켜 slack.json 이 생기면 띄우고, 없어지면 내리고, 재시작이 필요한 값(토큰·cwd·group·claudeArgs)이
//     바뀌면 다리만 다시 띄운다 — 앱 메뉴 "Slack → 봇 토큰 설정…" 이 데몬 재시작 없이 통하게. allowedUsers 는 다리가 메시지마다 읽으므로 재시작하지 않는다.
//   번들 위치: AT_SLACK_BRIDGE_ENTRY > 데몬 번들 기준 ../../slack-bridge/dist/index.cjs (저장소·패키징 앱 모두 이 상대 경로).
// launchd 등으로 따로 띄운 다리와는 둘 중 하나만 써야 한다 — 둘 다 뜨면 같은 멘션에 두 번 답한다.

const here = path.dirname(fileURLToPath(import.meta.url));
const RESTART_QUICK_MS = 5_000;
const RESTART_SLOW_MS = 30_000;
const RESTART_ON_CHANGE_MS = 1_000;
const WATCH_DEBOUNCE_MS = 500;
const SETTINGS_FILE = "slack.json";

export interface SlackBridgeHandle { stop(): void }

// 재시작이 필요한 설정만 골라 지문을 만든다. 파일이 없거나 깨졌으면 null(= 다리를 띄우지 않는다).
function settingsFingerprint(file: string): string | null {
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const { botToken, appToken, defaultCwd, projectsRoot, group, claudeArgs, watchEnabled, watchChannels } = json;
    return crypto.createHash("sha256").update(JSON.stringify({ botToken, appToken, defaultCwd, projectsRoot, group, claudeArgs, watchEnabled, watchChannels })).digest("hex");
  } catch { return null; }
}

export function startSlackBridge(): SlackBridgeHandle {
  const entry = process.env.AT_SLACK_BRIDGE_ENTRY ?? path.resolve(here, "../../slack-bridge/dist/index.cjs");
  const settings = path.join(config.dataDir, SETTINGS_FILE);
  if (process.env.AT_SLACK_BRIDGE === "0") {
    log.info("slack bridge disabled", { settings, reason: "AT_SLACK_BRIDGE=0" });
    return { stop() {} };
  }
  if (!fs.existsSync(entry)) {
    log.warn("slack bridge bundle not found — not starting", { entry });
    return { stop() {} };
  }

  let child: ChildProcess | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopping = false;
  let restartDelay: number | null = null;
  let fingerprint = settingsFingerprint(settings);

  // 1. 로그인 셸로 띄운다(토큰 확보) → 2. stderr 는 데몬 로그로 흘린다 → 3. 죽으면 간격을 두고 다시 띄운다
  const launch = () => {
    timer = null;
    if (stopping || child || fingerprint === null) return;
    const startedAt = Date.now();
    child = spawn("/bin/zsh", ["-lc", 'source ~/.zshrc >/dev/null 2>&1; exec "$0" "$1"', process.execPath, entry], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, AT_PORT: String(config.port), AT_DATA_DIR: config.dataDir },
    });
    log.info("slack bridge spawned", { pid: child.pid, entry });
    child.stderr?.on("data", (buf: Buffer) => {
      for (const line of String(buf).split("\n")) {
        if (!line.trim() || /ExperimentalWarning|trace-warnings/.test(line)) continue;
        log.warn("slack bridge stderr", { line });
      }
    });
    child.on("error", (e) => log.error("slack bridge spawn failed", errorInfo(e)));
    child.on("exit", (code, signal) => {
      child = null;
      if (stopping) return;
      if (fingerprint === null) { log.info("slack bridge stopped (slack.json gone)"); return; }
      const delay = restartDelay ?? (Date.now() - startedAt < RESTART_SLOW_MS ? RESTART_SLOW_MS : RESTART_QUICK_MS);
      restartDelay = null;
      log.warn("slack bridge exited — restarting", { code, signal, delayMs: delay });
      timer = setTimeout(launch, delay);
    });
  };

  // slack.json 생성 → 띄움 · 삭제 → 내림 · 재시작 대상 값 변경 → 1초 뒤 다시 띄움 · 그 밖의 변경(allowedUsers 등) → 무시
  const reconcile = () => {
    const next = settingsFingerprint(settings);
    if (next === fingerprint) return;
    const was = fingerprint;
    fingerprint = next;
    if (next === null) {
      log.info("slack.json removed — stopping slack bridge");
      if (timer) { clearTimeout(timer); timer = null; }
      child?.kill("SIGTERM");
      return;
    }
    if (was === null) { log.info("slack.json appeared — starting slack bridge"); if (!child && !timer) launch(); return; }
    log.info("slack.json changed — restarting slack bridge");
    restartDelay = RESTART_ON_CHANGE_MS;
    if (child) child.kill("SIGTERM");
    else if (!timer) launch();
  };

  let debounce: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    watcher = fs.watch(config.dataDir, (_event, file) => {
      if (file !== SETTINGS_FILE) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(reconcile, WATCH_DEBOUNCE_MS);
    });
  } catch (e) {
    log.warn("slack.json watch failed — bridge follows boot-time settings only", errorInfo(e));
  }

  if (fingerprint === null) log.info("slack bridge idle", { settings, reason: "no slack.json — will start when it appears" });
  else launch();

  return {
    stop() {
      stopping = true;
      watcher?.close();
      if (debounce) clearTimeout(debounce);
      if (timer) clearTimeout(timer);
      child?.kill("SIGTERM");
    },
  };
}
