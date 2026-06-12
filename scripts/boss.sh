#!/usr/bin/env bash
# boss.sh — 에이전트 → 옵스룸 보고 헬퍼
#
# 사용:
#   boss.sh ask     "제목" "본문"   # 보스 승인 필요한 작업 (결정이 pane으로 주입됨)
#   boss.sh blocked "제목" "본문"   # 할 수 있는데 막힌 지점 보고
#   boss.sh info    "제목" "본문"   # 정보 공유
#   boss.sh todo    "제목" "본문"   # 보스만 할 수 있는 일 등록 → 했음/거절
#
# 컨벤션: 작업을 인수하면 인수자가 즉시 접수 등록 —
#   boss.sh info "수주: <작업명>" "발주: <누구>. 산출물: <뭘>"
#
# 설정 (환경변수):
#   OPSROOM_URL  — 옵스룸 주소 (예: https://opsroom.example.workers.dev)
#   OPS_TOKEN    — 에이전트 Bearer 토큰
#   AGENT        — 에이전트명 수동 지정 (기본: tmux 창 이름 자동감지)
#
# 동작: 비동기 — 올려놓고 하던 일 계속. 보스가 웹에서 결정하면
#       "[옵스룸 결정] #id ..." 메시지가 이 pane으로 들어온다.
set -euo pipefail

KIND="${1:?kind(ask|blocked|info|todo) 필요}"
TITLE="${2:?제목 필요}"
BODY="${3:-}"
case "$KIND" in
  ask) KIND="approval" ;;
  todo|blocked|info) ;;
  *) echo "kind는 ask|blocked|info|todo"; exit 1 ;;
esac

: "${OPSROOM_URL:?OPSROOM_URL 환경변수 필요}"
: "${OPS_TOKEN:?OPS_TOKEN 환경변수 필요}"

# 주의: -t "$TMUX_PANE" 없이 display-message를 쓰면 "활성 창" 이름이 잡혀
#       다른 에이전트가 보낸 것으로 둔갑한다 (오귀속 버그)
AGENT="${AGENT:-$(tmux display-message -p -t "${TMUX_PANE:-}" '#{window_name}' 2>/dev/null || echo unknown)}"

RESP=$(curl -sf -X POST "$OPSROOM_URL/api/report" \
  -H "Authorization: Bearer $OPS_TOKEN" -H "Content-Type: application/json" \
  --data "$(python3 - "$KIND" "$AGENT" "$TITLE" "$BODY" <<'PY'
import json, sys
print(json.dumps({"kind": sys.argv[1], "agent": sys.argv[2], "title": sys.argv[3], "body": sys.argv[4]}, ensure_ascii=False))
PY
)")
echo "옵스룸 접수: $RESP"
