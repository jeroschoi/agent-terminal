import fs from "node:fs";
import path from "node:path";

// 접근 요청 기록: 허용 목록(slack.json 의 allowedUsers) 밖 사용자가 글을 보내면 여기 남긴다. 앱 메뉴 "Slack → 접근 요청" 이 이 파일을 읽어
// 허용/지우기를 하고, 허용은 slack.json 의 allowedUsers 에 들어간다(다리는 그 목록을 메시지마다 다시 읽으므로 재시작 불필요).
//   <dataDir>/slack-access.json = { requests: { "<Slack 사용자 ID>": { name?, channel, firstSeen, lastSeen, count } } }
export const ACCESS_FILE = "slack-access.json";

export interface AccessRequest { name?: string; channel: string; firstSeen: number; lastSeen: number; count: number }
export interface AccessFile { requests: Record<string, AccessRequest> }

export function readAccess(dataDir: string): AccessFile {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(dataDir, ACCESS_FILE), "utf8")) as Partial<AccessFile>;
    return { requests: json.requests && typeof json.requests === "object" ? json.requests : {} };
  } catch { return { requests: {} }; }
}

// 임시 파일에 쓰고 rename 해 앱 메뉴가 읽는 도중 반쯤 쓰인 파일을 보지 않게 한다.
export function writeAccess(dataDir: string, file: AccessFile) {
  const target = path.join(dataDir, ACCESS_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(file, null, 2));
  fs.renameSync(`${target}.tmp`, target);
}

// 1. 기존 기록 읽기 → 2. 같은 사용자면 횟수·마지막 시각 갱신, 처음이면 새 항목 → 3. 저장. 이름은 알 수 있을 때만 채운다.
export function recordAccessRequest(dataDir: string, user: string, channel: string, name?: string): AccessRequest {
  const file = readAccess(dataDir);
  const now = Date.now();
  const prev = file.requests[user];
  const next: AccessRequest = prev
    ? { ...prev, name: name ?? prev.name, channel, lastSeen: now, count: prev.count + 1 }
    : { name, channel, firstSeen: now, lastSeen: now, count: 1 };
  file.requests[user] = next;
  writeAccess(dataDir, file);
  return next;
}
