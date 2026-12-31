import fs from "node:fs";

// 다리 로그. JSON Lines 를 stdout 과 파일(~/.agent-terminal/slack-bridge.log) 양쪽에 남긴다. 형식은 데몬 로그와 같다.
export type LogLevel = "debug" | "info" | "warn" | "error";

let file: string | null = null;
export function setLogFile(path: string) { file = path; }

function write(level: LogLevel, msg: string, data?: Record<string, unknown>) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, src: "slack-bridge", msg, ...data }) + "\n";
  (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line);
  if (file) { try { fs.appendFileSync(file, line); } catch { /* 로그 실패로 다리를 멈추지 않는다 */ } }
}

export const log = {
  debug: (msg: string, data?: Record<string, unknown>) => write("debug", msg, data),
  info: (msg: string, data?: Record<string, unknown>) => write("info", msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => write("warn", msg, data),
  error: (msg: string, data?: Record<string, unknown>) => write("error", msg, data),
};

export function errorInfo(e: unknown): Record<string, unknown> {
  if (e instanceof Error) return { error: e.message, stack: e.stack };
  return { error: String(e) };
}
