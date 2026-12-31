# AGENTS.md — 이 저장소에서 작업하는 규칙

코딩 에이전트(사람 포함)가 이 저장소를 고칠 때 따르는 규약이다. 기능 설명과 배경은 `README.md`, 사용자용 설명서는 `docs/GUIDE.md`·`docs/GUIDE.html` 에 있다.

## 1. 층 구조와 반영 범위

| 층 | 경로 | 고쳤을 때 필요한 일 |
|---|---|---|
| 데몬 | `apps/daemon` | 데몬 재시작 = 모든 셸·에이전트 세션 종료. **에이전트가 직접 재시작하지 않고 사용자에게 시점을 묻는다.** |
| 웹(렌더러) | `apps/web` | 앱 안의 `Resources/web/dist` 를 갈아 끼우고 창 새로고침(Cmd+R). 셸은 살아 있다. |
| Electron 메인 | `apps/desktop` | 앱 재패키징 후 앱만 재시작. 데몬·셸은 살아 있다. |
| 프로토콜 | `packages/protocol` | 양쪽이 함께 쓰므로 데몬·웹을 같이 본다. 옛 클라이언트는 모르는 메시지를 버리므로 한쪽만 먼저 올려도 된다. |

**데몬을 고치지 않고 끝낼 수 있으면 그렇게 한다.** 데몬 재시작은 사용자의 작업을 끊는다. 앱·웹 층에서 기존 프로토콜 경로를 쓰는 길이 있으면 그쪽을 고른다.

## 2. 검증

```bash
pnpm typecheck                 # 5개 프로젝트
pnpm build                     # web dist + daemon/desktop/slack-bridge dist
pnpm test:accounts             # Claude 계정 분리 · git 브랜치
pnpm test:usage                # Claude 한도 감시(AT_CLAUDE_JSON=<scratch>/claude.json 을 데몬과 테스트에 같이 준다)
pnpm test:observer             # 관찰자(AT_OBSERVER_CMD=$PWD/scripts/fake-observer.mjs FAKE_OBSERVER_LOG=<scratch>/fake.log 를 데몬과 테스트에 같이 준다, 모델 호출 없음)
pnpm test:failover             # 한도 자동 전환(AT_CLAUDE_JSON·AT_CLAUDE_SESSIONS_DIR=<scratch>/…, AT_FAILOVER_CLAUDE_CMD='echo FAKE_CLAUDE' 를 데몬과 테스트에 같이 준다, 모델 호출 없음)
pnpm test:slack-bridge         # Slack 다리(모델 호출 있음)
pnpm test:claude-hook          # Claude hook 사건
pnpm test:goals                # 작업 패널: 세션이 써 보낸 목록이 state 로 온다(모델 호출 없음)
pnpm test:spawn / test:agents / test:codex / test:pairing / test:unit
```

시나리오 테스트는 **격리 데몬**에서 돌린다. 실사용 데몬(:7420, `~/.agent-terminal`)에 붙이면 사용자의 워크스페이스를 건드리고, `~/.agent-terminal` 의 실제 상태 때문에 "처음엔 비어 있다" 류 단언이 깨진다.

```bash
S=<scratch>/at-data; mkdir -p $S
AT_PORT=7421 AT_DATA_DIR=$S node apps/daemon/dist/index.cjs &
AT_PORT=7421 AT_DATA_DIR=$S pnpm test:accounts
```

UI 를 눈으로 봐야 하면 같은 환경변수로 `pnpm desktop` 을 띄운다(개발 모드는 저장소의 dist 를 쓴다). 끝나면 띄운 데몬·Electron 을 반드시 내린다.

## 3. 코드 규약

- 주석은 한국어로, **무엇을 하는지가 아니라 왜 그렇게 했는지**를 적는다. 실측으로 알아낸 것은 날짜와 함께 남긴다(예: `2026-09-18 실측`).
- 함수는 짧게(30줄 안), 이름은 동사로 시작한다. 로그에 이모지를 넣지 않는다.
- 새 프로토콜 메시지는 `packages/protocol` 의 zod 스키마에 먼저 넣고, 필드의 의미를 주석으로 적는다.
- 사용자 눈에 보이는 글(메뉴·안내·오류)은 한국어로 쓴다.
- 파일을 고치기 전에 읽는다. 요청 범위 밖의 결함은 고치지 말고 요약에 후속 제안으로 적는다.

## 4. 브랜치와 PR

- 분기점과 PR base 는 항상 `main` 이다.
- 브랜치 이름은 `feat/<주제>` · `fix/<주제>`.
- 커밋 메시지는 한국어 한 줄 요약 + 빈 줄 + 무엇을 왜 바꿨는지. 마지막에 `Co-Authored-By` 를 붙인다.

### PR 을 올릴 때 반드시 함께 고치는 문서

1. **`README.md`** — 추가·변경한 기능을 한 문단으로 적는다. 작업 기록은 README 가 아니라 PR 본문에 남긴다.
2. **`docs/GUIDE.md` 와 `docs/GUIDE.html`** — 사용자가 누르는 것이 바뀌었으면(메뉴·단축키·설정 파일) 둘 다 고친다. GUIDE.html 은 전달용 문서라 같은 내용을 유지한다.
3. 설정 파일 형식을 바꿨으면 그 파일 이름과 키를 `docs/GUIDE.md` 에 적는다(예: `~/.agent-terminal/new-workspace.json` 의 `command`·`account`).

PR 본문에는 (1) 무엇을 바꿨나 (2) 데몬 재시작 필요 여부 (3) 검증 결과(명령과 PASS 수) (4) 손으로 확인해야 남은 것을 적는다. 통과하지 못한 검증은 통과한 것처럼 적지 않는다.

## 5. 손대기 전에 확인할 것

- `~/.agent-terminal` 의 실사용 데이터(`state.db`·`slack.json`·`slack-bridge.db`)는 사용자의 것이다. 테스트로 쓰지 않는다.
- 실사용 데몬을 죽이는 명령(`kill $(cat ~/.agent-terminal/daemon.pid)`)은 사용자에게 맡긴다.
- Slack 다리는 한 번에 하나만 뜬다. 데몬 자식과 launchd 를 같이 띄우지 않는다.
- 앱이 띄운 데몬은 **앱 번들 안의** 번들을 실행한다. 저장소에서 빌드만 해서는 실사용에 반영되지 않는다.
