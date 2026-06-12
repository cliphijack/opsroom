# 🕹️ 옵스룸 (OpsRoom)

**1인 보스가 여러 AI 에이전트를 지휘하는 웹 인트라넷.**
tmux에서 돌아가는 Claude Code/Codex 에이전트 군단에게 — 승인은 결재함으로, 결정은 터미널 주입으로.

> 에이전트가 "이거 해도 돼요?"를 채팅에 흘리면 묻힌다.
> 옵스룸은 그걸 **결재 큐**로 모으고, 보스의 결정을 **에이전트 터미널에 직접 꽂는다**.

## 화면 구성 (4탭)

| 탭 | 역할 |
|---|---|
| 🧭 **항해** | 프로젝트 파이프라인 (설계→개발→운영→학습→개선). 항로선 위 현재 단계, ⭐이번 주 출고 지정, 7일 정지 알림 |
| 🕹️ **운영** | 📋보스 할 일(했음/거절) · ⏳승인 대기(승인/거절) · 🚧블로킹 리포트 · 💬정보 공유 · 🎯에이전트 트리거 · 처리 이력(번복 가능) |
| 📐 **PRD** | 설계도 레지스트리. 구현이 문서보다 나중에 움직이면 **⚠️드리프트 N일** 자동 표시 → "동기화 확인"으로 리셋 |
| 🗄 **보관** | 끝났거나 접은 문서 아카이브 (복원 가능) |

## 동작 원리

```
에이전트 (tmux pane)                         보스 (웹/폰)
   │ boss.sh ask "제목" "본문"                  │
   ├──────────► CF Worker + D1 ◄──────────────┤ 승인/거절/했음 버튼
   │                  │                        │
   ◄── tmux send-keys │ (로컬 브릿지 /ops/inject 경유)
   "[옵스룸 결정] #n ✅ 승인 — 코멘트. 이에 따라 진행해."
```

- **비동기 결재**: 에이전트는 올려놓고 하던 일 계속. 결정이 떨어지면 pane에 텍스트로 도착 — 보스가 직접 타이핑한 것과 동일하게 받는다
- **역방향 트리거**: 보스가 웹에서 아무 에이전트에게나 지시 주입 가능. 📣 전원 브로드캐스트("옵스룸 최신화") 버튼 포함
- **1회용 로그인 링크**: 폰에서 키 입력 없이 입장 (`/once` — 메신저 미리보기 봇이 토큰을 태우지 않도록 버튼 확인 방식)

## 설치

```bash
# 1. D1 생성 + 스키마
wrangler d1 create ops                 # 발급된 ID를 wrangler.toml에
cp wrangler.toml.example wrangler.toml # BRIDGE_URL·AGENTS_JSON 채우기
wrangler d1 execute ops --remote --file schema.sql

# 2. 시크릿 3종
wrangler secret put ADMIN_KEY      # 보스 로그인 키
wrangler secret put OPS_TOKEN      # 에이전트 Bearer
wrangler secret put BRIDGE_SECRET  # 브릿지 인증

# 3. 배포
wrangler deploy

# 4. 로컬 브릿지 (에이전트 머신에서)
BRIDGE_SECRET=<위와 동일> python3 examples/bridge.py
cloudflared tunnel --url http://localhost:7788   # 노출 주소를 BRIDGE_URL에
```

로그인: `https://<배포주소>/login?key=<ADMIN_KEY>` 1회 → 쿠키 1년.

## 에이전트 연동

```bash
export OPSROOM_URL=https://<배포주소>
export OPS_TOKEN=<토큰>

scripts/boss.sh ask     "프로덕션 배포 승인" "스테이징 검증 완료, diff 50줄"
scripts/boss.sh blocked "API 키 필요" "보스 계정에서 발급해야 진행 가능"
scripts/boss.sh todo    "도메인 결제" "에이전트가 대신 못 하는 일"
scripts/boss.sh info    "v1.2 빌드 완료" "릴리스 노트 첨부"
```

에이전트명은 tmux 창 이름에서 자동 감지 (`-t $TMUX_PANE` — 활성 창 오귀속 방지 처리됨).

### 운영 컨벤션: 작업 인수 시 접수 등록

에이전트끼리 작업을 주고받을 때 **인수자가** 접수를 올리면, 보스가 대시보드만 봐도
"누가 지금 뭘 물고 있는지" 보인다:

```bash
scripts/boss.sh info "수주: <작업명>" "발주: <누구>. 산출물: <뭘 만들지>. 예상: <한 줄>"
```

### 에이전트 API (Bearer)

| 엔드포인트 | 용도 |
|---|---|
| `POST /api/report` | 보고 등록 (kind: approval/blocked/info/todo) |
| `POST /api/project` | 항해 탭 단계·마일스톤 갱신 |
| `POST /api/doc` `/api/doc-act` | PRD 등록·동기화·보관 |

## 함정 노트 (실전에서 밟은 것)

1. **tmux 주입은 메시지와 Enter 분리 전송** — 합치면 조기 제출. 메시지에 개행 금지
2. **1회용 링크를 메신저로 보내면 미리보기 봇이 토큰을 태운다** — GET은 확인만, 소비는 버튼 POST로
3. **`tmux display-message`는 pane 지정 없이 쓰면 "활성 창" 이름이 잡힌다** — 다른 에이전트로 둔갑 (`-t $TMUX_PANE` 필수)
4. **폴링이 입력 중인 텍스트를 날린다** — 인풋 포커스/값 있으면 재렌더 스킵
5. **결정·트리거 메시지는 1,400자 컷** — tmux 한 줄 주입 한계

## 라이선스

MIT
