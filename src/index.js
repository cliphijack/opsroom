// 옵스룸 — 에이전트 운영 대시보드 (승인 큐 · 블로킹 리포트 · 원격 트리거)
// 단일 CF Worker + D1. 결정/트리거는 로컬 브릿지(/ops/inject) 경유로 tmux pane 주입.

// 에이전트 목록 — wrangler.toml [vars] AGENTS_JSON 으로 주입 (key: tmux 창 이름, value: 표시명)
const DEFAULT_AGENTS = { 'dev': '개발', 'writer': '작가', 'research': '리서치', 'ops': '운영' };
function agentsOf(env) {
  try { return env.AGENTS_JSON ? JSON.parse(env.AGENTS_JSON) : DEFAULT_AGENTS; }
  catch { return DEFAULT_AGENTS; }
}
// 브릿지 주소 — wrangler.toml [vars] BRIDGE_URL (예: https://bridge.example.com/ops/inject)
const JSON_CT = { 'Content-Type': 'application/json;charset=UTF-8' };
const HTML_CT = { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store' };

function j(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_CT }); }

function isAdmin(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/ops_admin=([^;]+)/);
  return !!(m && env.ADMIN_KEY && m[1] === env.ADMIN_KEY);
}
function isAgent(request, env) {
  const auth = request.headers.get('Authorization') || '';
  return !!(env.OPS_TOKEN && auth === 'Bearer ' + env.OPS_TOKEN);
}

function oncePage(state, t) {
  const inner = state === 'ready'
    ? `<h1>🕹️ 옵스룸</h1><p>아래 버튼을 누르면 이 기기로 로그인됩니다.</p>
       <form method="POST" action="/once?t=${encodeURIComponent(t)}"><button>입장하기</button></form>`
    : `<h1>🕹️ 옵스룸</h1><p>링크가 만료됐거나 이미 사용됐어요.<br>관리자에게 새 링크를 요청하세요.</p>`;
  return new Response(`<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>옵스룸 입장</title><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;
color:#fafafa;font-family:-apple-system,'Pretendard',sans-serif;text-align:center;
background-image:radial-gradient(ellipse 70% 45% at 50% -8%,rgba(0,112,209,.13),transparent)}
h1{font-size:22px;margin:0 0 10px}p{color:#a1a1aa;font-size:14px;line-height:1.7;margin:0 0 22px}
button{background:#0070D1;color:#fff;border:0;border-radius:10px;padding:14px 44px;font-size:16px;
font-weight:700;cursor:pointer}button:active{background:#0060bb}
</style><body><div>${inner}</div></body></html>`, {
    status: state === 'ready' ? 200 : 410,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

async function pushToAgent(env, agent, message) {
  try {
    const r = await fetch(env.BRIDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Secret': env.BRIDGE_SECRET },
      body: JSON.stringify({ agent, message }),
    });
    return { ok: r.ok, status: r.status, body: await r.text() };
  } catch (e) {
    return { ok: false, status: 0, body: String(e) };
  }
}

export default {
  async fetch(request, env) {
    const AGENTS = agentsOf(env);
    const url = new URL(request.url);
    const p = url.pathname;

    // ── 로그인 (보스 전용) ──────────────────────────────
    if (p === '/login') {
      const key = url.searchParams.get('key') || '';
      if (key && key === env.ADMIN_KEY) {
        return new Response(null, {
          status: 302,
          headers: {
            'Location': '/',
            'Set-Cookie': `ops_admin=${key}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`,
          },
        });
      }
      return new Response(LOGIN_HTML, { headers: HTML_CT });
    }

    // ── 1회용 로그인 링크 (핸드폰 등 키 입력 불가 상황용) ──
    // 토큰은 터미널에서 D1에 직접 INSERT — 발급 API 없음(공격면 최소화)
    // GET은 확인만(디스코드 미리보기 봇이 토큰 태우는 것 방지), 소비는 버튼 POST에서만
    if (p === '/once') {
      const t = url.searchParams.get('t') || '';
      const row = t ? await env.ops.prepare(
        "SELECT token FROM login_tokens WHERE token=? AND used=0 AND expires_at > datetime('now')"
      ).bind(t).first() : null;

      if (request.method === 'POST') {
        if (!row) return oncePage('expired');
        await env.ops.prepare('UPDATE login_tokens SET used=1 WHERE token=?').bind(t).run();
        return new Response(null, {
          status: 302,
          headers: {
            'Location': '/',
            'Set-Cookie': `ops_admin=${env.ADMIN_KEY}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`,
          },
        });
      }
      return oncePage(row ? 'ready' : 'expired', t);
    }

    // ── 에이전트 보고 (Bearer OPS_TOKEN) ─────────────
    if (p === '/api/report' && request.method === 'POST') {
      if (!isAgent(request, env)) return j({ error: 'unauthorized' }, 401);
      let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
      const kind = ['approval', 'blocked', 'info', 'todo'].includes(d.kind) ? d.kind : 'info';
      const agent = String(d.agent || '').slice(0, 40);
      const title = String(d.title || '').slice(0, 200);
      const body = String(d.body || '').slice(0, 2000);
      if (!agent || !title) return j({ error: 'agent/title 필수' }, 400);
      const r = await env.ops.prepare(
        'INSERT INTO items (kind, agent, title, body) VALUES (?,?,?,?) RETURNING id'
      ).bind(kind, agent, title, body).first();
      return j({ ok: true, id: r.id });
    }

    // ── 프로젝트 갱신 (에이전트도 가능: 자기 단계·다음 마일스톤 보고) ──
    if (p === '/api/project' && request.method === 'POST') {
      if (!isAdmin(request, env) && !isAgent(request, env)) return j({ error: 'unauthorized' }, 401);
      let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
      const stage = ['설계', '개발', '운영', '학습', '개선'].includes(d.stage) ? d.stage : null;
      if (d.id) {
        const sets = [], vals = [];
        if (d.name) { sets.push('name=?'); vals.push(String(d.name).slice(0, 80)); }
        if (stage) { sets.push('stage=?'); vals.push(stage); }
        if (d.goal !== undefined) { sets.push('goal=?'); vals.push(String(d.goal).slice(0, 200)); }
        if (d.next !== undefined) { sets.push('next=?'); vals.push(String(d.next).slice(0, 200)); }
        if (d.owner !== undefined) { sets.push('owner=?'); vals.push(String(d.owner).slice(0, 40)); }
        if (d.focus !== undefined) { sets.push('focus=?'); vals.push(d.focus ? 1 : 0); }
        if (!sets.length) return j({ error: '변경 없음' }, 400);
        sets.push("updated_at=datetime('now')");
        vals.push(parseInt(d.id));
        await env.ops.prepare(`UPDATE projects SET ${sets.join(',')} WHERE id=?`).bind(...vals).run();
        return j({ ok: true, id: d.id });
      }
      if (!d.name) return j({ error: 'name 필수' }, 400);
      const r = await env.ops.prepare(
        'INSERT INTO projects (name, stage, goal, next, owner) VALUES (?,?,?,?,?) RETURNING id'
      ).bind(String(d.name).slice(0, 80), stage || '설계', String(d.goal || '').slice(0, 200),
             String(d.next || '').slice(0, 200), String(d.owner || '').slice(0, 40)).first();
      return j({ ok: true, id: r.id });
    }

    // ── 이하 admin 전용 ──────────────────────────────
    // ── PRD실·아카이브: 문서 레지스트리 ──────────────
    if (p === '/api/docs') {
      if (!isAdmin(request, env) && !isAgent(request, env)) return j({ error: 'unauthorized' }, 401);
      const rows = await env.ops.prepare(
        `SELECT d.*, p.name AS project_name, p.updated_at AS project_updated_at
         FROM docs d LEFT JOIN projects p ON p.id = d.project_id
         ORDER BY d.status ASC, d.id DESC`).all();
      return j({ docs: rows.results });
    }
    if (p === '/api/doc' && request.method === 'POST') {
      if (!isAdmin(request, env) && !isAgent(request, env)) return j({ error: 'unauthorized' }, 401);
      let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
      if (d.id) {
        const sets = [], vals = [];
        if (d.title) { sets.push('title=?'); vals.push(String(d.title).slice(0, 120)); }
        if (d.url !== undefined) { sets.push('url=?'); vals.push(String(d.url).slice(0, 300)); }
        if (d.note !== undefined) { sets.push('note=?'); vals.push(String(d.note).slice(0, 500)); }
        if (d.project_id !== undefined) { sets.push('project_id=?'); vals.push(d.project_id ? parseInt(d.project_id) : null); }
        if (!sets.length) return j({ error: '변경 없음' }, 400);
        vals.push(parseInt(d.id));
        await env.ops.prepare(`UPDATE docs SET ${sets.join(',')} WHERE id=?`).bind(...vals).run();
        return j({ ok: true });
      }
      if (!d.title) return j({ error: 'title 필수' }, 400);
      const r = await env.ops.prepare(
        'INSERT INTO docs (project_id, title, url, note) VALUES (?,?,?,?) RETURNING id'
      ).bind(d.project_id ? parseInt(d.project_id) : null, String(d.title).slice(0, 120),
        String(d.url || '').slice(0, 300), String(d.note || '').slice(0, 500)).first();
      return j({ ok: true, id: r.id });
    }
    if (p === '/api/doc-act' && request.method === 'POST') {
      if (!isAdmin(request, env) && !isAgent(request, env)) return j({ error: 'unauthorized' }, 401);
      let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
      const id = parseInt(d.id);
      if (!id) return j({ error: 'id 필수' }, 400);
      if (d.action === 'sync') {
        await env.ops.prepare("UPDATE docs SET synced_at=datetime('now') WHERE id=?").bind(id).run();
      } else if (d.action === 'archive') {
        await env.ops.prepare("UPDATE docs SET status='archived' WHERE id=?").bind(id).run();
      } else if (d.action === 'restore') {
        await env.ops.prepare("UPDATE docs SET status='active' WHERE id=?").bind(id).run();
      } else if (d.action === 'delete') {
        await env.ops.prepare('DELETE FROM docs WHERE id=?').bind(id).run();
      } else return j({ error: 'action: sync|archive|restore|delete' }, 400);
      return j({ ok: true });
    }

    if (p.startsWith('/api/')) {
      if (!isAdmin(request, env)) return j({ error: 'unauthorized' }, 401);

      if (p === '/api/projects') {
        const rows = await env.ops.prepare('SELECT * FROM projects ORDER BY sort, id').all();
        return j({ projects: rows.results });
      }

      if (p === '/api/project-del' && request.method === 'POST') {
        let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
        await env.ops.prepare('DELETE FROM projects WHERE id=?').bind(parseInt(d.id)).run();
        return j({ ok: true });
      }

      if (p === '/api/items') {
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 200);
        const rows = status
          ? await env.ops.prepare('SELECT * FROM items WHERE status=? ORDER BY id DESC LIMIT ?').bind(status, limit).all()
          : await env.ops.prepare('SELECT * FROM items ORDER BY id DESC LIMIT ?').bind(limit).all();
        return j({ items: rows.results });
      }

      if (p === '/api/decide' && request.method === 'POST') {
        let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
        const id = parseInt(d.id);
        const decision = ['approved', 'denied', 'seen', 'pending'].includes(d.decision) ? d.decision : null;
        const note = String(d.note || '').slice(0, 500);
        if (!id || !decision) return j({ error: 'id/decision 필수' }, 400);
        const item = await env.ops.prepare('SELECT * FROM items WHERE id=?').bind(id).first();
        if (!item) return j({ error: 'not found' }, 404);
        // 번복: 대기열로 복귀 + 에이전트에게 기존 결정 무효 알림
        if (decision === 'pending') {
          await env.ops.prepare("UPDATE items SET status='pending', note=?, decided_at=NULL WHERE id=?")
            .bind(note, id).run();
          const msg = `[옵스룸 번복] #${id} "${item.title}" — 이전 결정(${item.status}) 무효, 재검토 대기로 되돌림${note ? ' — ' + note : ''}. 관련 작업 시작했으면 일단 멈춰.`;
          const push = await pushToAgent(env, item.agent, msg);
          return j({ ok: true, pushed: push.ok });
        }
        await env.ops.prepare('UPDATE items SET status=?, note=?, decided_at=datetime(\'now\') WHERE id=?')
          .bind(decision, note, id).run();
        // 에이전트 pane으로 결정 푸시 (보스 할 일은 했음/거절 어휘)
        const label = item.kind === 'todo'
          ? (decision === 'approved' ? '✅ 했음' : decision === 'denied' ? '❌ 거절' : '👀 확인')
          : (decision === 'approved' ? '✅ 승인' : decision === 'denied' ? '❌ 거절' : '👀 확인');
        const tail = item.kind === 'todo'
          ? (decision === 'approved' ? ' 보스가 처리 완료 — 이어서 진행해.'
            : decision === 'denied' ? ' 다른 방법으로 풀거나 보류해.' : ' 참고하고 진행해.')
          : ' 이에 따라 진행해.';
        const msg = `[옵스룸 결정] #${id} "${item.title}" → ${label}${note ? ' — ' + note : ''}.${tail}`;
        const push = await pushToAgent(env, item.agent, msg);
        return j({ ok: true, pushed: push.ok, pushDetail: push.ok ? undefined : push });
      }

      if (p === '/api/trigger' && request.method === 'POST') {
        let d; try { d = await request.json(); } catch { return j({ error: 'invalid JSON' }, 400); }
        const agent = String(d.agent || '');
        const message = String(d.message || '').slice(0, 1400);
        if (!AGENTS[agent] || !message) return j({ error: 'agent/message 확인' }, 400);
        const push = await pushToAgent(env, agent, `[옵스룸 트리거] ${message}`);
        await env.ops.prepare('INSERT INTO triggers_log (agent, message, ok) VALUES (?,?,?)')
          .bind(agent, message, push.ok ? 1 : 0).run();
        return j({ ok: push.ok, detail: push.ok ? undefined : push });
      }

      // ── 전체 브로드캐스트: 옵스룸 최신화 요청 ─────────
      if (p === '/api/broadcast' && request.method === 'POST') {
        const msg = '[옵스룸 트리거] 옵스룸 최신화 요청 — ①담당 항로의 단계·다음 마일스톤이 실제와 다르면 갱신 ②막힌 것 있으면 boss.sh blocked ③보스 결정 기다리는 것 boss.sh ask ④진행 중 PRD 있으면 등록·동기화. 모두 최신이면 응답 불필요. (boss.sh: ~/projects/tmuxDISCORD_cc/scripts/boss.sh)';
        let ok = 0, fail = [];
        for (const agent of Object.keys(AGENTS)) {
          const r = await pushToAgent(env, agent, msg);
          if (r.ok) ok++; else fail.push(agent);
        }
        await env.ops.prepare('INSERT INTO triggers_log (agent, message, ok) VALUES (?,?,?)')
          .bind('(전체)', '옵스룸 최신화 요청 브로드캐스트', fail.length ? 0 : 1).run();
        return j({ ok: true, sent: ok, failed: fail });
      }

      if (p === '/api/triggers') {
        const rows = await env.ops.prepare('SELECT * FROM triggers_log ORDER BY id DESC LIMIT 20').all();
        return j({ triggers: rows.results });
      }

      return j({ error: 'not found' }, 404);
    }

    // ── 대시보드 ─────────────────────────────────────
    if (!isAdmin(request, env)) return new Response(LOGIN_HTML, { headers: HTML_CT });
    return new Response(DASH_HTML(AGENTS), { headers: HTML_CT });
  },
};

// ════════════════════════════════════════════════════
const LOGIN_HTML = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>옵스룸</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#09090b;background-image:radial-gradient(ellipse 80% 55% at 50% -10%,rgba(0,112,209,.18),transparent);background-repeat:no-repeat;color:#fafafa;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px}
.box{background:#18181b;border-radius:16px;padding:32px;max-width:380px;width:100%;box-shadow:0 0 0 1px #27272a,0 24px 64px rgba(0,0,0,.5);text-align:center}
.logo{font-size:1.4rem;font-weight:800;margin-bottom:6px}.logo em{color:#0070D1;font-style:normal}
.sub{font-size:.82rem;color:#71717a;margin-bottom:20px}
input{width:100%;padding:12px 14px;border:2px solid #3f3f46;border-radius:10px;background:#09090b;color:#fafafa;font-size:.95rem;outline:none;margin-bottom:10px}
input:focus{border-color:#0070D1;box-shadow:0 0 0 3px rgba(0,112,209,.22)}
button{width:100%;padding:12px;background:#0070D1;color:#fff;border:none;border-radius:10px;font-size:.95rem;font-weight:700;cursor:pointer}
button:hover{background:#0060bb}
</style></head><body>
<div class="box"><div class="logo">🕹️ 옵스<em>룸</em></div><div class="sub">에이전트 운영 대시보드 — 키 입력</div>
<input id="k" type="password" placeholder="admin key" onkeydown="if(event.key==='Enter')go()">
<button onclick="go()">입장</button></div>
<script>function go(){location.href='/login?key='+encodeURIComponent(document.getElementById('k').value)}</script>
</body></html>`;

const DASH_HTML = (AGENTS) => `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>옵스룸 — 에이전트 운영</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#09090b;background-image:radial-gradient(ellipse 70% 45% at 50% -8%,rgba(0,112,209,.13),transparent);background-repeat:no-repeat;color:#fafafa}
#app{max-width:860px;margin:0 auto;padding:20px 14px 60px}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;flex-wrap:wrap;gap:8px}
.logo{font-size:1.35rem;font-weight:800;letter-spacing:-.5px}.logo em{color:#0070D1;font-style:normal}
.live{font-size:.72rem;color:#22c55e;font-weight:700}
.sec{margin-bottom:22px}
.sec-h{display:flex;align-items:center;gap:8px;font-size:.95rem;font-weight:800;margin-bottom:10px}
.cnt{font-size:.72rem;background:rgba(0,112,209,.16);color:#0070D1;padding:2px 9px;border-radius:10px;font-weight:700}
.card{background:#18181b;border-radius:12px;padding:13px 15px;margin-bottom:8px;box-shadow:0 0 0 1px #27272a}
.card.approval{box-shadow:0 0 0 1px rgba(245,158,11,.45)}
.card.blocked{box-shadow:0 0 0 1px rgba(229,57,53,.45)}
.row1{display:flex;align-items:center;gap:8px;margin-bottom:5px;flex-wrap:wrap}
.agent{font-size:.74rem;font-weight:800;background:#27272a;padding:2px 9px;border-radius:8px;color:#d4d4d8}
.kind{font-size:.7rem;font-weight:700;padding:2px 8px;border-radius:8px}
.kind.approval{background:rgba(245,158,11,.15);color:#fbbf24}
.kind.blocked{background:rgba(229,57,53,.14);color:#f87171}
.kind.info{background:rgba(0,112,209,.16);color:#5aa9e6}
.kind.todo{background:rgba(168,85,247,.16);color:#c084fc}
.card.todo{box-shadow:0 0 0 1px rgba(168,85,247,.35)}
.when{font-size:.7rem;color:#52525b;margin-left:auto}
.title{font-weight:700;font-size:.92rem;margin-bottom:3px}
.body{font-size:.8rem;color:#a1a1aa;line-height:1.6;white-space:pre-wrap;margin-bottom:9px}
.acts{display:flex;gap:6px;flex-wrap:wrap}
.acts input{flex:1;min-width:140px;padding:7px 10px;border:1px solid #3f3f46;border-radius:8px;background:#09090b;color:#fafafa;font-size:.78rem;outline:none}
.acts input:focus{border-color:#0070D1}
.b{padding:7px 14px;border:none;border-radius:8px;font-size:.78rem;font-weight:700;cursor:pointer;font-family:inherit;transition:opacity .15s}
.b:hover{opacity:.85}
.b-ok{background:#16a34a;color:#fff}.b-no{background:#dc2626;color:#fff}.b-seen{background:#27272a;color:#d4d4d8}
.empty{color:#52525b;font-size:.82rem;padding:14px;text-align:center;background:#111113;border-radius:10px}
.trig{background:#18181b;border-radius:12px;padding:14px;box-shadow:0 0 0 1px #27272a;display:flex;gap:7px;flex-wrap:wrap}
.trig select,.trig input{padding:10px 12px;border:1px solid #3f3f46;border-radius:9px;background:#09090b;color:#fafafa;font-size:.85rem;outline:none;font-family:inherit}
.trig select:focus,.trig input:focus{border-color:#0070D1}
.trig input{flex:1;min-width:200px}
.b-go{background:#0070D1;color:#fff;padding:10px 18px}
.hist .card{opacity:.65;padding:9px 14px}
.hist .title{font-size:.82rem;display:inline}
.note{font-size:.74rem;color:#fbbf24}
.st{font-size:.7rem;font-weight:800;padding:1px 7px;border-radius:6px}
.st.approved{background:rgba(34,197,94,.14);color:#4ade80}
.st.denied{background:rgba(229,57,53,.14);color:#f87171}
.st.seen{background:#27272a;color:#a1a1aa}
.b-undo{background:none;border:1px solid #3f3f46;color:#71717a;font-size:.68rem;padding:2px 9px;border-radius:6px;cursor:pointer;margin-left:auto;font-family:inherit}
.b-undo:hover{border-color:#0070D1;color:#0070D1}
.toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#0070D1;color:#fff;padding:10px 20px;border-radius:9px;font-size:.85rem;opacity:0;transition:opacity .2s;pointer-events:none;z-index:50}
.toast.show{opacity:1}
.tabs{display:flex;gap:4px}
.tabbtn{padding:7px 16px;border:2px solid #27272a;border-radius:9px;background:#18181b;cursor:pointer;font-size:.84rem;font-weight:700;color:#a1a1aa;font-family:inherit;transition:all .15s}
.tabbtn.on{background:#0070D1;border-color:#0070D1;color:#fff;box-shadow:0 0 18px rgba(0,112,209,.35)}
.hint{font-size:.76rem;color:#52525b;margin-bottom:12px}
.stage-h{display:flex;align-items:center;gap:8px;font-size:.84rem;font-weight:800;margin:18px 0 9px;color:#d4d4d8}
.stage-h .bar{flex:1;height:1px;background:#27272a}
.pcard{background:#18181b;border-radius:13px;padding:13px 15px 11px;margin-bottom:9px;box-shadow:0 0 0 1px #27272a}
.pcard.focus{box-shadow:0 0 0 1px rgba(0,112,209,.55),0 0 22px rgba(0,112,209,.13)}
.phead{display:flex;align-items:center;gap:8px;cursor:pointer}
.fstar{font-size:.85rem}
.pname{font-weight:800;font-size:.93rem}
.pown{font-size:.68rem;background:#27272a;padding:2px 8px;border-radius:7px;color:#a1a1aa}
.stale{font-size:.66rem;color:#f87171;background:rgba(229,57,53,.12);padding:2px 7px;border-radius:7px}
.sync-ok{font-size:.66rem;color:#4ade80;background:rgba(34,197,94,.1);padding:2px 7px;border-radius:7px}
.durl{font-size:.74rem;color:#4da3e8;word-break:break-all;text-decoration:none}
.chev{margin-left:auto;color:#52525b;font-size:.8rem;transition:transform .15s}
.pcard.open .chev{transform:rotate(180deg)}
.pgoal{font-size:.74rem;color:#71717a;margin:3px 0 0 1px}
.route{display:flex;align-items:flex-start;margin:13px 2px 2px}
.rstep{display:flex;flex-direction:column;align-items:center;gap:4px;width:34px;flex:none}
.rdot{width:11px;height:11px;border-radius:50%;border:2px solid #3f3f46;background:#09090b;box-sizing:border-box}
.rdot.done{background:#3f5a75;border-color:#3f5a75}
.rdot.cur{background:#0070D1;border-color:#0070D1;box-shadow:0 0 10px rgba(0,112,209,.7)}
.rlabel{font-size:.62rem;color:#52525b;white-space:nowrap}
.rlabel.cur{color:#4da3e8;font-weight:800}
.rline{flex:1;height:2px;background:#27272a;margin-top:4.5px}
.rline.done{background:#3f5a75}
.pnextv{font-size:.78rem;color:#fbbf24;margin-top:10px;padding:7px 10px;background:rgba(251,191,36,.07);border-radius:8px}
.pnextv.dim{color:#52525b;background:none;cursor:pointer}
.pedit{display:none;gap:7px;flex-wrap:wrap;align-items:center;margin-top:11px;padding-top:11px;border-top:1px solid #27272a}
.pcard.open .pedit{display:flex}
.pedit select{padding:6px 9px;border:1px solid #3f3f46;border-radius:7px;background:#09090b;color:#fafafa;font-size:.76rem;outline:none;font-family:inherit}
.pedit .pnexti{flex:1;min-width:150px;padding:6px 9px;border:1px solid #3f3f46;border-radius:7px;background:#09090b;color:#fbbf24;font-size:.76rem;outline:none}
.bfoc{background:none;border:1px solid #3f3f46;color:#a1a1aa;font-size:.72rem;padding:5px 11px;border-radius:7px;cursor:pointer;font-family:inherit}
.bfoc.on,.bfoc:hover{border-color:#0070D1;color:#4da3e8}
.pdel{background:none;border:none;color:#52525b;cursor:pointer;font-size:.9rem;padding:2px 6px}
.pdel:hover{color:#f87171}
input,select,button{color:inherit}
select option{background:#18181b;color:#fafafa}
::selection{background:rgba(0,112,209,.4)}
::-webkit-scrollbar{width:10px}::-webkit-scrollbar-thumb{background:#27272a;border-radius:5px}
</style></head><body>
<div id="app">
<header><div class="logo">🕹️ 옵스<em>룸</em></div>
<nav class="tabs">
  <button class="tabbtn" id="tab-nav" onclick="showTab('nav')">🧭 항해</button>
  <button class="tabbtn on" id="tab-ops" onclick="showTab('ops')">🕹️ 운영</button>
  <button class="tabbtn" id="tab-prd" onclick="showTab('prd')">📐 PRD</button>
  <button class="tabbtn" id="tab-arc" onclick="showTab('arc')">🗄 보관</button>
</nav>
<div class="live" id="live">● LIVE 10s</div></header>

<!-- 🧭 항해: 설계→개발→운영→학습→개선 파이프라인 -->
<div id="view-nav" style="display:none">
  <div class="hint">태평양 횡단 보드 — 카드를 탭하면 편집(단계·마일스톤·⭐출고 지정)이 열려. ⭐는 이번 주 집중할 1~2개만.</div>
  <div id="l-proj"></div>
  <div class="trig" style="margin-top:10px">
    <input id="p-name" placeholder="새 프로젝트 이름" style="min-width:140px;flex:0 1 180px">
    <input id="p-goal" placeholder="건너려는 바다 (한 줄 목표)">
    <button class="b b-go" onclick="addProj()">추가</button>
  </div>
</div>

<!-- 📐 PRD실: 설계도 ↔ 실물 동기화 -->
<div id="view-prd" style="display:none">
  <div class="hint">살아있는 설계도 — 구현이 PRD보다 나중에 움직이면 ⚠️드리프트가 자동으로 뜬다. 구현과 문서를 맞춘 뒤 "동기화 확인"을 눌러 시계를 리셋.</div>
  <div id="l-prd"></div>
  <div class="trig" style="margin-top:10px;flex-wrap:wrap">
    <select id="d-proj" style="flex:0 1 140px"></select>
    <input id="d-title" placeholder="PRD 제목" style="flex:1;min-width:130px">
    <input id="d-url" placeholder="경로/링크 (brain·파일·URL)" style="flex:1 1 100%">
    <button class="b b-go" onclick="addDoc()">등록</button>
  </div>
</div>

<!-- 🗄 아카이브실 -->
<div id="view-arc" style="display:none">
  <div class="hint">끝났거나 접은 것들의 방 — 버리지 않고 보관. 복원 버튼으로 언제든 PRD실로 되돌림.</div>
  <div id="l-arc"></div>
</div>

<!-- 🕹️ 운영: 승인·블로킹·트리거 -->
<div id="view-ops">
<div class="sec"><div class="sec-h">📋 보스 할 일 <span class="cnt" id="c-todo">0</span></div><div id="l-todo"></div></div>
<div class="sec"><div class="sec-h">⏳ 승인 대기 <span class="cnt" id="c-appr">0</span></div><div id="l-appr"></div></div>
<div class="sec"><div class="sec-h">🚧 블로킹 리포트 <span class="cnt" id="c-blk">0</span></div><div id="l-blk"></div></div>
<div class="sec"><div class="sec-h">💬 정보 공유 <span class="cnt" id="c-info">0</span></div><div id="l-info"></div></div>

<div class="sec"><div class="sec-h">🎯 에이전트 트리거</div>
<div class="trig">
  <select id="t-agent">${Object.entries(AGENTS).map(([k, v]) => `<option value="${k}">${v} (${k})</option>`).join('')}</select>
  <input id="t-msg" placeholder="지시 내용 — 해당 에이전트 pane에 바로 주입됨" onkeydown="if(event.key==='Enter')trig()">
  <button class="b b-go" onclick="trig()">전송</button>
</div>
<div style="margin-top:8px"><button class="bfoc" style="width:100%;padding:10px" onclick="if(confirm('12개 에이전트 전원에게 옵스룸 최신화 요청을 보낼까?'))bcast()">📣 전 에이전트 옵스룸 최신화 부탁</button></div></div>

<div class="sec hist"><div class="sec-h">🗂 최근 처리</div><div id="l-hist"></div></div>
</div>
</div>
<div class="toast" id="toast"></div>
<script>
var esc=function(s){return String(s||'').replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
function toast(m){var t=document.getElementById('toast');t.textContent=m;t.classList.add('show');setTimeout(function(){t.classList.remove('show')},2200)}
function ago(iso){if(!iso)return'';var s=(Date.now()-new Date(iso+'Z').getTime())/1000;if(s<60)return Math.floor(s)+'초 전';if(s<3600)return Math.floor(s/60)+'분 전';if(s<86400)return Math.floor(s/3600)+'시간 전';return Math.floor(s/86400)+'일 전'}
function pendCard(it){
  var acts;
  if(it.kind==='todo'){acts='<div class="acts"><input id="n'+it.id+'" placeholder="메모 (선택) — 에이전트에게 전달"><button class="b b-ok" onclick="decide('+it.id+',\\'approved\\')">했음</button><button class="b b-no" onclick="decide('+it.id+',\\'denied\\')">거절</button></div>'}
  else if(it.kind==='approval'){acts='<div class="acts"><input id="n'+it.id+'" placeholder="코멘트 (선택) — 결정과 함께 에이전트에게 전달"><button class="b b-ok" onclick="decide('+it.id+',\\'approved\\')">승인</button><button class="b b-no" onclick="decide('+it.id+',\\'denied\\')">거절</button></div>'}
  else{acts='<div class="acts"><input id="n'+it.id+'" placeholder="지시/코멘트 (선택)"><button class="b b-seen" onclick="decide('+it.id+',\\'seen\\')">확인</button><button class="b b-ok" onclick="decide('+it.id+',\\'approved\\')">진행 지시</button></div>'}
  return '<div class="card '+it.kind+'"><div class="row1"><span class="agent">'+esc(it.agent)+'</span><span class="kind '+it.kind+'">'+({approval:'승인요청',blocked:'막힘',info:'정보',todo:'내 할 일'})[it.kind]+'</span><span class="when">'+ago(it.created_at)+'</span></div><div class="title">'+esc(it.title)+'</div>'+(it.body?'<div class="body">'+esc(it.body)+'</div>':'')+acts+'</div>';
}
function histCard(it){
  return '<div class="card"><div class="row1"><span class="agent">'+esc(it.agent)+'</span><span class="st '+it.status+'">'+(it.kind==='todo'?{approved:'했음',denied:'거절',seen:'확인'}:{approved:'승인',denied:'거절',seen:'확인'})[it.status]+'</span><span class="title">'+esc(it.title)+'</span><span class="when">'+ago(it.decided_at||it.created_at)+'</span><button class="b b-undo" onclick="undo('+it.id+')">번복</button></div>'+(it.note?'<div class="note">└ '+esc(it.note)+'</div>':'')+'</div>';
}
function editing(){
  var a=document.activeElement;
  if(a&&(a.tagName==='INPUT'||a.tagName==='TEXTAREA'||a.tagName==='SELECT'))return true;
  var els=document.querySelectorAll('#l-appr input,#l-blk input,#l-info input,#l-todo input');
  for(var i=0;i<els.length;i++){if(els[i].value)return true}
  return false;
}
async function load(force){
  if(!force&&editing())return; // 입력 중엔 새로고침 건너뜀 — 쓰던 글 보호
  try{
    var r=await fetch('/api/items?limit=80');var d=await r.json();var items=d.items||[];
    var pend=items.filter(function(i){return i.status==='pending'});
    var done=items.filter(function(i){return i.status!=='pending'}).slice(0,15);
    var groups={approval:[],blocked:[],info:[],todo:[]};
    pend.forEach(function(i){(groups[i.kind]||groups.info).push(i)});
    [['todo','todo'],['appr','approval'],['blk','blocked'],['info','info']].forEach(function(g){
      var el=document.getElementById('l-'+g[0]);var arr=groups[g[1]];
      document.getElementById('c-'+g[0]).textContent=arr.length;
      el.innerHTML=arr.length?arr.map(pendCard).join(''):'<div class="empty">비어있음</div>';
    });
    document.getElementById('l-hist').innerHTML=done.length?done.map(histCard).join(''):'<div class="empty">아직 없음</div>';
  }catch(e){document.getElementById('live').textContent='● 연결 끊김';document.getElementById('live').style.color='#f87171'}
}
async function decide(id,decision){
  var note=(document.getElementById('n'+id)||{}).value||'';
  var r=await fetch('/api/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,decision:decision,note:note})});
  var d=await r.json();
  toast(d.ok?(d.pushed?'결정 전달 완료 (pane 주입됨)':'기록됨 — pane 주입 실패, 브릿지 확인'):'실패: '+(d.error||''));
  load(true);
}
async function undo(id){
  var note=prompt('번복 사유 (선택) — 에이전트에게 전달돼요','')||'';
  var r=await fetch('/api/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,decision:'pending',note:note})});
  var d=await r.json();
  toast(d.ok?'번복 완료 — 대기열로 복귀'+(d.pushed?' (에이전트에게 알림)':''):'실패: '+(d.error||''));
  load(true);
}
async function bcast(){
  toast('전송 중...');
  var r=await fetch('/api/broadcast',{method:'POST'});
  var d=await r.json();
  toast(d.ok?('최신화 요청 전송 — '+d.sent+'명 도달'+(d.failed&&d.failed.length?' / 실패: '+d.failed.join(','):'')):'실패');
}
async function trig(){
  var agent=document.getElementById('t-agent').value;var msg=document.getElementById('t-msg').value.trim();
  if(!msg){toast('메시지를 입력해줘');return}
  var r=await fetch('/api/trigger',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agent:agent,message:msg})});
  var d=await r.json();
  toast(d.ok?'트리거 전송 완료 → '+agent:'전송 실패 — 브릿지 확인');
  if(d.ok)document.getElementById('t-msg').value='';
}
// ── 항해 탭 ──
var STAGES=['설계','개발','운영','학습','개선'];
var STAGE_ICON={'설계':'📐','개발':'🔨','운영':'⚙️','학습':'📚','개선':'🔁'};
function showTab(t){
  ['nav','ops','prd','arc'].forEach(function(k){
    document.getElementById('view-'+k).style.display=t===k?'':'none';
    document.getElementById('tab-'+k).classList.toggle('on',t===k);
  });
  if(t==='nav')loadProj();
  if(t==='prd'||t==='arc')loadDocs();
  localStorage.setItem('ops_tab',t);
}
var OPEN={};
function togglePC(id){OPEN[id]=!OPEN[id];var el=document.getElementById('pc'+id);if(el)el.classList.toggle('open',!!OPEN[id])}
function projCard(pr){
  var idx=STAGES.indexOf(pr.stage);
  var route='<div class="route">';
  STAGES.forEach(function(st,i){
    if(i>0)route+='<div class="rline'+(i<=idx?' done':'')+'"></div>';
    var cls=i<idx?'done':i===idx?'cur':'';
    route+='<div class="rstep"><div class="rdot '+cls+'"></div><div class="rlabel'+(i===idx?' cur':'')+'">'+st+'</div></div>';
  });
  route+='</div>';
  var days=Math.floor((Date.now()-new Date((pr.updated_at||'')+'Z').getTime())/86400000);
  var stale=(days>=7&&!pr.focus)?'<span class="stale">'+days+'일 정지</span>':'';
  var sel='<select onchange="upProj('+pr.id+',{stage:this.value})">'+STAGES.map(function(s){return '<option'+(s===pr.stage?' selected':'')+'>'+s+'</option>'}).join('')+'</select>';
  var nextv=pr.next
    ?'<div class="pnextv">다음 → '+esc(pr.next)+'</div>'
    :'<div class="pnextv dim" onclick="togglePC('+pr.id+')">다음 마일스톤 미정 — 탭해서 입력</div>';
  return '<div class="pcard'+(pr.focus?' focus':'')+(OPEN[pr.id]?' open':'')+'" id="pc'+pr.id+'">'
    +'<div class="phead" onclick="togglePC('+pr.id+')">'
    +(pr.focus?'<span class="fstar">⭐</span>':'')
    +'<span class="pname">'+esc(pr.name)+'</span>'
    +(pr.owner?'<span class="pown">'+esc(pr.owner)+'</span>':'')
    +stale+'<span class="chev">▾</span></div>'
    +(pr.goal?'<div class="pgoal">'+esc(pr.goal)+'</div>':'')
    +route+nextv
    +'<div class="pedit">'+sel
    +'<input class="pnexti" value="'+esc(pr.next)+'" placeholder="다음 마일스톤 한 줄" onchange="upProj('+pr.id+',{next:this.value})">'
    +'<button class="bfoc'+(pr.focus?' on':'')+'" onclick="upProj('+pr.id+',{focus:'+(pr.focus?0:1)+'})">'+(pr.focus?'⭐ 출고 해제':'⭐ 이번 주 출고')+'</button>'
    +'<button class="pdel" onclick="if(confirm(\\'삭제?\\'))delProj('+pr.id+')">✕</button>'
    +'</div></div>';
}
async function loadProj(){
  var r=await fetch('/api/projects');var d=await r.json();var prs=d.projects||[];
  var foc=prs.filter(function(p){return p.focus});
  var rest=prs.filter(function(p){return !p.focus}).sort(function(a,b){return STAGES.indexOf(b.stage)-STAGES.indexOf(a.stage)});
  var html='';
  if(foc.length)html+='<div class="stage-h">⭐ 이번 주 출고 <span class="bar"></span></div>'+foc.map(projCard).join('');
  else html+='<div class="stage-h">⭐ 이번 주 출고 <span class="bar"></span></div><div class="empty">미지정 — 카드 펼쳐서 "⭐ 이번 주 출고"를 눌러 1~2개만 골라줘. 나머지는 손 안 대도 되는 바다.</div>';
  if(rest.length)html+='<div class="stage-h">🗺 전체 항로 <span class="bar"></span></div>'+rest.map(projCard).join('');
  document.getElementById('l-proj').innerHTML=html||'<div class="empty">프로젝트 없음 — 아래에서 추가</div>';
}
// ── PRD실·아카이브 ──
var PROJS=[];
function driftBadge(d){
  if(!d.project_updated_at)return'';
  var drift=(new Date(d.project_updated_at+'Z')-new Date(d.synced_at+'Z'))/86400000;
  if(drift<=0)return'<span class="sync-ok">✓ 동기화됨</span>';
  return'<span class="stale">⚠️ 드리프트 '+(drift<1?'1일 미만':Math.floor(drift)+'일')+'</span>';
}
function docCard(d){
  var link=/^https?:/.test(d.url)?'<a class="durl" href="'+esc(d.url)+'" target="_blank">'+esc(d.url)+'</a>':(d.url?'<span class="durl">'+esc(d.url)+'</span>':'');
  var acts=d.status==='active'
    ?'<button class="bfoc" onclick="docAct('+d.id+',\\'sync\\')">✓ 동기화 확인</button><button class="bfoc" onclick="docAct('+d.id+',\\'archive\\')">🗄 보관</button>'
    :'<button class="bfoc" onclick="docAct('+d.id+',\\'restore\\')">복원</button><button class="pdel" onclick="if(confirm(\\'완전 삭제?\\'))docAct('+d.id+',\\'delete\\')">✕</button>';
  return '<div class="pcard"><div class="phead" style="cursor:default">'
    +'<span class="pname">'+esc(d.title)+'</span>'
    +(d.project_name?'<span class="pown">'+esc(d.project_name)+'</span>':'')
    +(d.status==='active'?driftBadge(d):'')
    +'</div>'+(link?'<div class="pgoal">'+link+'</div>':'')
    +(d.note?'<div class="pgoal">'+esc(d.note)+'</div>':'')
    +'<div class="pgoal" style="margin-top:5px">마지막 동기화 '+ago(d.synced_at)+(d.project_updated_at?' · 구현 마지막 변동 '+ago(d.project_updated_at):'')+'</div>'
    +'<div class="pedit" style="display:flex">'+acts+'</div></div>';
}
async function loadDocs(){
  var r=await fetch('/api/docs');var d=await r.json();var docs=d.docs||[];
  var act=docs.filter(function(x){return x.status==='active'});
  var arc=docs.filter(function(x){return x.status!=='active'});
  document.getElementById('l-prd').innerHTML=act.length?act.map(docCard).join(''):'<div class="empty">등록된 PRD 없음 — 아래에서 등록 (에이전트도 API로 등록 가능)</div>';
  document.getElementById('l-arc').innerHTML=arc.length?arc.map(docCard).join(''):'<div class="empty">보관함 비어있음</div>';
  if(!PROJS.length){
    var pr=await fetch('/api/projects');var pd=await pr.json();PROJS=pd.projects||[];
    document.getElementById('d-proj').innerHTML='<option value="">프로젝트 연결 안 함</option>'+PROJS.map(function(p){return '<option value="'+p.id+'">'+esc(p.name)+'</option>'}).join('');
  }
}
async function addDoc(){
  var title=document.getElementById('d-title').value.trim();
  if(!title){toast('제목을 입력해줘');return}
  await fetch('/api/doc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:title,url:document.getElementById('d-url').value.trim(),project_id:document.getElementById('d-proj').value||null})});
  document.getElementById('d-title').value='';document.getElementById('d-url').value='';
  toast('등록됨');loadDocs();
}
async function docAct(id,action){
  await fetch('/api/doc-act',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,action:action})});
  toast({sync:'동기화 시각 갱신',archive:'보관됨',restore:'복원됨',delete:'삭제됨'}[action]);loadDocs();
}
async function upProj(id,patch){
  patch.id=id;
  await fetch('/api/project',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
  toast('저장됨');loadProj();
}
async function delProj(id){
  await fetch('/api/project-del',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id})});
  loadProj();
}
async function addProj(){
  var name=document.getElementById('p-name').value.trim();
  var goal=document.getElementById('p-goal').value.trim();
  if(!name){toast('이름을 입력해줘');return}
  await fetch('/api/project',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name,goal:goal})});
  document.getElementById('p-name').value='';document.getElementById('p-goal').value='';
  toast('추가됨');loadProj();
}
load();setInterval(load,10000);
var savedTab=localStorage.getItem('ops_tab');
if(savedTab&&savedTab!=='ops')showTab(savedTab);
</script></body></html>`;
