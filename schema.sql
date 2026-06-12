CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'info',        -- approval | blocked | info
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | denied | seen
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);

-- 항해 탭: 프로젝트 파이프라인 (설계→개발→운영→학습→개선)
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT '설계',   -- 설계 | 개발 | 운영 | 학습 | 개선
  goal TEXT DEFAULT '',                 -- 이 프로젝트가 건너려는 바다 (한 줄)
  next TEXT DEFAULT '',                 -- 다음 마일스톤 한 줄
  owner TEXT DEFAULT '',                -- 담당 에이전트
  focus INTEGER DEFAULT 0,                -- ⭐ 이번 주 출고
  sort INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS triggers_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  message TEXT NOT NULL,
  ok INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

-- 1회용 로그인 링크 (모바일 입장용)
CREATE TABLE IF NOT EXISTS login_tokens (
  token TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  used INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

-- v2 추가 컬럼 (기존 DB에 적용 시)
-- ALTER TABLE projects ADD COLUMN focus INTEGER DEFAULT 0;

-- PRD실·아카이브: 설계도 레지스트리 (드리프트 추적)
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER,
  title TEXT NOT NULL,
  url TEXT DEFAULT '',
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',  -- active | archived
  synced_at TEXT DEFAULT (datetime('now')),
  created_at TEXT DEFAULT (datetime('now'))
);
