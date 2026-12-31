# agent-terminal

코딩 에이전트(Claude Code · Codex)를 여러 워크스페이스에서 동시에 돌리기 위한 macOS 터미널입니다.
셸과 화면 상태는 상주 데몬이 들고 있고, 앱이나 브라우저는 붙었다 떨어지기만 합니다. 창을 닫아도 에이전트는 계속 돕니다.

## 기능

- **세션 뱃지**: 사이드바에서 세션마다 작업 중 · 입력 대기 · 유휴를 봅니다.
- **찾기**: 터미널 내용, 워크스페이스, 에이전트의 세션 기록 전체에서 찾습니다.
- **작업 패널**: 세션이 알려 온 목표와 작업 목록을 터미널 옆에 보입니다.
- **재시작 뒤 이어 가기**: 데몬을 다시 띄우면 돌던 Claude 세션을 `claude --resume` 으로 되살립니다.
- **Claude 계정 분리**: 워크스페이스마다 다른 계정을 쓰고, 한도 잔량을 보고, 한도가 차면 다른 계정으로 이어 갑니다(자동 전환은 선택).
- **관찰자 패널**: 세션을 건드리지 않고 그 세션에 대해 묻습니다.
- **Slack 다리**: Slack 스레드 하나를 세션 하나에 묶어 밖에서도 이어서 씁니다(선택).
- **다른 기기에서 접속**: 일회용 코드로 페어링한 기기의 브라우저에서 같은 세션을 봅니다.

사용법과 단축키, 설정 파일은 [사용 설명서](docs/GUIDE.md)에 있습니다.

## 최근 업데이트

**2026년 12월**
- 작업 패널(Cmd+E): 세션의 목표와 작업 목록을 터미널 옆에 보입니다. 다른 세션에 넘긴 작업은 그 세션의 상태까지 보이고, 누르면 그 세션으로 이동합니다.
- 작업 목록을 데몬이 읽습니다. 보고 있지 않은 워크스페이스의 목록도 갱신됩니다.
- Slack 채널 감시: 채널에 새 글이 오면 담당자에게 DM 을 보내고 세션을 엽니다(기본 꺼짐).
- `slack-mention-digest` 스킬: 나를 멘션한 업무 요청만 골라 요청마다 세션을 엽니다.

**2026년 11월**
- 찾기: 현재 세션(Cmd+F), 워크스페이스(Cmd+Shift+F), 전체화면 Claude 의 세션 기록까지 찾습니다.
- 재시작 뒤 세션 이어 가기: 데몬을 다시 띄우면 `claude --resume` 으로 되살립니다. 되살릴 수 없으면 미리 만들어 둔 인계 메모로 새 세션을 엽니다.
- 이동 단축키: 이전에 보던 워크스페이스로 뒤로·앞으로(Cmd+[ · Cmd+]), 화면 맨 위·맨 아래(Cmd+PageUp · Cmd+PageDown).
- 전체화면 앱에서도 스크롤바가 보입니다.

**2026년 10월**
- 워크스페이스별 답변 알림.
- 사이드바에 세션이 실제로 일하는 디렉토리와 브랜치를 보입니다(git worktree 포함).
- 턴이 끝날 때마다 Claude 한도 잔량을 새로 받습니다.

## 필요한 것

- Apple Silicon Mac
- Node.js 22 이상(로그인 셸의 `PATH` 에 있어야 합니다)
- pnpm 10

## 실행

```bash
pnpm install
pnpm build
pnpm desktop        # 데스크톱 앱(개발 모드). 데몬이 없으면 함께 띄웁니다
```

브라우저로만 쓰려면 `pnpm start` 뒤 http://127.0.0.1:7420 을 엽니다.

세션 뱃지와 알림에 필요한 hook 은 따로 설치합니다. 기존 hook 은 그대로 두고 뒤에 덧붙입니다.

```bash
pnpm claude:hooks install
pnpm codex:hooks install
```

### 앱으로 만들기

```bash
pnpm pack:mac       # apps/desktop/release/mac-arm64/agent-terminal.app
pnpm dist:mac       # apps/desktop/release-dist/ 에 dmg 와 zip
```

공증하지 않은 앱이라 다른 맥에서는 macOS 가 처음 실행을 막을 수 있습니다.

## 다른 기기에서 접속하기

기본값은 이 맥에서만 접속할 수 있는 `127.0.0.1` 입니다. [Tailscale](https://tailscale.com) 로 연결한 기기에서 쓰려면 `~/.agent-terminal/config.json` 에 아래를 넣고 데몬을 다시 띄웁니다.

```json
{ "host": "tailscale" }
```

그다음 앱의 개발자 도구 콘솔에서 `window.__app.openDevicesDialog()` 를 실행해 페어링 코드를 띄우고, 다른 기기의 브라우저에서 표시된 주소를 열어 코드를 입력합니다.

페어링한 기기는 이 맥의 셸을 그대로 쓸 수 있습니다. 7420 포트를 인터넷에 직접 열지 마세요.

> 데몬을 다시 띄우면 모든 셸이 끝납니다. 진행 중인 작업을 먼저 마무리하세요.

## 구조

```
apps/daemon         Node.js 데몬: node-pty + @xterm/headless, WebSocket /ws, 웹 UI 제공(:7420)
apps/web            브라우저 UI: xterm.js, 사이드바
apps/desktop        Electron 앱
apps/slack-bridge   Slack 다리
packages/protocol   zod 메시지 스키마(공유)
```

환경변수: `AT_PORT`(7420) · `AT_HOST`(127.0.0.1) · `AT_DATA_DIR`(~/.agent-terminal) · `AT_SHELL` · `AT_SCROLLBACK`(5000)

코드를 고칠 때의 규칙과 테스트 방법은 [AGENTS.md](AGENTS.md)에 있습니다.
