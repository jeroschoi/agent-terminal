import assert from "node:assert/strict";
import { test } from "node:test";
import { GoalBoard, countGoals, isEmptyBoard, parseGoalsOsc } from "./goals.js";

const osc = (value: unknown) => `goals;${Buffer.from(JSON.stringify(value), "utf8").toString("base64")}`;

test("OSC 본문을 목록으로 풀고, 넘긴 세션을 함께 싣는다", () => {
  const board = parseGoalsOsc(osc({
    goal: "outbox 지연 원인 찾기",
    tasks: [
      { id: 1, title: "로그 패턴 조사", status: "in_progress", session: " 3f2a9c1e " },
      { id: 2, title: "결과 정리", status: "done" },
      { id: 3, title: "대시보드", status: "cancelled" },
    ],
  }));
  assert.deepEqual(board?.tasks[0], { id: 1, title: "로그 패턴 조사", status: "in_progress", session: "3f2a9c1e" });
  assert.deepEqual(countGoals(board), { done: 1, total: 2 });
});

test("형식이 어긋난 글은 버리고, 모르는 상태의 작업만 뺀다", () => {
  assert.equal(parseGoalsOsc("other;abc"), null);
  assert.equal(parseGoalsOsc("goals;%%%"), null);
  assert.equal(parseGoalsOsc(osc({ goal: 1, tasks: [] })), null);
  const board = parseGoalsOsc(osc({ goal: "g", tasks: [{ id: 1, title: "t", status: "weird" }, { id: 2, title: "t", status: "pending" }] }));
  assert.deepEqual(board?.tasks.map((t) => t.id), [2]);
});

test("길이를 넘는 글은 잘라서 스키마에 맞춘다", () => {
  const board = parseGoalsOsc(osc({ goal: "가".repeat(900), tasks: Array.from({ length: 300 }, (_, id) => ({ id, title: "나".repeat(900), status: "pending" })) }));
  assert.equal(GoalBoard.safeParse(board).success, true);
  assert.equal(board?.tasks.length, 200);
});

test("빈 목록은 «목록 없음» 으로 본다", () => {
  assert.equal(isEmptyBoard(parseGoalsOsc(osc({ goal: "", tasks: [] }))), true);
  assert.equal(isEmptyBoard(null), true);
});
