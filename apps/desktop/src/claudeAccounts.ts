import fs from "node:fs";
import path from "node:path";

// 메뉴가 보여 줄 Claude Code 계정 목록. 데몬과 같은 규칙(<dataDir>/claude-accounts/<이름>/.claude.json 의 oauthAccount)을 파일로 읽는다.
// 생성·삭제는 데몬(프로토콜 accounts.create/remove)이 하고, 메뉴는 렌더러의 window.__app 을 통해 그것을 부른다.
export const ACCOUNTS_DIR = "claude-accounts";
export const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface ClaudeAccountView { name: string; email: string | null }

export function readClaudeAccounts(dataDir: string): ClaudeAccountView[] {
  const root = path.join(dataDir, ACCOUNTS_DIR);
  let names: string[];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; }
  return names.filter((n) => ACCOUNT_NAME_RE.test(n)).map((name) => {
    let email: string | null = null;
    try {
      const json = JSON.parse(fs.readFileSync(path.join(root, name, ".claude.json"), "utf8")) as { oauthAccount?: { emailAddress?: string } };
      email = json.oauthAccount?.emailAddress ?? null;
    } catch { /* 로그인 전 */ }
    return { name, email };
  });
}
