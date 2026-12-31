import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 스킬 단축키: 누르면 현재 워크스페이스 터미널에 글(보통 `/스킬명`)을 타이핑해 넣고 Enter 를 친다.
//   <dataDir>/shortcuts.json = [{ label, accelerator, input, enter }]  (Electron accelerator 문법: CmdOrCtrl+Shift+1, Alt+D …)
//   편집 창에서는 한 줄에 하나 `단축키 | 라벨 | 입력` 으로 다루고, 입력 끝의 `\` 는 Enter 를 치지 않는다는 표시다(프롬프트에 글만 채워 두기).
export const SHORTCUTS_FILE = "shortcuts.json";

export interface Shortcut { label: string; accelerator: string; input: string; enter: boolean }

export function readShortcuts(dataDir: string): Shortcut[] {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(dataDir, SHORTCUTS_FILE), "utf8")) as unknown;
    if (!Array.isArray(json)) return [];
    return json.filter((s): s is Shortcut => !!s && typeof s === "object" && typeof (s as Shortcut).label === "string" && typeof (s as Shortcut).input === "string")
      .map((s) => ({ label: s.label, accelerator: typeof s.accelerator === "string" ? s.accelerator : "", input: s.input, enter: s.enter !== false }));
  } catch { return []; }
}

export function writeShortcuts(dataDir: string, shortcuts: Shortcut[]) {
  const file = path.join(dataDir, SHORTCUTS_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(shortcuts, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

// 편집 창 텍스트 ↔ 목록. 한 줄 = `단축키 | 라벨 | 입력`. 단축키를 비우면 메뉴 항목만(클릭으로 실행). 빈 줄·# 주석은 건너뛴다.
export function formatShortcuts(shortcuts: Shortcut[]): string {
  return shortcuts.map((s) => `${s.accelerator} | ${s.label} | ${s.input}${s.enter ? "" : "\\"}`).join("\n");
}

export function parseShortcuts(text: string): { shortcuts: Shortcut[]; error?: string } {
  const shortcuts: Shortcut[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((p) => p.trim());
    if (parts.length < 3) return { shortcuts, error: `${i + 1}행: '단축키 | 라벨 | 입력' 세 칸이 필요합니다` };
    const [accelerator, label, ...rest] = parts as [string, string, ...string[]];
    let input = rest.join(" | ").trim();
    if (!label) return { shortcuts, error: `${i + 1}행: 라벨이 비어 있습니다` };
    if (!input) return { shortcuts, error: `${i + 1}행: 입력이 비어 있습니다` };
    if (accelerator && !isAccelerator(accelerator)) return { shortcuts, error: `${i + 1}행: 단축키 형식이 아닙니다: ${accelerator} (예: CmdOrCtrl+Shift+1, Alt+D)` };
    if (accelerator && seen.has(accelerator.toLowerCase())) return { shortcuts, error: `${i + 1}행: 단축키가 겹칩니다: ${accelerator}` };
    if (accelerator) seen.add(accelerator.toLowerCase());
    let enter = true;
    if (input.endsWith("\\")) { enter = false; input = input.slice(0, -1).trimEnd(); }
    shortcuts.push({ label, accelerator, input, enter });
  }
  return { shortcuts };
}

const MODIFIERS = new Set(["cmd", "command", "ctrl", "control", "cmdorctrl", "commandorcontrol", "alt", "option", "shift", "super", "meta"]);
function isAccelerator(s: string): boolean {
  const keys = s.split("+").map((k) => k.trim());
  if (keys.length < 2 || keys.some((k) => !k)) return false;
  const last = keys[keys.length - 1]!;
  return keys.slice(0, -1).every((k) => MODIFIERS.has(k.toLowerCase())) && !MODIFIERS.has(last.toLowerCase());
}

// 편집 창에 보여 줄 후보: ~/.claude/skills/<이름>/SKILL.md 가 있는 스킬 이름(전역 스킬만 — 프로젝트 스킬은 앱이 모른다).
export function listInstalledSkills(): string[] {
  const dir = path.join(os.homedir(), ".claude", "skills");
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && fs.existsSync(path.join(dir, d.name, "SKILL.md")))
      .map((d) => d.name).sort();
  } catch { return []; }
}
