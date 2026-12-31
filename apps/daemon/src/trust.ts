import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountConfigDir } from "./accounts.js";
import { config } from "./config.js";
import { errorInfo, log } from "./log.js";

// 폴더 신뢰 확인 건너뛰기(2026-09-23). Claude Code 는 처음 보는 디렉토리에서 "Is this a project you created or one you trust?"
// 라는 TUI 확인을 띄우는데, 이 창은 설정을 읽기 전에 뜨므로 hook 이 돌지 않는다 — Slack 다리는 물음이 떴다는 사실조차 알 수 없어
// 세션이 조용히 멈춘다. 게다가 기본 선택이 "No, exit" 라 엔터를 보내면 오히려 꺼진다.
//   답을 적어 두는 자리는 계정 디렉토리의 .claude.json 이고, 열쇠는 projects.<디렉토리 절대경로>.hasTrustDialogAccepted 다
//   (2026-09-23 실측: 이 값을 미리 true 로 적으면 확인 창 없이 바로 세션이 뜬다).
// 워크스페이스를 만드는 것은 사용자가 그 디렉토리를 고른 행위이므로, 데몬은 셸을 띄우기 전에 그 디렉토리만 신뢰로 적는다.

// .claude.json 은 Claude Code 가 통째로 다시 쓰는 파일이라, 우리는 읽기 → 한 열쇠만 더하기 → 임시 파일 rename 으로 바꾼다.
// 같은 순간 Claude Code 가 덮어쓰면 우리 항목이 사라질 수 있지만(그때는 확인 창이 다시 뜰 뿐) 파일이 깨지지는 않는다.
export function trustProjectDir(cwd: string, account: string | null): boolean {
  const file = account ? path.join(accountConfigDir(account), ".claude.json") : config.claudeDefaultJson;
  const dir = path.resolve(expandTilde(cwd));
  try {
    if (!fs.existsSync(dir)) return false;
    const json = readJson(file);
    const projects = (json.projects ??= {}) as Record<string, Record<string, unknown>>;
    const project = (projects[dir] ??= {});
    if (project.hasTrustDialogAccepted === true) return false;
    project.hasTrustDialogAccepted = true;
    writeAtomic(file, json);
    log.info("marked project dir as trusted", { dir, account, file });
    return true;
  } catch (e) {
    // 신뢰 표시는 편의 장치일 뿐이라, 실패해도 워크스페이스 생성은 그대로 진행한다(확인 창이 뜰 뿐이다).
    log.warn("trust mark failed", { dir, account, file, ...errorInfo(e) });
    return false;
  }
}

function expandTilde(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

function readJson(file: string): Record<string, unknown> {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return {}; }
}

function writeAtomic(file: string, json: unknown) {
  const tmp = `${file}.at-${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
