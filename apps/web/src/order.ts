// 사이드바 워크스페이스 순서. 데몬은 생성 순으로만 보내므로, 사용자가 끌어 옮겼거나 응답이 와서 올라간 순서는
// 이 기기(localStorage)에 id 목록으로 저장해 두고 state 가 올 때마다 다시 입힌다. 순수 함수만 둔다.

// 저장된 순서대로 정렬한다. 순서에 없는 항목(새로 만든 워크스페이스)은 데몬이 준 순서를 지킨 채 맨 아래에 붙는다.
export function sortByOrder<T extends { id: string }>(items: T[], order: string[]): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  const rankOf = (item: T) => rank.get(item.id) ?? order.length;
  // Array.prototype.sort 는 안정 정렬이라 순위가 같은 항목끼리는 원래 순서가 유지된다.
  return [...items].sort((a, b) => rankOf(a) - rankOf(b));
}

// id 를 target 의 앞(after=false)이나 뒤(after=true)로 옮긴 새 목록을 돌려준다. target 이 없으면 맨 아래로 보낸다.
export function moveId(ids: string[], id: string, targetId: string | null, after: boolean): string[] {
  if (id === targetId) return ids;
  const rest = ids.filter((x) => x !== id);
  const at = targetId === null ? -1 : rest.indexOf(targetId);
  if (at < 0) return [...rest, id];
  rest.splice(at + (after ? 1 : 0), 0, id);
  return rest;
}

// id 를 맨 위로 올린 새 목록.
export function raiseId(ids: string[], id: string): string[] {
  return [id, ...ids.filter((x) => x !== id)];
}
