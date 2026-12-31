import fs from "node:fs";
import path from "node:path";
import { errorInfo, log } from "./log.js";

// 디렉토리의 git 브랜치를 프로세스 없이 파일로 읽는다(2026-09-18). cwd 에서 위로 올라가며 `.git` 을 찾고,
// 디렉토리면 그 안의 HEAD, 파일이면(worktree) `gitdir: <경로>` 가 가리키는 곳의 HEAD 를 읽는다.
//   HEAD = "ref: refs/heads/<브랜치>"  → 브랜치 이름
//   HEAD = "<sha>"                      → detached, 짧은 해시 7자
// 감시는 HEAD 파일이 있는 디렉토리를 fs.watch 로 본다(checkout 은 HEAD 를 rename 으로 바꾸므로 파일 자체가 아니라 디렉토리를 봐야 잡힌다).
const WATCH_DEBOUNCE_MS = 200;

export interface GitLocation { root: string; headFile: string }

export function findGit(cwd: string): GitLocation | null {
  let dir = path.resolve(cwd);
  for (let hop = 0; hop < 40; hop++) {
    const dotGit = path.join(dir, ".git");
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return { root: dir, headFile: path.join(dotGit, "HEAD") };
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"));
        if (m?.[1]) return { root: dir, headFile: path.join(path.resolve(dir, m[1]), "HEAD") };
      }
    } catch { /* 없으면 위로 */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function readBranch(loc: GitLocation): string | null {
  try {
    const head = fs.readFileSync(loc.headFile, "utf8").trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (ref?.[1]) return ref[1];
    return /^[0-9a-f]{7,}$/i.test(head) ? head.slice(0, 7) : null;
  } catch { return null; }
}

// surface 하나가 쓰는 감시자: 디렉토리가 바뀌면 다시 찾고(retarget), HEAD 가 바뀌면 콜백. 같은 값이면 알리지 않는다.
export class BranchWatcher {
  branch: string | null = null;
  private loc: GitLocation | null = null;
  private watcher: fs.FSWatcher | null = null;
  private debounce: NodeJS.Timeout | null = null;

  constructor(private readonly onChange: (branch: string | null) => void) {}

  retarget(cwd: string) {
    const next = findGit(cwd);
    if (next?.headFile !== this.loc?.headFile) {
      this.closeWatcher();
      this.loc = next;
      if (next) {
        try {
          this.watcher = fs.watch(path.dirname(next.headFile), (_event, file) => {
            if (file && file !== "HEAD" && file !== "HEAD.lock" && !file.startsWith("packed-refs")) return;
            if (this.debounce) clearTimeout(this.debounce);
            this.debounce = setTimeout(() => this.refresh(), WATCH_DEBOUNCE_MS);
          });
          this.watcher.on("error", (e) => log.debug("git HEAD watch error", { headFile: next.headFile, ...errorInfo(e) }));
        } catch (e) {
          log.debug("git HEAD watch failed", { headFile: next.headFile, ...errorInfo(e) });
        }
      }
    }
    this.refresh();
  }

  private refresh() {
    const next = this.loc ? readBranch(this.loc) : null;
    if (next === this.branch) return;
    this.branch = next;
    this.onChange(next);
  }

  private closeWatcher() {
    this.watcher?.close();
    this.watcher = null;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
  }

  close() {
    this.closeWatcher();
    this.loc = null;
    // 다시 retarget 했을 때 "같은 값" 으로 보여 콜백이 빠지지 않도록 비운다(2026-10-07, 에이전트 디렉토리 감시가 열고 닫기를 반복한다).
    this.branch = null;
  }
}
