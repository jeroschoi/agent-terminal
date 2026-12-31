// 시나리오: 작업 패널의 목록이 state 로 온다. 격리 데몬에서
//   1. surface 에 붙지 않은 채 셸이 OSC 7420 을 쓰게 한다 → state 의 surfaces[].goals 에 목록이 실린다
//      (터미널 출력은 붙은 클라이언트에게만 가므로, 다른 워크스페이스를 보는 웹이 목록을 받는 길은 state 뿐이다)
//   2. 작업 상태와 넘긴 세션을 바꿔 쓰면 따라 바뀐다
//   3. 형식이 어긋난 글은 무시하고 앞의 목록을 둔다
//   4. 빈 목록을 쓰면 null 이 된다(세션이 새로 시작됐거나 목록을 비움)
import { SecureClient, localCredentials, wait } from "./lib/client.mts";

type Task = { id: number; title: string; status: string; session?: string };
type Board = { goal: string; tasks: Task[] } | null;
type Ws = { id: string; name: string; surfaces: { id: string; goals?: Board }[] };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const c = await new SecureClient(localCredentials(), "goals").connect();
c.send({ t: "workspace.create", cwd: "~", name: "goals-test" });
await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.name === "goals-test"));
const ws = () => (c.state as Ws[]).find((w) => w.name === "goals-test")!;
const surfaceId = ws().surfaces[0]!.id;
const goals = () => ws()?.surfaces[0]?.goals;
// 셸이 프롬프트를 그릴 시간을 준다. attach 는 하지 않는다.
await wait(1500);
check("a surface without a list reports null (field present)", goals() === null);

// 셸에게 OSC 를 쓰게 한다. 입력하는 글은 '\033' 이라는 글자들이라, 입력 메아리 자체는 OSC 가 아니다.
const write = (payload: string) => c.send({ t: "surface.input", surfaceId, data: `printf '\\033]7420;goals;%s\\007' '${payload}'\r` });
const emit = (board: unknown) => write(Buffer.from(JSON.stringify(board), "utf8").toString("base64"));

// 1. 붙지 않은 클라이언트도 목록을 받는다
emit({ goal: "outbox 지연 원인 찾기", tasks: [{ id: 1, title: "로그 패턴 조사", status: "in_progress" }, { id: 2, title: "결과 정리", status: "pending" }] });
await c.until(() => goals()?.tasks.length === 2, 8000).catch(() => {});
check("list reaches a client that never attached", goals()?.goal === "outbox 지연 원인 찾기" && goals()?.tasks[0]?.status === "in_progress");
check("no terminal output was sent to this client", !(surfaceId in c.out));

// 2. 상태·넘긴 세션 변경
emit({ goal: "outbox 지연 원인 찾기", tasks: [{ id: 1, title: "로그 패턴 조사", status: "done" }, { id: 2, title: "결과 정리", status: "in_progress", session: "worker-b" }] });
await c.until(() => goals()?.tasks[0]?.status === "done", 8000).catch(() => {});
check("status change and hand-off propagate", goals()?.tasks[0]?.status === "done" && goals()?.tasks[1]?.session === "worker-b");

// 3. 어긋난 글은 무시
write("%%%not-base64%%%");
await wait(1200);
check("malformed payload leaves the list as it was", goals()?.tasks[1]?.session === "worker-b");

// 4. 빈 목록 → null
emit({ goal: "", tasks: [] });
await c.until(() => goals() === null, 8000).catch(() => {});
check("empty list clears to null", goals() === null);

c.send({ t: "workspace.close", workspaceId: ws().id });
await wait(300);
c.close();
const ok = results.every(Boolean);
console.log(ok ? "GOALS OK" : "GOALS FAIL");
process.exit(ok ? 0 : 1);
