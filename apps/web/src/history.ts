// 워크스페이스 방문 이력(⌘[ 뒤로 · ⌘] 앞으로). 브라우저의 뒤로/앞으로와 같은 규칙이다:
// 새로 고르면 앞쪽 이력은 버리고, 뒤로·앞으로 이동은 이력을 바꾸지 않고 가리키는 위치만 옮긴다.
// 이력은 이 창의 메모리에만 둔다. 창마다 보는 워크스페이스(group)가 달라 기기·창 사이에 공유할 이유가 없다.

const HISTORY_MAX = 50;

export class VisitHistory {
  private ids: string[] = [];
  private at = -1;

  // 사용자가 고른 surface 를 기록한다. 지금 위치와 같으면(같은 것을 다시 고름) 아무것도 바꾸지 않는다.
  visit(id: string) {
    if (this.ids[this.at] === id) return;
    this.ids = [...this.ids.slice(0, this.at + 1), id].slice(-HISTORY_MAX);
    this.at = this.ids.length - 1;
  }

  // delta 방향으로 아직 살아 있는 surface 를 찾아 위치를 옮기고 그 id 를 돌려준다. 없으면 위치를 그대로 두고 null.
  // 닫힌 워크스페이스는 이력에서 지우지 않고 건너뛴다. 다른 창이 닫은 경우까지 따로 알림받지 않아도 되기 때문이다.
  step(delta: 1 | -1, isAlive: (id: string) => boolean): string | null {
    for (let i = this.at + delta; i >= 0 && i < this.ids.length; i += delta) {
      const id = this.ids[i]!;
      if (id === this.ids[this.at] || !isAlive(id)) continue;
      this.at = i;
      return id;
    }
    return null;
  }
}
