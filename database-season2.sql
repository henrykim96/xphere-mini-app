-- ============================================================
--  시즌2 DB 작업 (2026-12-04 작성)
-- ------------------------------------------------------------
--  Supabase → SQL Editor 에서 STEP 순서대로 '하나씩' 실행하세요. (전체를 한 번에 Run 하지 말 것)
--  STEP 1·2 는 시즌2 반영 직전에, STEP 3(초기화)은 STEP 2 결과 확인 후 오픈 전에, STEP 4·5(미스터리박스)는 반영할 때 함께.
-- ============================================================


-- ============================================================
--  STEP 1) 시즌 설정 표 만들기 — ★ 서버 코드(dynamic-handler) 배포 '전에' 실행
-- ------------------------------------------------------------
--  서버가 이 표에서 시즌 시작·마감·추첨 기준 점수를 읽음.
--  ★ 마감 연장: Table Editor → app_config → season_end 의 value 만 고치면 끝 (1분 안에 앱에 반영)
--    날짜 형식은 꼭 '2027-03-10T23:59:59Z' 처럼 (끝의 Z = UTC 기준)
-- ============================================================
create table if not exists app_config (
  key   text primary key,   -- 설정 이름
  value text not null       -- 설정 값 (글자로 저장, 서버가 날짜·숫자로 바꿔 읽음)
);
alter table app_config enable row level security;   -- 정책 없음 = 앱(브라우저)은 못 읽고 서버만 읽음

--  ★ 시작일은 미정이라 'TBA' 로 둠 → 자동으로 열리지 않고 앱에 "Coming soon" 표시.
--    시즌을 열 때: Table Editor → app_config → season_start 의 value 를 날짜로 변경
--      예) '2026-12-10T00:00:00Z' (UTC 12/10 00:00 = 한국 12/10 09:00 에 열림)
--      지금 바로 열려면 현재보다 이전 시각을 넣으면 됨
insert into app_config (key, value) values
  ('season_start',      'TBA'),                    -- 시즌2 시작일 (미정)
  ('season_end',        '2027-03-10T23:59:59Z'),   -- 시즌2 마감 (UTC 3/10 23:59 = 한국 3/11 08:59). 연장하려면 이 값만 수정
  ('raffle_min_points', '500')                     -- 추첨 자격 기준 점수
on conflict (key) do nothing;                        -- 이미 있으면 건드리지 않음 (여러 번 실행해도 안전)

-- 확인: 3줄이 나오면 정상
select * from app_config;


-- ============================================================
--  STEP 2) 시즌1 기록 백업 — 초기화(STEP 3) 전에 반드시
-- ------------------------------------------------------------
--  시즌1 최종 상태를 별도 표로 복사. 지급 근거·문의 대응용. 원본은 건드리지 않음.
--  ★ 이미 season1_snapshot 을 만들어 두셨으면 그 표는 그대로 두고 넘어갑니다 (if not exists)
-- ============================================================
create table if not exists season1_snapshot as
select telegram_id, name, points, streak, wallet, x_handle, x_repost_status,
       referrals, referred_by, referral_paid, onboarded, created_at, registered_at,
       now() as snapshot_at                                  -- 백업한 시각
from app_users;
alter table season1_snapshot enable row level security;

create table if not exists season1_completions as             -- 시즌1 미션 완료 기록
select * from completions;
alter table season1_completions enable row level security;

-- ※ 포인트 내역(point_log)은 지우지 않고 그대로 둡니다. 시즌2 기록과는 날짜(12/10 이후)로 구분돼요.

-- 확인: 두 숫자가 각각 app_users / completions 의 줄 수와 같으면 백업 성공
select (select count(*) from season1_snapshot)    as snapshot_rows,    (select count(*) from app_users)   as users_rows,
       (select count(*) from season1_completions) as completions_rows, (select count(*) from completions) as completions_now;


-- ============================================================
--  STEP 3) 시즌2 초기화 — ★ 되돌릴 수 없음. STEP 2 확인 후, 시즌2 오픈 전에 실행
-- ------------------------------------------------------------
--  유지: 계정, 이름, X 연동, 온보딩 완료, 지갑, 누가 누구를 초대했는지
--  초기화: 포인트, 연속출석, 마지막 출석일, 추천 보상 횟수, 미션 완료 기록
-- ============================================================
update app_users
set points = 0,              -- 포인트 0점
    streak = 0,              -- 연속출석 0일
    last_checkin = null,     -- 시즌2 첫날 바로 출석 가능하게
    referrals = 0;           -- 추천 보상 횟수 (시즌2에서 다시 최대 20명)

-- 시즌1에 초대된 사람(아직 보상 전)이 시즌2에 미션을 해서 추천인에게 보상이 나가지 않게 '지급 완료'로 막아둠
update app_users set referral_paid = true
where referred_by is not null and (referral_paid is null or referral_paid = false);

delete from completions;     -- 미션 완료 기록 삭제 → Daily·General 미션 다시 가능 (백업은 season1_completions 에 있음)

-- 확인: total_points 가 0 이면 초기화 완료
select sum(points) as total_points, count(*) as users from app_users;


-- ============================================================
--  STEP 4) 주간 미스터리박스 추첨 '함수' 만들기 — 시즌2 반영할 때 1번 실행 (2026-12-08)
-- ------------------------------------------------------------
--  대상 : 지난주(월 00:00 ~ 다음 월 00:00, UTC) 7일 모두 출석한 유저
--  상품 : 1등(대박) +300점 1명 · +100점 10명 · +30점 50명  → 포인트로 지급 (XP 아님)
--  함수가 하는 일 : 무작위 추첨 → 포인트 지급 → 포인트 내역(History)에 'Mystery Box' 기록 → 당첨자 명단 돌려줌
--  ★ 같은 주에 두 번 실행돼도 중복 지급 안 됨 (이번 주에 이미 지급했으면 아무것도 안 함)
--  ★ 시즌 시작 전·마감 후에는 출석 기록이 없어 대상자가 0명 → 자동으로 아무 일도 안 함
--  ★ 당첨자 공지는 하지 않음. 당첨자는 앱을 열면 축하 팝업 + History 에서 확인
-- ============================================================
create or replace function public.run_mystery_box()
returns table (name text, x_handle text, prize integer, telegram_id bigint)
language sql
as $$
  with week as (                                                 -- 지난주 기간 (UTC)
    select date_trunc('week', now(), 'UTC') - interval '7 days' as s,
           date_trunc('week', now(), 'UTC')                     as e
  ),
  eligible as (                                                  -- 지난주 7일 모두 출석 (출석은 하루 1번이라 7번 = 매일)
    select l.telegram_id
    from point_log l, week w
    where l.kind = 'checkin' and l.created_at >= w.s and l.created_at < w.e
    group by l.telegram_id
    having count(*) >= 7
  ),
  drawn as (                                                     -- 무작위 순서 매기기
    select e.telegram_id, row_number() over (order by random()) as rn from eligible e
  ),
  prize_list as (                                                -- 순서대로 상품 배정 (1등 1명, 다음 10명, 다음 50명)
    select d.telegram_id, case when d.rn = 1 then 300 when d.rn <= 11 then 100 else 30 end as pts
    from drawn d
    where d.rn <= 61
      and not exists (select 1 from point_log pl, week w where pl.kind = 'mystery' and pl.created_at >= w.e)   -- 이번 주 이미 지급했으면 중단
  ),
  upd as (                                                       -- 포인트 지급
    update app_users u set points = u.points + p.pts
    from prize_list p where u.telegram_id = p.telegram_id
    returning u.telegram_id, p.pts
  ),
  ins as (                                                       -- 포인트 내역 기록 (앱 History 에 'Mystery Box' 로 보임)
    insert into point_log (telegram_id, kind, points, note)
    select upd.telegram_id, 'mystery', upd.pts, 'Weekly Mystery Box 🎁' from upd
    returning point_log.telegram_id, point_log.points
  )
  select a.name, a.x_handle, i.points, a.telegram_id             -- 당첨자 명단 (상품 큰 순)
  from ins i join app_users a on a.telegram_id = i.telegram_id
  order by i.points desc;
$$;

-- ★ 보안: 앱(브라우저)에서 이 함수를 못 부르게 막음 (DB 관리자·예약 작업만 실행 가능)
revoke execute on function public.run_mystery_box() from public, anon, authenticated;

-- (수동으로 돌리고 싶을 때) 아래 한 줄 실행 → 당첨자 명단이 나옴
-- select * from public.run_mystery_box();


-- ============================================================
--  STEP 5) 매주 자동 추첨 예약 — 시즌2 반영할 때 1번 실행 (2026-12-08)
-- ------------------------------------------------------------
--  매주 월요일 00:05 UTC (한국 월요일 오전 9:05) 에 STEP 4 함수를 자동 실행
--  ★ 실행 전 확인: Supabase → Integrations(또는 Database → Extensions) 에서 'pg_cron' 이 켜져 있어야 함
--    (아래 첫 줄이 켜 주지만, 권한 오류가 나면 대시보드에서 켜고 다시 실행)
--  ★ 실행 기록: Supabase → Integrations → Cron → Jobs 에서 'weekly-mystery-box' 확인 가능
-- ============================================================
create extension if not exists pg_cron with schema pg_catalog;   -- 예약 기능(pg_cron) 켜기 (이미 켜져 있으면 그냥 넘어감)

select cron.schedule(
  'weekly-mystery-box',              -- 예약 이름
  '5 0 * * 1',                       -- 분 시 일 월 요일 → 매주 월요일 00:05 (UTC)
  $$select public.run_mystery_box()$$
);

-- (시즌 종료 후 자동 추첨을 끄고 싶을 때) 아래 한 줄 실행
-- select cron.unschedule('weekly-mystery-box');
