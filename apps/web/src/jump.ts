import type { IDisposable, Terminal } from "@xterm/xterm";

// 메인 화면 맨 위·맨 아래로 가기(⌘PgUp·⌘PgDn, 2026-11-06).
// 일반 화면(셸·"tui": "inline")은 xterm 스크롤백의 끝으로 바로 간다.
// 대체 화면(Claude Code "tui": "fullscreen")은 지난 내용과 스크롤 위치를 앱이 들고 있어 터미널이 끝을 모른다.
// 그래서 스크롤 스트립과 같은 합성 휠을 묶음으로 보내고, 대화 영역이 더 이상 바뀌지 않으면 끝에 닿은 것으로 본다.
// 마우스 보고를 켠 앱에서만 한다: 끈 앱은 휠이 방향키로 바뀌어 앱이 그 키를 무엇으로 쓸지 알 수 없다.

export type Edge = "top" | "bottom";
export type JumpResult = "normal" | "reached" | "gave-up" | "cancelled" | "unsupported";

const FIRST_BURST = 20;      // 첫 묶음의 휠 수. 끝이 가까우면 한 번에 끝난다.
const MAX_BURST = 320;       // 묶음은 두 배씩 늘리되 이 수를 넘지 않는다.
const MAX_BURSTS = 40;       // 이만큼 보내도 끝을 못 찾으면 멈춘다(계속 바뀌는 화면 대비).
const QUIET_MS = 250;        // 대화 영역이 이만큼 그대로면 앱이 그 묶음을 다 그린 것으로 본다.
const BURST_TIMEOUT_MS = 2000; // 대화 영역이 계속 바뀌어도(스트리밍 중인 답변) 이만큼 지나면 다음으로 넘어간다.
// 대화 영역 비교에서 뺄 화면 아래쪽 줄 수. Claude Code 는 아래에 입력창·상태줄·스피너를 두어 스크롤과 무관하게 바뀐다.
const FOOTER_ROWS = 8;

// wake: 지금 기다리는 묶음을 바로 끝낸다. 멈춤이 다음 묶음까지 미뤄지지 않게 cancelJump 가 부른다.
export interface JumpJob { cancelled: boolean; wake?: () => void }

export function cancelJump(job: JumpJob) {
  job.cancelled = true;
  job.wake?.();
}

export async function jumpToEdge(term: Terminal, edge: Edge, job: JumpJob): Promise<JumpResult> {
  const buffer = term.buffer.active;
  if (buffer.type === "normal") {
    if (edge === "top") term.scrollToTop(); else term.scrollToBottom();
    return "normal";
  }
  if (term.modes.mouseTrackingMode === "none") return "unsupported";
  const stop = watchUserInput(term, job);
  try {
    return await wheelToEdge(term, edge === "top" ? -1 : 1, job);
  } finally {
    stop.dispose();
  }
}

async function wheelToEdge(term: Terminal, dir: 1 | -1, job: JumpJob): Promise<JumpResult> {
  let burst = FIRST_BURST;
  for (let i = 0; i < MAX_BURSTS; i++) {
    const before = scrollAreaText(term);
    await sendBurstAndSettle(term, dir, burst, job);
    if (job.cancelled) return "cancelled";
    if (scrollAreaText(term) === before) return "reached";
    burst = Math.min(MAX_BURST, burst * 2);
  }
  return "gave-up";
}

// 휠 묶음을 보내고, 대화 영역이 QUIET_MS 동안 그대로일 때까지(최대 BURST_TIMEOUT_MS) 기다린다.
// 출력 전체로 기다리면 작업 중 스피너처럼 스크롤과 무관한 출력 때문에 묶음마다 상한까지 기다리게 된다(2026-11-06 실측: 묶음당 2초).
function sendBurstAndSettle(term: Terminal, dir: 1 | -1, count: number, job: JumpJob): Promise<void> {
  return new Promise((resolve) => {
    let quiet: number | undefined;
    let last = scrollAreaText(term);
    const finish = () => { window.clearTimeout(quiet); window.clearTimeout(limit); sub.dispose(); job.wake = undefined; resolve(); };
    const arm = () => { window.clearTimeout(quiet); quiet = window.setTimeout(finish, QUIET_MS); };
    const sub = term.onWriteParsed(() => {
      const now = scrollAreaText(term);
      if (now !== last) { last = now; arm(); }
    });
    const limit = window.setTimeout(finish, BURST_TIMEOUT_MS);
    job.wake = finish;
    dispatchWheels(term, dir, count);
    arm();
  });
}

// 스크롤 스트립(sendWheel)과 같은 줄 단위 한 칸짜리 휠. xterm 이 정확히 보고 한 번으로 바꿔 앱에 보낸다.
function dispatchWheels(term: Terminal, dir: 1 | -1, count: number) {
  const target = term.element;
  if (!target) return;
  for (let i = 0; i < count; i++) target.dispatchEvent(new WheelEvent("wheel", { deltaY: dir, deltaMode: WheelEvent.DOM_DELTA_LINE, bubbles: true, cancelable: true }));
}

// 스크롤로만 바뀌는 대화 영역의 글. 아래쪽 FOOTER_ROWS 줄은 뺀다(화면이 그보다 작으면 위 절반만 본다).
function scrollAreaText(term: Terminal): string {
  const buffer = term.buffer.active;
  const rows = term.rows > FOOTER_ROWS * 2 ? term.rows - FOOTER_ROWS : Math.ceil(term.rows / 2);
  const lines: string[] = [];
  for (let y = 0; y < rows; y++) lines.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "");
  return lines.join("\n");
}

// 이동 중에 사용자가 키를 치거나 직접 휠을 굴리면 멈춘다. 합성 휠은 isTrusted 가 false 라 여기에 걸리지 않는다.
function watchUserInput(term: Terminal, job: JumpJob): IDisposable {
  const key = term.onKey(() => cancelJump(job));
  const onWheel = (e: WheelEvent) => { if (e.isTrusted) cancelJump(job); };
  term.element?.addEventListener("wheel", onWheel, { capture: true, passive: true });
  return { dispose: () => { key.dispose(); term.element?.removeEventListener("wheel", onWheel, { capture: true }); } };
}
