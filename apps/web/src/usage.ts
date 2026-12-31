import type { ClaudeUsageInfo, ClaudeUsageLimit } from "@agent-terminal/protocol";

// 하단 상태 바의 Claude 한도 표시에 쓰는 순수 계산(2026-09-22). DOM 은 app.ts 가 만든다.
// 캐시의 percent 는 "쓴 비율" 이지만 화면에는 잔량(남은 비율)을 보인다 — 사용자가 알고 싶은 것은 얼마나 썼나가 아니라 얼마나 남았나다.

// 잔량이 이 이하로 내려가면 경고색, 0 이거나 critical 이면 막힘색.
export const LOW_REMAINING = 20;
// Claude Code 가 값을 받은 지 이만큼 지나면 낡은 값으로 본다(쉬고 있는 계정은 캐시가 갱신되지 않는다).
export const STALE_MS = 10 * 60 * 1000;

export function remaining(l: ClaudeUsageLimit): number {
  return Math.max(0, Math.min(100, Math.round(100 - l.percent)));
}

// 한도 종류의 짧은 이름. weekly_scoped 는 모델 이름이 곧 이름이다(Fable 등).
export function limitLabel(l: ClaudeUsageLimit): string {
  switch (l.kind) {
    case "session": return "5시간";
    case "weekly_all": return "주간";
    case "weekly_scoped": return l.model ?? "모델";
    default: return l.model ? `${l.kind}(${l.model})` : l.kind;
  }
}

export type LimitLevel = "ok" | "low" | "blocked";

export function limitLevel(l: ClaudeUsageLimit): LimitLevel {
  if (l.severity === "critical" || l.percent >= 100) return "blocked";
  if (remaining(l) <= LOW_REMAINING) return "low";
  return "ok";
}

// 가장 빡빡한(쓴 비율이 가장 높은) 한도. 계정 하나를 숫자 하나로 요약할 때 쓴다.
export function tightest(limits: ClaudeUsageLimit[]): ClaudeUsageLimit | null {
  let best: ClaudeUsageLimit | null = null;
  for (const l of limits) if (!best || l.percent > best.percent) best = l;
  return best;
}

// 계정 요약 한 줄: "남음 48%" · 값이 없으면 null. 계정 고르개의 선택지 뒤에 붙인다.
export function summarize(info: ClaudeUsageInfo | undefined): string | null {
  const t = info && tightest(info.limits);
  return t ? `남음 ${remaining(t)}%` : null;
}

// 초기화 시각을 "HH:MM" (오늘이 아니면 "M/D HH:MM") 과 남은 시간 문구로.
export function formatReset(resetsAt: number | null, now = Date.now()): { at: string; left: string } | null {
  if (resetsAt === null) return null;
  const d = new Date(resetsAt);
  const today = new Date(now);
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return { at: sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`, left: formatLeft(resetsAt - now) };
}

export function formatLeft(ms: number): string {
  if (ms <= 0) return "곧 초기화";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}분 뒤`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h}시간 ${min % 60}분 뒤` : `${h}시간 뒤`;
  const days = Math.floor(h / 24);
  return h % 24 ? `${days}일 ${h % 24}시간 뒤` : `${days}일 뒤`;
}

// 값의 나이. 낡았을 때만 문구를 돌려준다.
export function staleText(fetchedAt: number | null, now = Date.now()): string | null {
  if (fetchedAt === null) return null;
  const age = now - fetchedAt;
  if (age < STALE_MS) return null;
  return `${formatLeft(age).replace(" 뒤", " 전")} 값`;
}

// 한도 하나의 툴팁: "5시간 · 1% 사용 · 99% 남음 · 초기화 22:50 (3시간 20분 뒤)"
export function limitTooltip(l: ClaudeUsageLimit, now = Date.now()): string {
  const reset = formatReset(l.resetsAt, now);
  const parts = [limitLabel(l), `${Math.round(l.percent)}% 사용`, `${remaining(l)}% 남음`];
  if (reset) parts.push(`초기화 ${reset.at} (${reset.left})`);
  if (limitLevel(l) === "blocked") parts.push("막힘");
  return parts.join(" · ");
}
