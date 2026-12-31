// at — agent-terminal 루프백 CLI. 오케스트레이터 세션이 Bash 로 워커 세션을 띄우고(spawn) 목록을 보고(list) 정리한다(close).
//   at spawn [--cwd <dir>] [--worktree <branch>] [--name <워크스페이스 이름>] [--group <창>] -- <명령...>
//   at list [--json]
//   at close <workspaceId>
//   at resume [--dry-run] [--include-dead] [--group <창>] [세션ID|세션이름 ...]
//   at snapshot [--out <file>] [--summarize ...]   (재시작 전 세션 매핑 + 인계 메모)
// 같은 맥의 데몬(AT_PORT, 기본 7420)에 로컬 기기 자격증명(AT_DATA_DIR/local-device.json)으로 붙는다.
// 워커는 새 워크스페이스로 만들어지므로 사이드바에 곧바로 나타나고, 클릭하면 진행 화면이 보인다.
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DATA_DIR, SecureClient, localCredentials, wait } from "./lib/client.mts";
// 데몬과 같은 발췌·마스킹·메모 형식을 쓴다(순수 모듈이라 데몬 설정을 끌어오지 않는다).
import { SUMMARY_SYSTEM_PROMPT, buildHandoffNote, buildSummaryPrompt, handoffDir, handoffFile, type HandoffMeta } from "../apps/daemon/src/handoff.ts";
import { excerptOf, redact } from "../apps/daemon/src/transcript.ts";

type Agent = { kind: string; sessionId: string; name: string | null; status: string; waitingFor: string | null } | null;
type Ws = { id: string; name: string; cwd: string; group: string; claudeAccount?: string | null; surfaces: { id: string; alive: boolean; pid: number | null; agent?: (Agent & { cwd?: string; updatedAt?: number }) }[] };

// 요약 모델 호출 상한. 하위 명령은 모듈 맨 위에서 바로 실행되므로 상수는 그 앞에 둔다(뒤에 두면 TDZ 오류, 2026-11-06 실측).
const SUMMARIZER_TIMEOUT_MS = 180_000;

const USAGE = `usage:
  at spawn [--cwd <dir>] [--worktree <branch>] [--name <name>] [--group <group>] -- <command...>
  at list [--json]
  at close <workspaceId>
  at resume [--dry-run] [--include-dead] [--group <group>] [sessionId|sessionName ...]
  at snapshot [--out <file>]      (지금 데몬의 워크스페이스↔세션 매핑을 resume.json 으로 — 재시작 뒤 되살리기용)
              [--summarize [--model haiku] [--concurrency 3] [--max-turns 60] [--max-chars 32000] [--only <세션ID|이름>]...]
              (--summarize: 세션마다 기록을 요약한 인계 메모를 <dataDir>/handoff/<세션ID>.md 로 — 재시작 뒤 --resume 이 안 되면 그 메모로 새 세션)
env: AT_PORT(7420) AT_DATA_DIR(~/.agent-terminal) AT_WORKTREE_ROOT(~/IdeaProjects/worktrees) AT_FORCE_FALLBACK(입력 주입 경로 강제)
     AT_CLAUDE_SESSIONS_DIR(~/.claude/sessions) AT_HANDOFF_CLAUDE_CMD(요약에 쓰는 claude 명령, 테스트용 가짜)`;

const [sub, ...rest] = process.argv.slice(2);
try {
  if (sub === "spawn") await spawnWorker(rest);
  else if (sub === "list") await list(rest.includes("--json"));
  else if (sub === "close") await close(rest[0]);
  else if (sub === "resume") await resumeSessions(rest);
  else if (sub === "snapshot") await snapshot(rest);
  else { console.error(USAGE); process.exit(2); }
  process.exit(0);
} catch (e) {
  console.error(`at ${sub ?? ""} failed: ${(e as Error).message}`);
  process.exit(1);
}

// ---- spawn -------------------------------------------------------------------------------------------------

async function spawnWorker(args: string[]) {
  const o = parseSpawnArgs(args);
  if (!o.command) throw new Error(`command is required\n${USAGE}`);
  let cwd = path.resolve(o.cwd ?? process.cwd());
  if (!fs.existsSync(cwd)) throw new Error(`cwd not found: ${cwd}`);
  let worktree: string | null = null;
  if (o.worktree) { cwd = ensureWorktree(cwd, o.worktree); worktree = cwd; }

  // 1. 데몬에 워크스페이스 생성을 요청한다(command 포함). command 를 아는 데몬은 셸이 뜰 때 바로 실행하고 응답에 command 를 되돌려 준다.
  const c = await new SecureClient(localCredentials(), "at").connect(o.group);
  const baseline = c.events.length;
  c.send({ t: "workspace.create", cwd, name: o.name, command: o.command });
  const created = await c.nextFrom(baseline, "workspace.created", 10000);
  await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.id === created.workspaceId), 10000);
  const ws = (c.state as Ws[]).find((w) => w.id === created.workspaceId)!;
  const surfaceId = created.surfaceId ?? ws.surfaces[0]?.id;
  if (!surfaceId) throw new Error("workspace has no surface");

  // 2. 옛 데몬(command 를 모름)이면 프롬프트가 잠잠해질 때까지 기다렸다가 명령을 입력으로 흘려 넣는다.
  let injected: "daemon" | "fallback" = "daemon";
  if (!created.command || process.env.AT_FORCE_FALLBACK) {
    injected = "fallback";
    await injectViaInput(c, surfaceId, o.command);
  }
  c.close();
  console.log(JSON.stringify({ workspaceId: ws.id, surfaceId, name: ws.name, cwd, worktree, group: o.group, command: o.command, injected }));
}

function parseSpawnArgs(args: string[]) {
  const o: { cwd?: string; worktree?: string; name?: string; group: string; command?: string } = { group: "default" };
  const tokens: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (tokens.length === 0 && a === "--") { tokens.push(...args.slice(i + 1)); break; }
    if (tokens.length === 0 && a.startsWith("--")) {
      const v = args[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      if (a === "--cwd") o.cwd = v;
      else if (a === "--worktree") o.worktree = v;
      else if (a === "--name") o.name = v;
      else if (a === "--group") o.group = v;
      else throw new Error(`unknown option ${a}`);
      continue;
    }
    tokens.push(a);
  }
  if (tokens.length) o.command = tokens.map(shellQuote).join(" ");
  return o;
}

// 토큰 하나를 셸 한 단어로. 지시문처럼 공백·따옴표가 든 인자를 그대로 넘기기 위해 작은따옴표로 감싼다.
function shellQuote(t: string): string {
  return /^[A-Za-z0-9_./:=@,+%-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

// 워크트리 룰: ~/IdeaProjects/worktrees/<이름> 에 만들고, 브랜치 base 는 main(없으면 HEAD). 이미 있으면 그대로 쓴다.
// 인덱스(codegraph init -i)는 있으면 백그라운드로 만든다 — 큰 repo 는 몇 분 걸리므로 spawn 을 막지 않는다.
function ensureWorktree(repo: string, branch: string): string {
  const root = process.env.AT_WORKTREE_ROOT ?? path.join(os.homedir(), "IdeaProjects", "worktrees");
  const dir = path.join(root, branch.replace(/[\\/]/g, "-"));
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(root, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const exists = (ref: string) => { try { git("rev-parse", "--verify", "--quiet", ref); return true; } catch { return false; } };
  if (exists(`refs/heads/${branch}`)) git("worktree", "add", dir, branch);
  else git("worktree", "add", "-b", branch, dir, exists("refs/heads/main") ? "main" : "HEAD");
  try {
    const child = spawnProcess("codegraph", ["init", "-i"], { cwd: dir, detached: true, stdio: "ignore" });
    child.on("error", () => { /* codegraph 없음 — 인덱스 없이 진행 */ });
    child.unref();
  } catch { /* ignore */ }
  return dir;
}

// 셸 프롬프트가 잠잠해질 때까지(첫 출력 후 800ms 동안 새 출력 없음, 최대 20s) 기다린 뒤 명령 + CR 을 넣는다.
async function injectViaInput(c: SecureClient, surfaceId: string, command: string) {
  c.send({ t: "surface.attach", surfaceId, cols: 120, rows: 36 });
  await c.next("surface.snapshot", 5000).catch(() => undefined);
  const t0 = Date.now();
  let lastLen = -1, lastChange = Date.now();
  while (Date.now() - t0 < 20000) {
    const len = (c.out[surfaceId] ?? "").length;
    if (len !== lastLen) { lastLen = len; lastChange = Date.now(); }
    else if (len > 0 && Date.now() - lastChange > 800) break;
    await wait(100);
  }
  c.send({ t: "surface.input", surfaceId, data: `${command}\r` });
  await wait(300);
  c.send({ t: "surface.detach", surfaceId });
}

// ---- list / close ------------------------------------------------------------------------------------------

async function list(json: boolean) {
  const c = await new SecureClient(localCredentials(), "at").connect();
  const rows = (c.state as Ws[]).map((w) => {
    const s = w.surfaces[0];
    return { workspaceId: w.id, name: w.name, cwd: w.cwd, group: w.group, surfaceId: s?.id ?? null, alive: s?.alive ?? false, pid: s?.pid ?? null, agent: s?.agent ?? null };
  });
  c.close();
  if (json) return console.log(JSON.stringify(rows, null, 2));
  for (const r of rows) {
    const agent = r.agent ? `${r.agent.kind} ${r.agent.name ?? r.agent.sessionId.slice(0, 8)} ${r.agent.status}${r.agent.waitingFor ? ` (${r.agent.waitingFor})` : ""}` : "-";
    console.log(`${r.workspaceId}  ${r.alive ? "alive" : "dead "}  ${r.name.padEnd(24)}  ${agent.padEnd(40)}  ${r.cwd}`);
  }
}

async function close(workspaceId: string | undefined) {
  if (!workspaceId) throw new Error(`workspaceId is required\n${USAGE}`);
  const c = await new SecureClient(localCredentials(), "at").connect();
  if (!(c.state as Ws[]).some((w) => w.id === workspaceId)) throw new Error(`workspace not found: ${workspaceId}`);
  c.send({ t: "workspace.close", workspaceId });
  await c.until((x) => !(x.state as Ws[]).some((w) => w.id === workspaceId), 10000);
  c.close();
  console.log(JSON.stringify({ closed: workspaceId }));
}

// ---- resume ----------------------------------------------------------------------------------------------
// 다른 터미널(IDE·iTerm 등)에서 돌고 있는 Claude 세션을 이 데몬의 워크스페이스로 옮긴다.
// 레지스트리(~/.claude/sessions/<pid>.json)의 살아 있는 세션 가운데 아직 어느 워크스페이스에도 붙어 있지 않은 것마다
// `claude --resume <sessionId>` 를 실행하는 워크스페이스를 만든다(이름 = 세션 이름, cwd = 세션의 작업 디렉토리).
// 원래 프로세스는 건드리지 않는다 — 같은 대화가 두 곳에서 열리므로, 옮긴 뒤 옛 터미널 쪽은 사용자가 /exit 로 닫는다.
// --include-dead: pid 가 죽었는데 파일이 남은 항목(kill -9·데몬 재시작 뒤)도 되살린다. 인자를 주면 그 세션 ID·이름(부분 일치)만.

type RegistryEntry = { pid: number; sessionId: string; name?: string | null; cwd?: string | null; status?: string };

async function resumeSessions(args: string[]) {
  const o = parseResumeArgs(args);
  const c = await new SecureClient(localCredentials(), "at").connect(o.group);
  const attached = new Set((c.state as Ws[]).flatMap((w) => w.surfaces.map((s) => s.agent?.sessionId).filter((x): x is string => !!x)));

  // 1. 레지스트리에서 후보를 고른다: 살아 있고(또는 --include-dead), 워크스페이스에 아직 없고, 필터에 맞는 것.
  const candidates = readSessionRegistry().filter((e) => {
    if (attached.has(e.sessionId)) return false;
    if (!o.includeDead && !isAlive(e.pid)) return false;
    if (!o.filters.length) return true;
    return o.filters.some((f) => e.sessionId.startsWith(f) || (e.name ?? "").includes(f));
  });

  // 2. 세션마다 워크스페이스를 만든다. 옛 데몬이면 spawn 과 같은 입력 주입 경로로 넘어간다.
  const results: object[] = [];
  for (const e of candidates) {
    const cwd = e.cwd && fs.existsSync(e.cwd) ? e.cwd : os.homedir();
    const name = e.name ?? e.sessionId.slice(0, 8);
    const command = `claude --resume ${e.sessionId}`;
    const row = { sessionId: e.sessionId, name, cwd, pid: e.pid, alive: isAlive(e.pid), command };
    if (o.dryRun) { results.push(row); continue; }
    const baseline = c.events.length;
    c.send({ t: "workspace.create", cwd, name, command });
    const created = await c.nextFrom(baseline, "workspace.created", 10000);
    await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.id === created.workspaceId), 10000);
    const ws = (c.state as Ws[]).find((w) => w.id === created.workspaceId)!;
    const surfaceId = created.surfaceId ?? ws.surfaces[0]?.id;
    if (!surfaceId) throw new Error(`workspace has no surface: ${name}`);
    let injected: "daemon" | "fallback" = "daemon";
    if (!created.command || process.env.AT_FORCE_FALLBACK) { injected = "fallback"; await injectViaInput(c, surfaceId, command); }
    results.push({ ...row, workspaceId: ws.id, surfaceId, injected });
    await wait(300); // claude 가 한꺼번에 뜨지 않도록 잠깐 띄운다
  }
  c.close();
  console.log(JSON.stringify({ dryRun: o.dryRun, skippedAttached: attached.size, resumed: results }, null, 2));
}

// ---- snapshot ----------------------------------------------------------------------------------------
// 데몬이 평소에 스스로 쓰는 <dataDir>/resume.json 을, 그 기능이 없는 옛 데몬에서도 만들 수 있게 한 손 명령(2026-11-05 첫 전환용).
// 모든 창(group "*")의 워크스페이스를 훑어 세션이 붙은 것만 적는다. 계정은 워크스페이스의 것, transcript 경로는 그 계정 디렉토리에서 찾는다.
// 기존 파일의 설정(enabled·prompt·staggerMs)은 보존한다. 새 데몬은 기동 때 이 파일을 읽어 각 surface 를 claude --resume 으로 띄운다.
//
// --summarize(2026-11-06): 세션마다 transcript 발췌를 `claude -p` 로 요약해 <dataDir>/handoff/<세션ID>.md 인계 메모를 쓴다.
// 새 데몬은 기록이 지워졌거나 --resume 이 곧바로 실패한 세션을 이 메모를 첫 글로 한 새 세션으로 띄운다(apps/daemon/src/resume.ts).
// 요약은 세션 하나 = 모델 호출 하나(기본 haiku)라 --model·--concurrency 로 조절한다. 세션은 건드리지 않는다(기록 파일만 읽는다).
interface SnapshotSession { workspaceId: string; surfaceId: string; kind: string; sessionId: string; name: string | null; cwd: string; account: string | null; transcriptPath: string | null; status: string; updatedAt: number }

async function snapshot(args: string[]) {
  const o = parseSnapshotArgs(args);
  const c = await new SecureClient(localCredentials(), "at").connect("*");
  const sessions: SnapshotSession[] = [];
  const missing: string[] = [];
  for (const w of c.state as Ws[]) {
    const s = w.surfaces.find((x) => x.agent);
    if (!s?.agent) continue;
    const a = s.agent;
    const account = w.claudeAccount || null; // 옛 행은 기본 계정이 '' 로 온다
    const transcriptPath = a.kind === "claude" ? findTranscript(account, a.sessionId) : null;
    if (a.kind === "claude" && !transcriptPath) missing.push(`${w.name} ${a.sessionId}`);
    sessions.push({ workspaceId: w.id, surfaceId: s.id, kind: a.kind, sessionId: a.sessionId, name: a.name, cwd: a.cwd || w.cwd, account, transcriptPath, status: a.status, updatedAt: a.updatedAt ?? Date.now() });
  }
  c.close();
  let previous: Record<string, unknown> = {};
  try { previous = JSON.parse(fs.readFileSync(o.outFile, "utf8")); } catch { /* 처음 */ }
  const { enabled, prompt, staggerMs } = previous as { enabled?: boolean; prompt?: string; staggerMs?: number };
  const body = { enabled: enabled ?? true, ...(prompt ? { prompt } : {}), ...(staggerMs ? { staggerMs } : {}), savedAt: new Date().toISOString(), sessions };
  fs.writeFileSync(o.outFile, JSON.stringify(body, null, 2));
  const report: Record<string, unknown> = { file: o.outFile, sessions: sessions.length, transcriptMissing: missing };
  if (o.summarize) report.handoff = await summarizeSessions(sessions, o);
  console.log(JSON.stringify(report, null, 2));
}

interface SnapshotOptions { outFile: string; summarize: boolean; model: string; concurrency: number; maxTurns: number; maxChars: number; only: string[] }

function parseSnapshotArgs(args: string[]): SnapshotOptions {
  const o: SnapshotOptions = { outFile: path.join(DATA_DIR, "resume.json"), summarize: false, model: "haiku", concurrency: 3, maxTurns: 60, maxChars: 32_000, only: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => { const v = args[++i]; if (v === undefined) throw new Error(`missing value for ${a}`); return v; };
    if (a === "--out") o.outFile = value();
    else if (a === "--summarize") o.summarize = true;
    else if (a === "--model") o.model = value();
    else if (a === "--concurrency") o.concurrency = Math.max(1, Number(value()));
    else if (a === "--max-turns") o.maxTurns = Math.max(1, Number(value()));
    else if (a === "--max-chars") o.maxChars = Math.max(1000, Number(value()));
    else if (a === "--only") o.only.push(value());
    else throw new Error(`unknown option ${a}\n${USAGE}`);
  }
  return o;
}

// ---- 인계 메모(요약) ------------------------------------------------------------------------------------
// 1. 기록이 있는 Claude 세션만 고른다(--only 로 세션 ID·이름 부분 일치 필터) → 2. 발췌 + 비밀 마스킹 → 3. `claude -p` 로 요약 → 4. 메모 파일로 쓴다(임시 파일 → rename).
// 세션 하나가 실패해도 나머지는 계속한다. 실패한 세션은 메모가 없으므로 재시작 뒤 평소처럼 --resume 만 시도한다.
async function summarizeSessions(sessions: SnapshotSession[], o: SnapshotOptions) {
  const targets = sessions.filter((s) => s.kind === "claude" && s.transcriptPath && (!o.only.length || o.only.some((f) => s.sessionId.startsWith(f) || (s.name ?? "").includes(f))));
  fs.mkdirSync(handoffDir(DATA_DIR), { recursive: true });
  const written: object[] = [];
  const failed: object[] = [];
  const startedAt = Date.now();
  await mapLimit(targets, o.concurrency, async (s) => {
    try {
      const file = await writeHandoffNote(s, o);
      written.push({ name: s.name, sessionId: s.sessionId, file: file.path, chars: file.chars });
      console.error(`handoff ok   ${s.name ?? s.sessionId.slice(0, 8)} (${file.chars} chars)`);
    } catch (e) {
      failed.push({ name: s.name, sessionId: s.sessionId, error: (e as Error).message });
      console.error(`handoff FAIL ${s.name ?? s.sessionId.slice(0, 8)}: ${(e as Error).message}`);
    }
  });
  return { dir: handoffDir(DATA_DIR), model: o.model, written, failed, skipped: sessions.length - targets.length, seconds: Math.round((Date.now() - startedAt) / 1000) };
}

async function writeHandoffNote(s: SnapshotSession, o: SnapshotOptions): Promise<{ path: string; chars: number }> {
  const excerpt = redact(excerptOf(s.transcriptPath!, o.maxTurns, o.maxChars));
  if (!excerpt) throw new Error(`기록을 읽을 수 없습니다: ${s.transcriptPath}`);
  const meta: HandoffMeta = { name: s.name, sessionId: s.sessionId, cwd: s.cwd, account: s.account, transcriptPath: s.transcriptPath, savedAt: new Date() };
  const summary = await runSummarizer(buildSummaryPrompt(meta, excerpt), o.model, s.account);
  const note = buildHandoffNote(meta, summary);
  const file = handoffFile(DATA_DIR, s.sessionId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, note);
  fs.renameSync(tmp, file);
  return { path: file, chars: note.length };
}

// `claude -p --output-format json` 으로 요약 한 번. 프롬프트는 stdin(인자 길이 제한 회피), cwd 는 메모 디렉토리(프로젝트 CLAUDE.md 를 읽지 않게).
// 시스템 프롬프트는 관찰자와 같은 이유로 --system-prompt 로 통째로 바꾼다. 테스트는 AT_HANDOFF_CLAUDE_CMD 로 가짜를 넣는다(공백으로 나눠 인자까지 허용).
function runSummarizer(prompt: string, model: string, account: string | null): Promise<string> {
  const [cmd, ...cmdArgs] = (process.env.AT_HANDOFF_CLAUDE_CMD ?? "claude").split(/\s+/).filter(Boolean) as [string, ...string[]];
  const args = [...cmdArgs, "-p", "--output-format", "json", "--model", model, "--system-prompt", SUMMARY_SYSTEM_PROMPT];
  return new Promise((resolve, reject) => {
    const child = spawnProcess(cmd, args, { cwd: handoffDir(DATA_DIR), env: summarizerEnv(account), stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`요약 모델이 ${SUMMARIZER_TIMEOUT_MS / 1000}초 안에 답하지 않았습니다`)); }, SUMMARIZER_TIMEOUT_MS);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8").trim();
      let parsed: { type?: string; result?: unknown; is_error?: boolean } | null = null;
      try { parsed = JSON.parse(stdout) as typeof parsed; } catch { /* JSON 아님 */ }
      if (parsed?.type === "result" && !parsed.is_error && typeof parsed.result === "string" && parsed.result.trim()) return resolve(parsed.result);
      const reason = (typeof parsed?.result === "string" && parsed.result) || Buffer.concat(err).toString("utf8").trim().split("\n").slice(-3).join(" ") || stdout.slice(-300) || `exit ${code}`;
      reject(new Error(reason.slice(0, 500)));
    });
    child.stdin.end(prompt);
  });
}

// 요약 자식의 환경: 셸의 API 키·토큰 변수와 surface 식별자(AT_*)를 빼고(hook 이 어느 surface 의 사건으로 보고하지 않게, 중첩 claude 표식도 제거),
// 세션의 계정이 있으면 그 CLAUDE_CONFIG_DIR 을, 기본 계정이면 분리 계정 디렉토리가 아닌 CLAUDE_CONFIG_DIR 만 남긴다.
function summarizerEnv(account: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD)/i.test(k) && !/^(HOME|PATH)$/.test(k)) continue;
    if (k.startsWith("AT_") || k === "CLAUDE_CONFIG_DIR" || k === "CLAUDECODE") continue;
    env[k] = v;
  }
  const configDir = account ? path.join(DATA_DIR, "claude-accounts", account) : inheritedDefaultConfigDir();
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  env.AT_HANDOFF = "1";
  return env;
}

// 기본 계정의 설정 디렉토리. 분리 계정 워크스페이스의 셸에서 이 CLI 를 돌리면 그 계정의 CLAUDE_CONFIG_DIR 을 물려받는데, 그것은 기본 계정이 아니므로
// 무시한다(데몬 config.ts 의 dropInheritedAccountDir 와 같은 규칙). 사용자가 셸 프로필에서 직접 정한 다른 경로는 기본 계정의 진짜 설정이라 쓴다.
function inheritedDefaultConfigDir(): string | null {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (!dir) return null;
  return path.resolve(dir).startsWith(path.join(DATA_DIR, "claude-accounts") + path.sep) ? null : dir;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// <configDir>/projects/<cwd 인코딩>/<sessionId>.jsonl 을 찾는다. 기본 계정은 CLAUDE_CONFIG_DIR(분리 계정 디렉토리면 무시, 없으면 ~/.claude), 분리 계정은 <dataDir>/claude-accounts/<이름>.
function findTranscript(account: string | null, sessionId: string): string | null {
  const configDir = account ? path.join(DATA_DIR, "claude-accounts", account) : (inheritedDefaultConfigDir() ?? path.join(os.homedir(), ".claude"));
  const projects = path.join(configDir, "projects");
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { return null; }
  for (const d of dirs) {
    const p = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function parseResumeArgs(args: string[]) {
  const o = { dryRun: false, includeDead: false, group: "default", filters: [] as string[] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--include-dead") o.includeDead = true;
    else if (a === "--group") { const v = args[++i]; if (v === undefined) throw new Error("missing value for --group"); o.group = v; }
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else o.filters.push(a);
  }
  return o;
}

// 데몬 agents.ts 와 같은 파일을 읽되 CLI 는 pid·sessionId 만 있으면 받아들인다. 쓰는 도중 읽힌 파일은 건너뛴다.
function readSessionRegistry(): RegistryEntry[] {
  const dir = process.env.AT_CLAUDE_SESSIONS_DIR ?? path.join(os.homedir(), ".claude", "sessions");
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: RegistryEntry[] = [];
  for (const f of files) {
    try {
      const e = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RegistryEntry;
      if (typeof e.pid === "number" && typeof e.sessionId === "string") out.push(e);
    } catch { /* 형식이 다르거나 쓰는 중 */ }
  }
  return out.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
