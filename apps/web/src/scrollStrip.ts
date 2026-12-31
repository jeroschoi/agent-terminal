import type { Terminal } from "@xterm/xterm";

// 대체 화면(Claude Code 전체화면·vim 등)용 스크롤 스트립.
// 대체 화면에는 xterm 스크롤백이 없어 스크롤바가 사라지고, 스크롤 위치는 앱이 들고 있어 터미널에 알려 주지 않는다.
// 그래서 사이드바·일반 화면과 같은 모양의 손잡이를 두되, 위치는 앱에 보낸 휠 양으로 추정한다(2026-10-16).
// 직접 키를 만들지 않고 xterm 에 합성 휠 이벤트를 넣는다 — xterm 이 앱의 요구(마우스 추적이면 마우스 보고, 아니면 방향키)에 맞춰 변환한다.

const MIN_RANGE = 50;         // 아직 맨 위에 닿아 본 적이 없을 때 손잡이가 끝에서 끝까지 움직이는 범위(전달 단위).
const EDGE_SETTLE_MS = 300;   // 휠 뒤 이만큼 화면이 그대로면 끝에 닿은 것으로 본다.
const EDGE_MIN_UNSEEN = 2;    // 화면 변화 없이 이만큼 전달돼야 끝으로 본다. 마지막 한 번이 그리기와 엇갈린 것은 증거가 아니다.
const INPUT_SCAN_ROWS = 20;   // 입력창 테두리를 찾을 화면 아래쪽 줄 수.
// 마우스 보고 한 번에 앱이 움직이는 줄 수의 추정치. Claude Code 는 보고 한 번에 여러 줄을 넘기며(반 화면 = rows/6 와 같은 가정),
// 앱이 알려 주지 않으므로 손잡이 길이를 셈할 때만 쓴다. 방향키 모드는 한 번에 한 줄이다.
const LINES_PER_REPORT = 3;
const MIN_THUMB_FRACTION = 0.06; // 손잡이가 너무 작아져 잡기 어려워지지 않게 하는 하한(트랙 높이 대비).

// 맨 아래(최신 화면)에서 얼마나 올라와 있는지의 추정치. 단위는 "xterm 이 앱에 실제로 전달한 스크롤 횟수"다.
// 휠 px 로 세면 안 된다: 마우스 보고 모드에서 xterm 은 휠 이벤트 하나를 크기와 상관없이 보고 한 번으로 보내고,
// 한 줄이 안 되는 작은 휠(트랙패드 관성 꼬리)은 버린다. px 로 세면 앱이 받지도 않은 이동을 세어 끝을 오판한다(2026-10-16 사용자 보고).
// 앱의 실제 맨 위는 알려 주지 않으므로, 전달했는데 화면이 그대로인 순간을 끝으로 보고 그때 범위를 맞춘다.
class ScrollEstimate {
  offset = 0;
  range = MIN_RANGE;
  private pending = 0; // 전달했지만 아직 화면이 바뀌는 것으로 확인되지 않은 이동량(위 +, 아래 -)
  move(units: number) {
    const before = this.offset;
    this.offset = Math.max(0, this.offset + units);
    this.pending += this.offset - before;
    this.range = Math.max(this.range, this.offset);
  }
  // 앱이 화면을 다시 그렸다 = 그때까지 보낸 휠은 실제로 스크롤됐다.
  confirm() { this.pending = 0; }
  // 전달했는데 앱이 아무것도 그리지 않았다 = 그쪽 끝에 닿아 있다. 헛돈 양을 되돌리고 손잡이를 그 끝에 붙인다.
  settleAtEdge() {
    if (Math.abs(this.pending) < EDGE_MIN_UNSEEN) { this.pending = 0; return; }
    const wentUp = this.pending > 0;
    this.offset = Math.max(0, this.offset - this.pending);
    this.pending = 0;
    if (!wentUp) this.offset = 0;
    else if (this.offset > 0) this.range = this.offset;
  }
  bottomOut() { this.offset = 0; this.pending = 0; }
  // 손잡이 위치: 0 = 맨 위, 1 = 맨 아래.
  fromTop(): number { return 1 - this.offset / this.range; }
  // 손잡이 길이(트랙 높이 대비 비율) = 보이는 줄 수 / (보이는 줄 수 + 위에 더 있다고 추정하는 줄 수).
  // 범위(range)는 사용자가 올라가 본 만큼만 자라고 맨 위에 닿으면 그 값으로 고정되므로, 창 비율처럼 보이되 실제 전체 길이가 아니라
  // "지금까지 확인한 길이" 기준이다(2026-11-05 사용자 보고: 손잡이가 고정 40px 라 창 비율이 안 보였다).
  visibleFraction(rows: number, linesPerUnit: number): number {
    const above = this.range * linesPerUnit;
    return Math.max(MIN_THUMB_FRACTION, Math.min(1, rows / (rows + above)));
  }
}

export function buildScrollStrip(term: Terminal): HTMLElement {
  const strip = document.createElement("div");
  strip.className = "scroll-strip";
  strip.innerHTML = `<div class="thumb" title="끌어서 스크롤 (위치는 보낸 스크롤 양으로 추정)"></div>`;
  const thumb = strip.querySelector<HTMLElement>(".thumb")!;
  let estimate = new ScrollEstimate();
  const linesPerUnit = () => (term.modes.mouseTrackingMode !== "none" ? LINES_PER_REPORT : 1);
  const render = () => {
    strip.style.setProperty("--pos", String(estimate.fromTop()));
    strip.style.setProperty("--size", String(estimate.visibleFraction(term.rows, linesPerUnit())));
  };
  // 창 크기가 바뀌면 보이는 줄 수가 달라져 손잡이 길이도 다시 셈한다.
  term.onResize(render);
  watchEstimate(term, () => estimate, render);
  // 다른 대체 화면 앱으로 바뀌었거나 일반 화면으로 나갔다 오면 이전 추정은 의미가 없다.
  term.buffer.onBufferChange(() => { estimate = new ScrollEstimate(); render(); });
  term.onRender(() => fitStripToOutput(term, strip));
  render();
  const tick = (dir: 1 | -1, count: number) => sendWheel(term, dir, count);
  bindThumbDrag(strip, thumb, () => estimate.range, tick);
  // 반 화면: 마우스 보고 한 번에 앱이 몇 줄(Claude Code 는 여러 줄)씩 움직이므로 보고는 줄 수의 1/3, 방향키는 줄 수 그대로.
  const halfPage = () => Math.max(1, Math.round(term.rows / (term.modes.mouseTrackingMode !== "none" ? 6 : 2)));
  bindTrackClick(strip, thumb, halfPage, tick);
  // 스트립 위에서 굴린 휠도 터미널로 흘려보낸다.
  strip.onwheel = (e) => { e.preventDefault(); tick(e.deltaY > 0 ? 1 : -1, 1); };
  return strip;
}

// 추정치를 갱신하는 세 가지 신호: 휠(이동), 앱 출력(이동 확인), 키 입력(맨 아래로 복귀).
function watchEstimate(term: Terminal, estimate: () => ScrollEstimate, render: () => void) {
  let settle: number | null = null;
  trackWheel(term, (units) => {
    estimate().move(units);
    render();
    if (settle !== null) clearTimeout(settle);
    settle = window.setTimeout(() => { settle = null; estimate().settleAtEdge(); render(); }, EDGE_SETTLE_MS);
  });
  term.onWriteParsed(() => { if (term.buffer.active.type === "alternate") estimate().confirm(); });
  // 키를 누르면 입력줄이 있는 맨 아래로 돌아간다고 보고 손잡이를 내린다(앱이 알려 주지 않으므로 추정).
  // onKey 는 키보드에서만 오므로 휠이 만든 방향키와 섞이지 않는다.
  term.onKey(() => { estimate().bottomOut(); render(); });
}

// 대체 화면에서 터미널에 들어가는 휠(사용자 휠 + 스트립의 합성 휠)을 한곳에서 세어, 위로 + / 아래로 - 전달 횟수로 넘긴다.
// 캡처 단계라 xterm 이 먼저 삼켜도 놓치지 않는다. 줄 환산은 xterm Viewport.getLinesScrolled 와 같은 방식(줄 높이로 나누고 소수는 이월)이다.
function trackWheel(term: Terminal, onUnits: (units: number) => void) {
  let partial = 0;
  term.element?.addEventListener("wheel", (e) => {
    if (term.buffer.active.type !== "alternate" || e.deltaY === 0 || e.shiftKey) return;
    let lines = e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? e.deltaY * term.rows : e.deltaY;
    if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
      partial += e.deltaY / rowHeight(term);
      lines = Math.trunc(partial);
      partial -= lines;
    }
    if (lines === 0) return;
    // 마우스 보고 모드는 이벤트당 보고 한 번, 아니면 줄 수만큼 방향키가 간다(xterm Terminal.ts 의 wheel 처리).
    const units = term.modes.mouseTrackingMode !== "none" ? 1 : Math.abs(lines);
    onUnits(lines < 0 ? units : -units);
  }, { capture: true, passive: true });
}

function rowHeight(term: Terminal): number {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  return screen && term.rows ? screen.clientHeight / term.rows : 16;
}

// 트랙을 실제로 스크롤되는 대화 영역 높이에 맞춘다. Claude Code 는 화면 아래에 입력창·상태줄을 고정해 두므로
// 입력창 위 테두리(가로줄) 바로 위에서 트랙을 끝낸다. 테두리가 없는 앱(vim 등)은 화면 전체를 쓴다.
function fitStripToOutput(term: Terminal, strip: HTMLElement) {
  if (term.buffer.active.type !== "alternate") return;
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  const host = strip.parentElement;
  const row = findInputTopRow(term);
  if (!screen || !host || row === null) { strip.style.bottom = ""; return; }
  const rowHeight = screen.clientHeight / term.rows;
  const outputBottom = screen.getBoundingClientRect().top + row * rowHeight;
  strip.style.bottom = `${Math.max(0, Math.round(host.getBoundingClientRect().bottom - outputBottom + 2))}px`;
}

// 화면 아래쪽에서 가로줄로만 된 줄을 찾는다. 입력창은 위·아래 두 줄로 둘러싸이므로 아래에서 두 번째(없으면 첫 번째)가 위 테두리다.
function findInputTopRow(term: Terminal): number | null {
  const buffer = term.buffer.active;
  const rules: number[] = [];
  for (let y = term.rows - 1; y >= Math.max(0, term.rows - INPUT_SCAN_ROWS) && rules.length < 2; y--) {
    const text = buffer.getLine(y)?.translateToString(true).trim() ?? "";
    if (text.length >= term.cols / 2 && /^[╭╰]?[─━]+[╮╯]?$/.test(text)) rules.push(y);
  }
  return rules.length ? rules[rules.length - 1] : null;
}

function sendWheel(term: Terminal, dir: 1 | -1, count: number) {
  const target = term.element;
  if (!target) return;
  // 줄 단위(deltaMode LINE) 한 줄짜리 휠이라 xterm 이 정확히 한 번(보고 한 번 또는 방향키 하나) 전달한다 = 추정치 한 단위.
  for (let i = 0; i < count; i++) target.dispatchEvent(new WheelEvent("wheel", { deltaY: dir, deltaMode: WheelEvent.DOM_DELTA_LINE, bubbles: true, cancelable: true }));
}

// 손잡이 끌기: 손잡이가 포인터를 따라가도록, 끈 거리를 추정 범위에 비례한 휠 양으로 바꿔 보낸다.
function bindThumbDrag(strip: HTMLElement, thumb: HTMLElement, range: () => number, tick: (dir: 1 | -1, count: number) => void) {
  thumb.onpointerdown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    thumb.setPointerCapture(e.pointerId);
    strip.classList.add("dragging");
    let lastY = e.clientY, carry = 0;
    thumb.onpointermove = (ev) => {
      const travel = Math.max(1, strip.clientHeight - thumb.offsetHeight);
      carry += ((lastY - ev.clientY) / travel) * range();
      lastY = ev.clientY;
      const steps = Math.trunc(carry);
      if (steps === 0) return;
      carry -= steps;
      tick(steps > 0 ? -1 : 1, Math.abs(steps));
    };
    thumb.onpointerup = thumb.onpointercancel = () => {
      thumb.onpointermove = thumb.onpointerup = thumb.onpointercancel = null;
      strip.classList.remove("dragging");
    };
  };
}

// 트랙 빈 곳 클릭: 일반 스크롤바처럼 손잡이 쪽으로 반 화면 넘긴다. 포커스는 터미널에 남긴다.
function bindTrackClick(strip: HTMLElement, thumb: HTMLElement, halfPage: () => number, tick: (dir: 1 | -1, count: number) => void) {
  strip.onpointerdown = (e) => {
    e.preventDefault();
    tick(e.clientY < thumb.getBoundingClientRect().top ? -1 : 1, halfPage());
  };
}
