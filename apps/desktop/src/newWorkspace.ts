import fs from "node:fs";
import path from "node:path";

// Cmd+N(New Workspace Here) 으로 만든 워크스페이스의 셸에서 먼저 실행할 명령.
//   <dataDir>/new-workspace.json = { "command": "" }
//   기본값은 빈 글 — 새 워크스페이스는 셸만 연다. `claude` 처럼 무언가를 자동으로 실행하려면 메뉴에서 명령을 적는다.
//   명령이 끝나면 데몬이 같은 셸을 다시 띄우므로 워크스페이스는 남는다.
//   계정은 앱이 아니라 창(사이드바 아래 고르개)이 정한다 — 렌더러가 localStorage 에 들고 workspace.create 에 싣는다.
export const NEW_WORKSPACE_FILE = "new-workspace.json";
export const DEFAULT_NEW_WORKSPACE_COMMAND = "";

export function readNewWorkspaceCommand(dataDir: string): string {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(dataDir, NEW_WORKSPACE_FILE), "utf8")) as { command?: unknown };
    return typeof json.command === "string" ? json.command.trim() : DEFAULT_NEW_WORKSPACE_COMMAND;
  } catch { return DEFAULT_NEW_WORKSPACE_COMMAND; }
}

export function writeNewWorkspaceCommand(dataDir: string, command: string) {
  const file = path.join(dataDir, NEW_WORKSPACE_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ command: command.trim() }, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}
