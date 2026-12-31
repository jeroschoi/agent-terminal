// 작업 패널: 에이전트 세션이 스스로 알리는 «목표와 작업 목록» 을 터미널 옆에 그린다.
//
// 목록의 형식과 해석은 protocol 의 goals.ts 에 있다(데몬과 함께 쓴다). 목록은 두 길로 온다.
//   1. 데몬이 PTY 출력의 OSC 7420 을 읽어 state 의 SurfaceInfo.goals 로 싣는다 — 보고 있지 않은 세션의 갱신도 온다(기준).
//   2. 옛 데몬에 붙었을 때만, 웹의 xterm 이 같은 OSC 를 터미널 출력에서 직접 읽는다(app.ts 의 onGoalsOsc).
// 통로를 터미널 출력으로 한 이유: 세션 쪽(Claude Code 의 session-goals mod)이 데몬에 따로 접속하지 않아도 된다.
// hook 의 notification 사건으로 보내는 길은 알림과 Slack 다리가 함께 받아서 목록이 바뀔 때마다 알림이 나간다(2026-12-29 확인).
import { countGoals, type GoalBoard, type GoalStatus, type GoalTask } from "@agent-terminal/protocol";

// 넘긴 작업 옆에 보일 «넘겨받은 세션의 지금 모습». 목록에는 세션을 가리키는 글자만 오므로, 데몬이 알려 준 에이전트 상태를 아는 app.ts 가 만든다.
// state: busy·waiting·idle·unknown 은 에이전트가 보고한 상태(protocol 의 AgentInfo.status), gone 은 그 세션을 이 창에서 찾지 못함.
// label 은 세션을 가리키는 짧은 글자(세션 ID 앞 8자, 없으면 적어 준 이름), name 은 덧붙일 세션·워크스페이스 이름,
// progress 는 넘겨받은 세션 자신의 목록 진행("2/5")이다. 데몬이 state 로 실어 줄 때만 있다.
export type GoalDelegate = { label: string; name?: string; progress?: string; state: "busy" | "waiting" | "idle" | "unknown" | "gone"; stateText: string; detail: string; open?: () => void };
export type ResolveDelegate = (session: string) => GoalDelegate;

const MARK: Record<GoalStatus, string> = { pending: "", in_progress: "", done: "✓", cancelled: "–" };

// 패널 본문을 통째로 다시 그린다. 목록은 짧고 바뀌는 일이 드물어서 부분 갱신을 하지 않는다.
export function renderGoalsBody(root: HTMLElement, board: GoalBoard, resolve: ResolveDelegate): void {
  const { done, total } = countGoals(board);
  const bar = node("div", "gbar");
  const fill = node("div", "gfill");
  fill.style.width = total ? `${Math.round((done / total) * 100)}%` : "0%";
  bar.appendChild(fill);
  const list = node("ul", "gtasks");
  for (const t of board.tasks) list.appendChild(taskRow(t, resolve));
  root.replaceChildren(bar, ...(board.goal ? [node("div", "ggoal", board.goal)] : []), list);
}

function taskRow(t: GoalTask, resolve: ResolveDelegate): HTMLElement {
  const li = node("li", `gtask ${t.status}`);
  const text = node("div", "gtext");
  text.appendChild(node("span", "gtitle", t.title));
  if (t.session) text.appendChild(delegateChip(resolve(t.session)));
  li.append(node("span", "gmark", MARK[t.status]), text);
  return li;
}

// 넘겨받은 세션을 작업 아래에 한 줄로 보인다. 누르면 그 세션으로 간다(이 창에서 찾지 못한 세션은 누를 수 없다).
// 완료 표시(✓)는 넘긴 쪽 세션이 결과를 확인하고 바꾸는 값이고, 여기 보이는 것은 넘겨받은 세션이 지금 일하는 중인지다.
function delegateChip(d: GoalDelegate): HTMLElement {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = `gsession ${d.state}`;
  chip.title = d.detail;
  // 폭이 좁으면 뒤에서부터 잘리므로, 세션 ID 와 상태를 앞에 두고 긴 이름을 끝에 둔다.
  chip.append(node("span", "gsdot"), node("span", "gstext", `↗ ${[d.label, d.stateText, d.progress, d.name].filter(Boolean).join(" · ")}`));
  if (d.open) chip.onclick = d.open;
  else chip.disabled = true;
  return chip;
}

function node(tag: string, className: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}
