-- ============================================================
--  설치용 DB 전체 스크립트 (새 Supabase 프로젝트에 한 번에 설치할 때 사용)
-- ------------------------------------------------------------
--  ★ 새 Supabase 프로젝트의 SQL Editor 에 이 파일 전체를 붙여넣고 Run (딱 1번)
--  ★ 이 파일 하나면 충분합니다. database.sql / database-lockdown.sql 은 Xphere 가 운영하며 단계별로 쌓인 기록이라
--    새로 설치할 때는 실행하지 마세요 (열이 빠져 있거나 오류가 납니다).
--
--  만들어지는 것
--   app_users   유저 정보 (포인트·출석·지갑·X 연동·초대)
--   completions 미션 완료 기록
--   missions    미션 목록 (Table Editor 에서 직접 수정)
--   point_log   포인트 내역 (앱의 History 탭)
--   x_oauth     X 연동 진행 중 임시 기록
--  보안: 모든 표는 RLS 켜짐 + 정책 없음 = 앱(브라우저)이 직접 못 읽고, 서버 함수(service role)만 읽고 씀.
--        예외로 missions 만 '읽기'를 공개 (미션 목록은 공개 정보)
-- ============================================================

-- 1) 유저
create table if not exists app_users (
  telegram_id     bigint primary key,            -- 텔레그램 유저 고유번호
  name            text,                           -- 표시 이름
  points          integer default 0,              -- 포인트 총합
  streak          integer default 0,              -- 연속 출석 일수
  last_checkin    date,                           -- 마지막 출석일 (UTC 기준)
  discord         text,
  wallet          text,                           -- 에어드랍 받을 EVM 지갑
  agreed          boolean default false,          -- 등록 동의 여부
  onboarded       boolean default false,          -- 온보딩 완료 여부
  registered_at   timestamptz,                    -- 지갑 등록(저장) 시각
  referred_by     bigint,                         -- 나를 초대한 사람
  referrals       integer default 0,              -- 보상이 지급된 초대 수
  referral_paid   boolean default false,          -- 나를 초대한 사람에게 보상이 나갔는지
  x_handle        text,                           -- 연동된 X 계정 (소문자, @ 없음)
  x_user_id       text,                           -- X 계정 고유번호 (핸들이 바뀌어도 그대로 → 1인 1계정 판단)
  x_connected     boolean default false,          -- X 로그인(OAuth)으로 연동했는지
  x_repost_status text,                           -- 'verified' / 'skipped'(API 장애·한도로 통과) / null
  x_check_count   integer default 0,              -- 리포스트 확인 오늘 시도 횟수
  x_check_day     date,                           -- 위 횟수의 날짜
  created_at      timestamptz default now()
);
alter table app_users enable row level security;
-- 1지갑 1계정, 1X핸들 1계정, 1X계정번호 1계정 (DB 가 마지막으로 막아줌)
create unique index if not exists app_users_wallet_uniq  on app_users (lower(wallet)) where wallet is not null;
create unique index if not exists app_users_xhandle_uniq on app_users (x_handle)      where x_handle is not null;
create unique index if not exists app_users_xuserid_uniq on app_users (x_user_id)     where x_user_id is not null;

-- 2) 미션 완료 기록 (유저 + 미션 + 날짜 조합은 하나만 → 중복 완료 불가)
create table if not exists completions (
  telegram_id bigint,
  mission_id  integer,
  day         date,                               -- daily=그날(UTC), general=고정 '2000-01-01'
  created_at  timestamptz default now(),
  primary key (telegram_id, mission_id, day)
);
alter table completions enable row level security;

-- 3) 미션 목록
create table if not exists missions (
  id            serial primary key,
  title         text    not null,
  points        integer not null default 3,
  link          text,                              -- GO 버튼이 여는 주소 (비워도 됨)
  category      text    not null default 'daily',  -- 'daily'(매일 리셋) / 'general'(영구 1회)
  active        boolean not null default true,     -- false 면 숨김 (삭제 대신 이걸 쓰세요)
  sort_order    integer default 0,
  verify_type   text,                              -- 'telegram' 이면 가입 여부를 실제로 확인 (그 외는 검증 없음)
  verify_target text                               -- verify_type='telegram' 일 때 채널/그룹 (예: @your_channel). 봇이 그 채널의 관리자여야 함
);
alter table missions enable row level security;
drop policy if exists "anyone can read" on missions;
create policy "anyone can read" on missions for select using (true);

-- 4) 포인트 내역 (앱 History 탭, 어드민 유저별 내역)
create table if not exists point_log (
  id          bigint generated always as identity primary key,
  telegram_id bigint  not null,
  kind        text    not null,                    -- mission / checkin / referral
  points      integer not null,
  note        text,
  created_at  timestamptz default now()
);
create index if not exists point_log_user_idx on point_log (telegram_id, created_at desc);
alter table point_log enable row level security;

-- 5) X 연동 진행 중 임시 기록 (1회용 state + PKCE 검증값)
create table if not exists x_oauth (
  state       text primary key,
  telegram_id bigint not null,
  verifier    text   not null,
  created_at  timestamptz default now()
);
alter table x_oauth enable row level security;

-- 6) 예시 미션 (설치 후 Table Editor 에서 제목·링크·점수를 자기 커뮤니티에 맞게 수정하세요)
insert into missions (title, points, link, category, sort_order) values
  ('Comment on Our Post', 3, null, 'daily', 1),
  ('Like Our Post',       3, null, 'daily', 2),
  ('Retweet Our Post',    3, null, 'daily', 3),
  ('Join Our Telegram',   5, null, 'general', 1),
  ('Follow Us on X',      5, null, 'general', 2),
  ('Visit Our Website',   3, null, 'general', 3),
  ('Connect Your Wallet', 10, null, 'general', 4);
