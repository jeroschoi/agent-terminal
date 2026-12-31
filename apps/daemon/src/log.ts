// 데몬 로그. stdout 에 JSON Lines 로 쓰며, Electron 이 띄운 데몬은 stdout 이 ~/.agent-terminal/daemon.log 로 간다.
// 나중에 문제를 추적할 수 있도록 시각·레벨·출처(daemon/client)를 항상 붙인다.
export type LogLevel = "debug" | "info" | "warn" | "error";

interface LogEntry { ts: string; level: LogLevel; src: "daemon" | "client"; msg: string; [k: string]: unknown }

function write(entry: LogEntry) {
  const line = JSON.stringify(entry) + "\n";
  if (entry.level === "error" || entry.level === "warn") process.stderr.write(line);
  else process.stdout.write(line);
}

function daemon(level: LogLevel, msg: string, data?: Record<string, unknown>) {
  write({ ts: new Date().toISOString(), level, src: "daemon", msg, ...data });
}

export const log = {
  debug: (msg: string, data?: Record<string, unknown>) => daemon("debug", msg, data),
  info: (msg: string, data?: Record<string, unknown>) => daemon("info", msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => daemon("warn", msg, data),
  error: (msg: string, data?: Record<string, unknown>) => daemon("error", msg, data),
  // 웹/데스크톱 클라이언트가 보낸 로그를 같은 파일에 같은 형식으로 남긴다.
  client: (clientId: string, level: LogLevel, msg: string, data?: Record<string, unknown>) =>
    write({ ts: new Date().toISOString(), level, src: "client", clientId, msg, ...data }),
};

// Error 객체는 JSON.stringify 하면 빈 객체가 되므로 메시지·스택만 뽑는다.
export function errorInfo(e: unknown): Record<string, unknown> {
  if (e instanceof Error) return { error: e.message, stack: e.stack };
  return { error: String(e) };
}
