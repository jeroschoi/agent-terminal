import type { WorkspaceInfo } from "@agent-terminal/protocol";

// 사이드바 워크스페이스 찾기. 화면에 보이는 정보(제목·이름·디렉토리·브랜치·계정·에이전트 세션)만 대상으로 한다.
// 터미널 내용은 대상이 아니다: 웹은 지금 보고 있는 surface 의 출력만 받으므로(다른 surface 는 detach 상태) 내용으로 거르면 결과가 낡는다.

// 검색어를 공백으로 나눈 소문자 토큰. 토큰이 모두 들어 있어야 일치한다(순서 무관, AND).
export function parseQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

// 한 워크스페이스에서 찾을 글들. 필드 경계를 넘는 일치(경로 끝 + 브랜치 앞)를 막으려고 필드마다 따로 둔다.
function workspaceFields(w: WorkspaceInfo): string[] {
  const fields = [w.name, w.cwd, w.claudeAccount ? `@${w.claudeAccount}` : ""];
  for (const s of w.surfaces) {
    fields.push(s.title, s.cwd ?? "", s.branch ?? "", s.agentCwd ?? "", s.agentBranch ?? "");
    if (s.agent) fields.push(s.agent.kind, s.agent.name ?? "", s.agent.sessionId);
  }
  return fields.filter(Boolean).map((f) => f.toLowerCase());
}

export function matchesWorkspace(w: WorkspaceInfo, tokens: string[]): boolean {
  if (!tokens.length) return true;
  const fields = workspaceFields(w);
  return tokens.every((t) => fields.some((f) => f.includes(t)));
}

// 글 안에서 토큰이 나타나는 구간(겹치면 합친다). 사이드바 항목에 일치한 부분을 표시하는 데 쓴다.
// 소문자로 바꾸면 길이가 달라지는 글자(일부 유니코드)가 있으면 위치가 어긋나므로 표시를 포기한다.
export function matchRanges(text: string, tokens: string[]): [number, number][] {
  const lower = text.toLowerCase();
  if (!tokens.length || lower.length !== text.length) return [];
  const ranges: [number, number][] = [];
  for (const t of tokens) {
    for (let at = lower.indexOf(t); at >= 0; at = lower.indexOf(t, at + t.length)) ranges.push([at, at + t.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}
