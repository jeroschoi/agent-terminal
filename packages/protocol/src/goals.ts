// 작업 패널의 목록(목표와 작업). 에이전트 세션이 목록이 바뀔 때마다 자기 터미널에
// `ESC ] 7420 ; goals ; <base64(JSON)> BEL` 을 써서 알린다(docs/GUIDE.md «작업 패널»).
// 데몬은 PTY 출력에서 읽어 SurfaceInfo.goals 로 싣고, 옛 데몬에 붙은 웹은 터미널 출력에서 직접 읽는다.
// 양쪽이 같은 해석을 쓰도록 여기에 둔다.
import { z } from "zod";

export const GOALS_OSC = 7420;
const KIND = "goals;";
// 한 세션의 목록이 이보다 길면 그리는 쪽이 감당할 필요가 없다. 넘는 부분은 버린다.
const MAX_TASKS = 200;
const MAX_TEXT = 500;
const MAX_SESSION = 200;

export const GoalStatus = z.enum(["pending", "in_progress", "done", "cancelled"]);
export type GoalStatus = z.infer<typeof GoalStatus>;

export const GoalTask = z.object({
  id: z.number(),
  title: z.string().max(MAX_TEXT),
  status: GoalStatus,
  // 이 작업을 넘겨받은 다른 세션. 세션이 적어 준 그대로다(세션 ID, 그 앞부분, 세션 이름, 워크스페이스 이름 중 하나).
  session: z.string().max(MAX_SESSION).optional(),
});
export type GoalTask = z.infer<typeof GoalTask>;

export const GoalBoard = z.object({ goal: z.string().max(MAX_TEXT), tasks: z.array(GoalTask).max(MAX_TASKS) });
export type GoalBoard = z.infer<typeof GoalBoard>;

// OSC 본문("goals;<base64>")을 목록으로 푼다. 형식이 어긋나면 null — 터미널 출력은 아무 프로그램이나 쓸 수 있어서 믿지 않는다.
export function parseGoalsOsc(data: string): GoalBoard | null {
  if (!data.startsWith(KIND)) return null;
  try {
    return toBoard(JSON.parse(decodeBase64Utf8(data.slice(KIND.length))));
  } catch {
    return null;
  }
}

// 길이를 넘는 글과 모르는 항목은 잘라 내고 받는다(스키마로 거절하면 긴 제목 하나 때문에 목록 전체가 안 보인다).
// 돌려주는 값은 항상 GoalBoard 스키마에 맞는다.
export function toBoard(raw: unknown): GoalBoard | null {
  if (!raw || typeof raw !== "object") return null;
  const { goal, tasks } = raw as { goal?: unknown; tasks?: unknown };
  if (typeof goal !== "string" || !Array.isArray(tasks)) return null;
  return { goal: goal.slice(0, MAX_TEXT), tasks: tasks.slice(0, MAX_TASKS).flatMap(toTask) };
}

function toTask(raw: unknown): GoalTask[] {
  const { id, title, status, session } = (raw ?? {}) as Record<string, unknown>;
  const known = GoalStatus.options.find((s) => s === status);
  if (typeof id !== "number" || !Number.isFinite(id) || typeof title !== "string" || !known) return [];
  const handed = typeof session === "string" ? session.trim().slice(0, MAX_SESSION) : "";
  return [{ id, title: title.slice(0, MAX_TEXT), status: known, ...(handed ? { session: handed } : {}) }];
}

function decodeBase64Utf8(b64: string): string {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function isEmptyBoard(board: GoalBoard | null | undefined): boolean {
  return !board || (board.goal === "" && board.tasks.length === 0);
}

// 취소한 작업은 분모에서 뺀다(하지 않기로 한 일은 남은 일이 아니다).
export function countGoals(board: GoalBoard | null | undefined): { done: number; total: number } {
  const live = (board?.tasks ?? []).filter((t) => t.status !== "cancelled");
  return { done: live.filter((t) => t.status === "done").length, total: live.length };
}
