import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { app } from "electron";

// 데스크톱은 항상 루프백으로 붙는다 (로컬 기기 자격증명은 루프백에서만 받을 수 있다).
// 데몬의 실제 바인드 주소(폰 접속용 0.0.0.0 등)는 데몬이 ~/.agent-terminal/config.json 에서 읽는다.
const HOST = "127.0.0.1";
const PORT = Number(process.env.AT_PORT ?? 7420);
const DATA_DIR = process.env.AT_DATA_DIR ?? path.join(os.homedir(), ".agent-terminal");
export const DAEMON_URL = `http://${HOST}:${PORT}`;

function isListening(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port: PORT });
    s.once("connect", () => { s.end(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

// node-pty 네이티브 모듈은 Node ABI 에 묶여 있어 Electron 내장 Node 가 아니라 시스템 node 로 데몬을 띄운다.
// Finder 에서 실행하면 PATH 가 비어 있으므로 로그인 셸로 node 위치를 알아낸다.
function resolveNode(): string {
  if (process.env.AT_NODE) return process.env.AT_NODE;
  try {
    return execFileSync("/bin/zsh", ["-lc", "command -v node"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("node not found on PATH (set AT_NODE=/path/to/node)");
  }
}

// 데몬 번들과 웹 정적 파일 위치. 패키징된 앱(agent-terminal.app)은 Resources/ 아래, 개발 중에는 모노레포 경로.
function locateBundles(): { entry: string; webDist: string } {
  if (app.isPackaged) {
    return {
      entry: path.join(process.resourcesPath, "daemon", "dist", "index.cjs"),
      webDist: path.join(process.resourcesPath, "web", "dist"),
    };
  }
  return {
    entry: path.resolve(__dirname, "../../daemon/dist/index.cjs"),
    webDist: path.resolve(__dirname, "../../web/dist"),
  };
}

// 데몬이 없으면 앱과 분리된(detached) 프로세스로 띄운다. 앱을 꺼도 데몬과 셸은 계속 산다.
export async function ensureDaemon(): Promise<void> {
  if (await isListening()) return;
  const { entry, webDist } = locateBundles();
  if (!fs.existsSync(entry)) throw new Error(`daemon bundle not found: ${entry} (pnpm build)`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const log = fs.openSync(path.join(DATA_DIR, "daemon.log"), "a");
  const child = spawn(resolveNode(), [entry], {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, AT_DATA_DIR: DATA_DIR, AT_WEB_DIST: webDist },
  });
  child.unref();
  console.log("[desktop] daemon spawned", { pid: child.pid, node: resolveNode(), entry });
  fs.writeFileSync(path.join(DATA_DIR, "daemon.pid"), String(child.pid));
  for (let i = 0; i < 50; i++) {
    if (await isListening()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("daemon did not start within 5s (see ~/.agent-terminal/daemon.log)");
}
