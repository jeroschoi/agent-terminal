// Codex hook 설치기. ~/.codex/hooks.json 에 agent-terminal hook 을 기존 hook(orca 등) 뒤에 체이닝하고,
// config.toml 의 [hooks.state] 에 신뢰 해시를 적어 TUI 의 "이 hook 을 신뢰합니까" 확인 없이 바로 실행되게 한다.
//   pnpm codex:hooks install | uninstall | status
// 해시 = sha256(정렬한 canonical JSON {event_name, hooks:[정규화 handler]}) — codex-rs/hooks/src/engine/discovery.rs hook_hash +
// codex-rs/config/src/fingerprint.rs version_for_toml (2026-09-11, codex-cli 0.154.0 실측으로 기존 orca 항목 해시 재현 확인).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop"] as const;
const SNAKE: Record<(typeof EVENTS)[number], string> = {
  SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", PreToolUse: "pre_tool_use",
  PermissionRequest: "permission_request", PostToolUse: "post_tool_use", Stop: "stop",
};
const TIMEOUT_SEC = 3;
const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
const hooksFile = path.join(codexHome, "hooks.json");
const configFile = path.join(codexHome, "config.toml");
const installedScript = path.join(process.env.AT_DATA_DIR ?? path.join(os.homedir(), ".agent-terminal"), "hooks", "codex-hook.sh");
const sourceScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "codex-hook.sh");

type Handler = { type: string; command: string; timeout?: number; async?: boolean; [k: string]: unknown };
type Group = { matcher?: string; hooks: Handler[] };
type HooksJson = { hooks: Record<string, Group[]> };

const sub = process.argv[2];
if (sub === "install") install();
else if (sub === "uninstall") uninstall();
else if (sub === "status") status();
else { console.error("usage: codex-hooks install | uninstall | status"); process.exit(2); }

// ---- install ---------------------------------------------------------------------------------------------

function install() {
  // 1. hook 스크립트를 데이터 디렉토리에 복사한다 (repo 위치와 무관하게 동작).
  fs.mkdirSync(path.dirname(installedScript), { recursive: true });
  fs.copyFileSync(sourceScript, installedScript);
  fs.chmodSync(installedScript, 0o755);
  const command = `/bin/sh '${installedScript}'`;

  // 2. hooks.json 에 이벤트별로 우리 그룹을 덧붙인다 (이미 있으면 그대로).
  const json = readHooks();
  const backupSuffix = new Date().toISOString().replace(/[:.]/g, "-");
  let changed = false;
  const keys: { key: string; hash: string }[] = [];
  for (const ev of EVENTS) {
    const groups = (json.hooks[ev] ??= []);
    let idx = groups.findIndex(isOurs);
    if (idx < 0) { groups.push({ hooks: [{ type: "command", command, timeout: TIMEOUT_SEC }] }); idx = groups.length - 1; changed = true; }
    else if (groups[idx]!.hooks[0]!.command !== command) { groups[idx]!.hooks[0] = { type: "command", command, timeout: TIMEOUT_SEC }; changed = true; }
    keys.push({ key: `${hooksFile}:${SNAKE[ev]}:${idx}:0`, hash: trustHash(SNAKE[ev], groups[idx]!.hooks[0]!) });
  }
  if (changed) {
    if (fs.existsSync(hooksFile)) fs.copyFileSync(hooksFile, `${hooksFile}.bak-${backupSuffix}`);
    fs.writeFileSync(hooksFile, JSON.stringify(json, null, 2) + "\n");
  }

  // 3. config.toml 의 [hooks.state] 에 신뢰 해시를 적는다 (우리 키만 갈아 끼움).
  const toml = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : "";
  const next = upsertState(toml, keys);
  if (next !== toml) {
    if (fs.existsSync(configFile)) fs.copyFileSync(configFile, `${configFile}.bak-${backupSuffix}`);
    fs.writeFileSync(configFile, next);
  }
  console.log(JSON.stringify({ installed: true, script: installedScript, hooksFile, changedHooks: changed, changedConfig: next !== toml, events: keys.map((k) => k.key) }, null, 2));
}

function uninstall() {
  const json = readHooks();
  let removed = 0;
  for (const ev of Object.keys(json.hooks)) {
    const before = json.hooks[ev]!.length;
    json.hooks[ev] = json.hooks[ev]!.filter((g) => !isOurs(g));
    removed += before - json.hooks[ev]!.length;
    if (json.hooks[ev]!.length === 0) delete json.hooks[ev];
  }
  if (removed) fs.writeFileSync(hooksFile, JSON.stringify(json, null, 2) + "\n");
  if (fs.existsSync(configFile)) {
    const toml = fs.readFileSync(configFile, "utf8");
    const next = removeOurState(toml);
    if (next !== toml) fs.writeFileSync(configFile, next);
  }
  console.log(JSON.stringify({ uninstalled: true, removedGroups: removed }));
}

function status() {
  const json = readHooks();
  const toml = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : "";
  const rows = EVENTS.map((ev) => {
    const groups = json.hooks[ev] ?? [];
    const idx = groups.findIndex(isOurs);
    if (idx < 0) return { event: ev, installed: false };
    const key = `${hooksFile}:${SNAKE[ev]}:${idx}:0`;
    const want = trustHash(SNAKE[ev], groups[idx]!.hooks[0]!);
    const have = stateHash(toml, key);
    return { event: ev, installed: true, key, trusted: have === want, trustedHash: have };
  });
  console.log(JSON.stringify({ hooksFile, script: installedScript, scriptExists: fs.existsSync(installedScript), rows }, null, 2));
}

// ---- helpers ---------------------------------------------------------------------------------------------

function readHooks(): HooksJson {
  try { return JSON.parse(fs.readFileSync(hooksFile, "utf8")) as HooksJson; } catch { return { hooks: {} }; }
}

// 우리 것인지는 설치 경로 전체로 판정한다(이름만 보면 Orca 등 남의 codex-hook.sh 와 헷갈린다).
function isOurs(g: Group): boolean {
  return g.hooks.length === 1 && g.hooks[0]!.type === "command" && g.hooks[0]!.command.includes(installedScript);
}

// Codex 가 신뢰 판정에 쓰는 정규화 identity: {event_name, hooks:[{type, command, timeout?, async:false}]} 를 키 정렬 compact JSON 으로 해시.
export function trustHash(snakeEvent: string, h: Handler): string {
  const handler: Record<string, unknown> = { type: "command", command: h.command, async: h.async ?? false };
  if (h.timeout !== undefined) handler.timeout = h.timeout;
  const identity = { event_name: snakeEvent, hooks: [handler] };
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  return "sha256:" + createHash("sha256").update(JSON.stringify(canon(identity))).digest("hex");
}

function stateBlock(key: string): RegExp {
  return new RegExp(`\\n?\\[hooks\\.state\\."${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\]\\n(?:[^\\[\\n][^\\n]*\\n?)*`, "g");
}

function stateHash(toml: string, key: string): string | null {
  const m = toml.match(stateBlock(key));
  return m?.[0]?.match(/trusted_hash\s*=\s*"([^"]+)"/)?.[1] ?? null;
}

// 우리 키 블록은 지우고 다시 끝에 붙인다. [hooks.state] 헤더가 없으면 함께 만든다.
function upsertState(toml: string, keys: { key: string; hash: string }[]): string {
  let out = removeOurState(toml);
  if (!/^\[hooks\.state\]\s*$/m.test(out)) out = out.replace(/\s*$/, "\n\n[hooks.state]\n");
  out = out.replace(/\s*$/, "\n");
  for (const { key, hash } of keys) out += `\n[hooks.state."${key}"]\ntrusted_hash = "${hash}"\n`;
  return out;
}

function removeOurState(toml: string): string {
  // 우리 키 블록만 지운다(정의되지 않은 MARKER 를 참조하던 결함 수정, 2026-09-18 — install 이 ReferenceError 로 죽어 신뢰 해시가 안 적혔다).
  return toml.replace(/\n?\[hooks\.state\."[^"]*"\]\n(?:[^\[\n][^\n]*\n?)*/g, (block) => (ourKey(block) ? "" : block));
}

// 우리 키인지: hooks.json 의 우리 그룹 인덱스로 만든 키 목록과 대조한다.
function ourKey(block: string): boolean {
  const json = readHooks();
  for (const ev of EVENTS) {
    const idx = (json.hooks[ev] ?? []).findIndex(isOurs);
    if (idx >= 0 && block.includes(`"${hooksFile}:${SNAKE[ev]}:${idx}:0"`)) return true;
  }
  return false;
}
