// 통합 시나리오 (봉인 채널 위): 떨어져 있는 동안의 출력 보존, 대량 출력, 두 클라이언트 최소 크기, 셸 종료 반영.
// 데몬 kill -9 시험용 surface 를 마지막에 남기고 pid 를 출력한다. 실사용 데몬(7420)이 아니라 격리 데몬에 대고 돌린다.
import { execSync } from "node:child_process";
import { DATA_DIR, SecureClient, localCredentials, strip, wait } from "./lib/client.mts";

type Ws = { id: string; name: string; surfaces: { id: string; pid: number | null; alive: boolean }[] };
const daemonPid = Number(execSync(`cat ${DATA_DIR}/daemon.pid`).toString().trim());
const rssMB = () => Math.round(Number(execSync(`ps -o rss= -p ${daemonPid}`).toString().trim()) / 1024);
const results: { name: string; ok: boolean; detail: string }[] = [];
const report = (name: string, ok: boolean, detail: string) => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}  — ${detail}`); };
const open = () => new SecureClient(localCredentials(), "integration").connect();
const ws = (c: SecureClient) => c.state as Ws[];

async function attach(c: SecureClient, sid: string, cols: number, rows: number) {
  c.snap = null;
  c.send({ t: "surface.attach", surfaceId: sid, cols, rows });
  await c.until((x) => x.snap);
  return c.snap!;
}
async function run(c: SecureClient, sid: string, cmd: string, timeout = 60000) {
  const marker = "DONE_" + Math.random().toString(36).slice(2);
  c.send({ t: "surface.input", surfaceId: sid, data: `${cmd}; echo ${marker}\r` });
  await c.until((x) => strip(x.out[sid] ?? "").split("\n").some((l) => l.trim() === marker), timeout);
  return strip(c.out[sid]!);
}

// 워크스페이스 준비
let c = await open();
c.send({ t: "workspace.create", cwd: "~", name: "test" });
await c.until((x) => ws(x).some((w) => w.name === "test"));
const w = ws(c).find((x) => x.name === "test")!;
const sid = w.surfaces[0]!.id;
await attach(c, sid, 120, 40); await wait(500);

// 1. 떨어져 있는 동안의 출력이 스냅샷에 남는가
c.send({ t: "surface.input", surfaceId: sid, data: "for i in 1 2 3 4 5 6; do echo DETACHED_LINE_$i; sleep 1; done\r" });
await wait(1200); c.close();
await wait(7000);
c = await open();
const snap1 = strip((await attach(c, sid, 120, 40)).data);
const got = [1, 2, 3, 4, 5, 6].filter((i) => snap1.includes(`DETACHED_LINE_${i}`)).length;
report("1 detached output kept in snapshot", got === 6, `${got}/6 lines present`);

// 2. 대량 출력
const rss0 = rssMB(); const t0 = Date.now(); c.out[sid] = "";
await run(c, sid, "yes | head -200000", 120000);
const bytes = c.out[sid]!.length; const dt = Date.now() - t0;
const snap2 = await attach(c, sid, 120, 40);
report("2a yes|head -200000", true, `${dt}ms, ${Math.round(bytes / 1024)}KB streamed, daemon RSS ${rss0}→${rssMB()}MB, snapshot ${snap2.data.split("\n").length} lines (cap 5000+40)`);
const t1 = Date.now(); c.out[sid] = "";
await run(c, sid, "find / -maxdepth 4 2>/dev/null | head -50000", 120000);
report("2b find | head -50000", true, `${Date.now() - t1}ms, ${Math.round(c.out[sid]!.length / 1024)}KB, RSS ${rssMB()}MB`);

// 4. 두 클라이언트 — 최소 크기 정책
const small = await open(); await attach(small, sid, 80, 24); await wait(300);
c.out[sid] = ""; const o1 = await run(c, sid, "echo SIZE=$(tput cols)x$(tput lines)");
const both = (small.out[sid] ?? "").includes("SIZE=");
small.close(); await wait(500);
c.out[sid] = ""; const o2 = await run(c, sid, "echo SIZE=$(tput cols)x$(tput lines)");
const s1 = o1.match(/SIZE=(\d+x\d+)/)?.[1], s2 = o2.match(/SIZE=(\d+x\d+)/)?.[1];
report("4 two clients min-size then restore", s1 === "80x24" && s2 === "120x40" && both, `with small client ${s1}, after close ${s2}, small client saw output: ${both}`);

// 9. 셸 종료
c.send({ t: "surface.input", surfaceId: sid, data: "exit\r" });
await c.until((x) => x.events.some((e) => e.t === "surface.exit" && e.surfaceId === sid));
await c.until((x) => ws(x).find((v) => v.id === w.id)?.surfaces[0]!.alive === false);
const sAfter = ws(c).find((v) => v.id === w.id)!.surfaces[0]!;
report("9 shell exit reflected", sAfter.alive === false && sAfter.pid === null, `alive=${sAfter.alive} pid=${sAfter.pid}, exit event received`);

// 3 준비: kill -9 용으로 살아 있는 surface 하나 만들고 pid 기록
c.send({ t: "workspace.close", workspaceId: w.id }); await wait(300);
c.send({ t: "workspace.create", cwd: "~", name: "kill9" });
await c.until((x) => ws(x).some((v) => v.name === "kill9"));
const k = ws(c).find((v) => v.name === "kill9")!;
await attach(c, k.surfaces[0]!.id, 100, 30); await wait(300);
c.send({ t: "surface.input", surfaceId: k.surfaces[0]!.id, data: "sleep 600\r" }); await wait(500);
console.log(JSON.stringify({ kill9: { workspaceId: k.id, shellPid: k.surfaces[0]!.pid } }));
c.close();
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `INTEGRATION FAIL (${failed.length})` : `INTEGRATION OK (${results.length})`);
process.exit(failed.length ? 1 : 0);
