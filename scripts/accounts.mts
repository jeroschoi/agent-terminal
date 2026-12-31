// 시나리오: Claude 계정 분리 + git 브랜치 표시. 격리 데몬(AT_PORT/AT_DATA_DIR)에서 돌린다. 모델 호출 없음.
//   1. state 에 claudeAccounts 가 실려 오고 처음엔 비어 있다
//   2. accounts.create → 디렉토리 + 공유 항목 심볼릭 링크(settings.json·sessions 등) + state 갱신(로그인 전이라 email null)
//   3. 그 계정으로 workspace.create(command 로 CLAUDE_CONFIG_DIR 을 찍음) → 셸 출력에 그 계정 디렉토리가 보이고 WorkspaceInfo.claudeAccount 가 그 이름
//   4. fromWorkspaceId 로 만든 워크스페이스(Cmd+N)는 계정을 잇는다 · 모르는 계정 이름은 기본 계정(null)으로 떨어진다 · 빈 글은 "명시적으로 기본 계정"
//   5. git 저장소 디렉토리로 만든 워크스페이스는 surfaces[0].branch 에 브랜치가 실린다(checkout 하면 바뀐다)
//   5b. 처음 보는 디렉토리로 만든 워크스페이스는 그 계정 .claude.json 에 폴더 신뢰가 미리 적힌다(TUI 확인 창 회피)
//   5c. surface.peek 는 붙지 않은 surface 의 화면을 한 번 돌려준다(Slack `!at screen`)
//   6. accounts.remove → 디렉토리 삭제 + state 에서 사라짐, ~/.claude 원본은 그대로
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SecureClient, localCredentials, DATA_DIR, strip, wait } from "./lib/client.mts";

type Ws = { id: string; name: string; cwd: string; claudeAccount: string | null; surfaces: { id: string; branch?: string | null }[] };
type Acct = { name: string; email: string | null; configDir: string };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const c = await new SecureClient(localCredentials(), "accounts-test").connect();
const accounts = () => ((c.events as { t: string; claudeAccounts?: Acct[] }[]).filter((e) => e.t === "state").at(-1)?.claudeAccounts ?? []);
const wsList = () => (c.state as Ws[] | null) ?? [];
const created: string[] = [];
const create = async (m: Record<string, unknown>) => {
  const base = c.events.length;
  c.send({ t: "workspace.create", ...m } as never);
  const ev = await c.nextFrom(base, "workspace.created", 10_000);
  await c.until(() => wsList().some((w) => w.id === ev.workspaceId));
  created.push(ev.workspaceId);
  return wsList().find((w) => w.id === ev.workspaceId)!;
};

// 1. 처음엔 비어 있다
check("state carries claudeAccounts (empty at first)", Array.isArray(accounts()) && accounts().length === 0);

// 2. 계정 생성
const name = `t${process.pid % 10000}`;
c.send({ t: "accounts.create", name } as never);
await c.until(() => accounts().some((a) => a.name === name), 5000);
const acct = accounts().find((a) => a.name === name)!;
const dir = path.join(DATA_DIR, "claude-accounts", name);
check("accounts.create → listed with email null and configDir", acct.email === null && acct.configDir === dir && fs.existsSync(dir));
const linked = (item: string) => { try { return fs.lstatSync(path.join(dir, item)).isSymbolicLink() && fs.readlinkSync(path.join(dir, item)) === path.join(os.homedir(), ".claude", item); } catch { return false; } };
check("shared items are symlinks into ~/.claude (settings.json, sessions, skills)", linked("settings.json") && linked("sessions") && linked("skills"));

// 3. 그 계정으로 워크스페이스 → 셸 env
const w1 = await create({ cwd: "~", name: "acct-env", claudeAccount: name, command: "printf 'CFG=%s\\n' \"$CLAUDE_CONFIG_DIR\"" });
check("WorkspaceInfo.claudeAccount is the account name", w1.claudeAccount === name);
const sid = w1.surfaces[0]!.id;
c.send({ t: "surface.attach", surfaceId: sid, cols: 100, rows: 30 });
await c.next("surface.snapshot", 5000);
const seen = () => strip((c.snap?.data ?? "") + (c.out[sid] ?? ""));
await c.until(() => seen().includes(`CFG=${dir}`), 15_000).catch(() => undefined);
check("shell sees CLAUDE_CONFIG_DIR of that account", seen().includes(`CFG=${dir}`));

// 4. 상속과 모르는 이름
const w2 = await create({ fromWorkspaceId: w1.id, name: "acct-inherit" });
check("workspace made from another (Cmd+N) inherits the account", w2.claudeAccount === name);
const w3 = await create({ cwd: "~", name: "acct-unknown", claudeAccount: "no-such-account" });
check("unknown account falls back to default (null)", w3.claudeAccount === null);
// 앱 메뉴가 "기본 계정" 을 고르면 빈 글을 실어 보낸다. 그때는 원본 워크스페이스의 계정을 잇지 않고 기본 계정(~/.claude)으로 떨어져야 한다.
const w3b = await create({ fromWorkspaceId: w1.id, name: "acct-explicit-default", claudeAccount: "" });
check("empty claudeAccount means the default account, not inheritance", !w3b.claudeAccount);

// 5. git 브랜치
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "at-branch-"));
execSync("git init -q -b main && git -c user.email=a@b -c user.name=t commit -q --allow-empty -m init", { cwd: repo });
const w4 = await create({ cwd: repo, name: "branch-ws" });
await c.until(() => wsList().find((w) => w.id === w4.id)?.surfaces[0]?.branch === "main", 5000).catch(() => undefined);
check("workspace in a git repo reports branch main", wsList().find((w) => w.id === w4.id)?.surfaces[0]?.branch === "main");
execSync("git checkout -q -b feature/branch-test", { cwd: repo });
await c.until(() => wsList().find((w) => w.id === w4.id)?.surfaces[0]?.branch === "feature/branch-test", 5000).catch(() => undefined);
check("checkout updates the branch in state", wsList().find((w) => w.id === w4.id)?.surfaces[0]?.branch === "feature/branch-test");
check("workspace outside a repo has branch null", wsList().find((w) => w.id === w1.id)?.surfaces[0]?.branch === null);

// 5b. 폴더 신뢰 미리 허용: 처음 보는 디렉토리로 워크스페이스를 만들면 그 계정의 .claude.json 에 신뢰가 적힌다(TUI 확인 창 회피).
const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "at-trust-"));
const acctJson = path.join(dir, ".claude.json");
const trusted = (d: string) => { try { return JSON.parse(fs.readFileSync(acctJson, "utf8")).projects?.[d]?.hasTrustDialogAccepted === true; } catch { return false; } };
check("fresh dir is not trusted before the workspace exists", !trusted(fresh));
const w5 = await create({ cwd: fresh, name: "trust-ws", claudeAccount: name });
check("creating a workspace marks its cwd as trusted in the account .claude.json", trusted(fresh));
check("trust mark keeps the workspace intact", w5.claudeAccount === name && w5.cwd === fresh);

// 5c. surface.peek: 붙지 않고 화면만 한 번 받는다(다리의 `!at screen`). 화면 크기는 건드리지 않는다.
const peekId = w4.surfaces[0]!.id;
const base = c.events.length;
c.send({ t: "surface.peek", surfaceId: peekId } as never);
const snap = await c.nextFrom(base, "surface.snapshot", 5000).catch(() => null);
check("surface.peek returns a snapshot of a surface we never attached to", snap?.surfaceId === peekId && typeof snap?.data === "string");

// 6. 계정 삭제
c.send({ t: "accounts.remove", name } as never);
await c.until(() => !accounts().some((a) => a.name === name), 5000);
check("accounts.remove deletes the dir and ~/.claude/settings.json survives", !fs.existsSync(dir) && fs.existsSync(path.join(os.homedir(), ".claude", "settings.json")));

// 정리
for (const id of created) c.send({ t: "workspace.close", workspaceId: id });
await wait(500);
fs.rmSync(repo, { recursive: true, force: true });
fs.rmSync(fresh, { recursive: true, force: true });
c.close();
const ok = results.every(Boolean);
console.log(ok ? "ACCOUNTS OK" : "ACCOUNTS FAIL");
process.exit(ok ? 0 : 1);
