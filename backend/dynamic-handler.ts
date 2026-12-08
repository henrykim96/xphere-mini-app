// ============================================================
//  dynamic-handler — 미션·초대·출석·등록 + initData 보안검증
// ------------------------------------------------------------
//  모든 '쓰기'는 이 함수를 거침. body.action / mission_id / referrer_id 로 분기.
//  ★ initData 검증으로 '진짜 유저'만 처리. (개발용 우회: 런칭 전 제거)
// ============================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const REFERRAL_ENABLED = true;  // ★ 초대(레퍼럴) 기능 스위치. 끄려면 false (index.html의 REFERRAL_ENABLED도 같이)
const REFERRAL_POINTS = 5;       // 초대 1명당 추천인 보상 (2026-10-29: 10 → 5. 미션 점수가 순위를 좌우하도록)
const REFERRAL_MIN_MISSIONS = 3; // 피초대자가 온보딩 + 미션 이 개수 이상 완료해야 추천인 보상 (부계정 어뷰징 방지)
const REFERRAL_MAX_PAID = 20;    // 한 사람이 보상받을 수 있는 최대 초대 수 (2026-10-29: 50 → 20, 최대 100점)
const CHECKIN_POINTS = 2;

// ============================================================
//  시즌 기간 (2026-12-04 시즌2용으로 추가)
// ------------------------------------------------------------
//  ★ 시즌 시작·마감·추첨 기준점수는 코드가 아니라 DB 표 app_config 에서 읽음.
//    → 마감 연장은 Supabase Table Editor 에서 app_config 의 season_end 값만 바꾸면 끝 (코드 수정·재배포 없음)
//  ★ 표가 없거나 값이 이상하면 아래 기본값을 씀
//  ★ 시즌 전(시작 전)·후(마감 후)에는 출석·미션·초대 보상으로 포인트가 안 쌓임. 지갑 등록은 마감 전까지 언제든 가능
// ============================================================
//  ★ 시작일 미정(2026-12-04 결정): season_start 가 'TBA'(또는 비어 있음)이면 시즌이 '시작 전'으로 계속 대기 → 자동으로 열리지 않음.
//    열 때: app_config 의 season_start 를 실제 날짜로 바꾸면 그 시각부터 시작 (지금 바로 열려면 현재보다 이전 시각을 넣으면 됨)
const SEASON_DEFAULT = { start: null, end: "2027-03-10T23:59:59Z", raffle_min: 500 }; // start: null = 미정(TBA)
let seasonCache = { t: 0, v: null }; // 60초 동안 기억 (요청마다 DB 를 읽지 않게). 그래서 값을 바꾸면 최대 1분 뒤 반영
async function getSeason(db) {
  if (seasonCache.v && Date.now() - seasonCache.t < 60000) return seasonCache.v;
  const v = { ...SEASON_DEFAULT };
  try {
    const { data } = await db.from("app_config").select("key, value");
    (data || []).forEach((r) => {
      if (r.key === "season_start" && !isNaN(Date.parse(r.value))) v.start = r.value;
      if (r.key === "season_end" && !isNaN(Date.parse(r.value))) v.end = r.value;
      if (r.key === "raffle_min_points" && Number(r.value) > 0) v.raffle_min = Number(r.value);
    });
  } catch (e) { console.log("app_config read error", String(e)); }
  v.startMs = v.start ? Date.parse(v.start) : Infinity; // 미정이면 '무한히 먼 미래' = 계속 시작 전
  v.endMs = Date.parse(v.end);
  seasonCache = { t: Date.now(), v };
  return v;
}
// 지금 시즌 상태: not_started(시작 전) / live(진행 중) / ended(마감)
function seasonState(s) {
  const now = Date.now();
  if (now < s.startMs) return "not_started";
  if (now > s.endMs) return "ended";
  return "live";
}
// 화면에 보낼 시즌 정보 (load_user·어드민 응답에 같이 넣음)
function seasonInfo(s) { return { start: s.start, end: s.end, raffle_min: s.raffle_min, state: seasonState(s) }; }

// ============================================================
//  출석 럭키박스 (시즌2) — 출석할 때마다 기본 점수 + 랜덤 보너스
//  ★ 랜덤은 반드시 서버가 뽑음 (화면이 정하면 조작 가능). 확률(p)의 합은 100
//  평균 보너스 ≈ +3 → 출석 1회 평균 약 5점
// ============================================================
const LUCKY_TABLE = [
  { p: 40, pts: 1 },   // 40%
  { p: 30, pts: 2 },   // 30%
  { p: 19, pts: 3 },   // 19%
  { p: 10, pts: 10 },  // 10%
  { p: 1,  pts: 50 },  // 1%  (잭팟)
];
function rollLucky() {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] % 100; // 0~99 중 하나 (암호학적 난수)
  let acc = 0;
  for (const t of LUCKY_TABLE) { acc += t.p; if (r < acc) return t.pts; }
  return LUCKY_TABLE[0].pts;
}
// ★ 데일리 리셋 기준 = UTC 자정 (2026-10-23 서울→UTC로 변경)
function utcToday() { return new Date().toISOString().slice(0, 10); }
function utcYesterday() {
  const d = new Date(utcToday() + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// 어드민 순위 결과 잠깐 보관(60초). 2만 명 규모에서 어드민 새로고침을 연타해도 DB 를 매번 전부 읽지 않게 함.
// (함수 실행 환경 하나 안에서만 유지되므로 정확히 60초는 아님. 'Refresh' 버튼은 force 로 무시하고 새로 읽음)
let adminCache = { t: 0, users: [] };
async function hmac(keyBytes, msg) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
async function verifyInitData(initData) {
  const token = Deno.env.get("BOT_TOKEN");
  if (!token || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const pairs = [];
  for (const [k, v] of params.entries()) pairs.push(k + "=" + v);
  pairs.sort();
  const secretKey = await hmac(new TextEncoder().encode("WebAppData"), token);
  const computed = await hmac(secretKey, pairs.join("\n"));
  const computedHex = [...computed].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (computedHex !== hash) return null;
  try { return JSON.parse(params.get("user")); } catch (e) { return null; }
}
async function resolveUserId(body) {
  if (body.initData) {
    const u = await verifyInitData(body.initData);
    if (!u || !u.id) return { error: "unauthorized" };
    return { id: Number(u.id), name: u.first_name || "User" }; // 이름도 같이 (표시용 최신화)
  }
  return { error: "no_user" }; // initData 서명 없으면 무조건 거부 (우회 없음)
}
// 포인트 내역 한 줄 기록 (point_log). ★ 기록이 실패해도 포인트 지급은 절대 막지 않음 (실패는 로그만 남기고 무시)
async function logPoints(db, telegram_id, kind, points, note) {
  try {
    const { error } = await db.from("point_log").insert({ telegram_id, kind, points, note });
    if (error) console.log("point_log fail", error.message);
  } catch (e) { console.log("point_log error", String(e)); }
}
// 초대 보상 지급 시도. 조건을 다 채웠을 때 '딱 한 번'만 추천인에게 보상.
//  조건: ① 초대받고 온 유저 ② 온보딩 완료 ③ 미션 REFERRAL_MIN_MISSIONS개 이상 완료 ④ 아직 보상 안 나감
async function tryPayReferral(db, telegram_id) {
  if (!REFERRAL_ENABLED) return;
  if (seasonState(await getSeason(db)) !== "live") return; // 시즌 기간이 아니면 보상 보류 (지급완료 표시도 안 함 → 시즌 중 조건 충족 시 지급)
  const { data: me } = await db.from("app_users").select("referred_by, onboarded, referral_paid, name").eq("telegram_id", telegram_id).maybeSingle();
  if (!me || !me.referred_by || me.referral_paid || !me.onboarded) return;
  const { count } = await db.from("completions").select("mission_id", { count: "exact", head: true }).eq("telegram_id", telegram_id);
  if ((count || 0) < REFERRAL_MIN_MISSIONS) return;
  // 동시요청 방어: '아직 안 받은 행'만 지급완료로 바꾸는 조건부 UPDATE → 한 요청만 통과
  const { data: claimed } = await db.from("app_users").update({ referral_paid: true })
    .eq("telegram_id", telegram_id).or("referral_paid.is.null,referral_paid.eq.false").select("telegram_id");
  if (!claimed || claimed.length === 0) return;
  const { data: ref } = await db.from("app_users").select("points, referrals").eq("telegram_id", me.referred_by).maybeSingle();
  if (!ref || (ref.referrals || 0) >= REFERRAL_MAX_PAID) return; // 추천인 없음 or 상한 도달
  await db.from("app_users").update({ points: (ref.points || 0) + REFERRAL_POINTS, referrals: (ref.referrals || 0) + 1 }).eq("telegram_id", me.referred_by);
  await logPoints(db, me.referred_by, "referral", REFERRAL_POINTS, "Friend joined: " + (me.name || "Friend")); // 내역 기록 (추천인 쪽)
}
async function isTelegramMember(channel, userId) {
  const token = Deno.env.get("BOT_TOKEN");
  if (!token) return false;
  const url = `https://api.telegram.org/bot${token}/getChatMember?chat_id=${encodeURIComponent(channel)}&user_id=${userId}`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    const status = data && data.result ? data.result.status : null;
    return ["creator", "administrator", "member", "restricted"].includes(status);
  } catch (e) { return false; }
}

// ============================================================
//  X(트위터) 리포스트 검증 — X API
//  ★ Supabase Secrets 에 X_BEARER_TOKEN 과 X_CAMPAIGN_TWEET_ID(홍보 트윗 번호)가 둘 다 있을 때만 켜짐.
//    없으면 verify_repost 는 "disabled" 를 돌려주고, 화면은 기존 40초 연출로 동작.
//  방식: 입력한 핸들 → 계정 번호 조회 → 그 계정의 최근 게시물 5개에서 홍보 트윗 리포스트 찾기
//  비용 상한: 한 유저가 하루 X_MAX_CHECKS_PER_DAY 번까지만 API를 호출 (호출 1번 = 대략 $0.035~0.06)
// ============================================================
const X_MAX_CHECKS_PER_DAY = 3;
// ★ X 연동(OAuth 로그인): Secrets 에 X_CLIENT_ID + X_CLIENT_SECRET 이 둘 다 있을 때만 켜짐. 켜지면 핸들 직접 입력은 무시되고 '연동된 계정'만 인정.
//   콜백은 별도 함수 x-callback (backend/x-callback.ts) 이 처리. 없으면 기존 핸들 입력 방식으로 동작.
function oauthOn() { return !!(Deno.env.get("X_CLIENT_ID") && Deno.env.get("X_CLIENT_SECRET")); }
function b64url(bytes) { return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function normalizeX(v) {
  const x = String(v || "").trim().replace(/^@+/, "").toLowerCase();
  return { x, ok: !x || /^[a-z0-9_]{1,15}$/.test(x) };
}
async function xGet(path, token) {
  const res = await fetch("https://api.x.com/2" + path, { headers: { Authorization: "Bearer " + token } });
  let body = null;
  try { body = await res.json(); } catch (e) {}
  return { status: res.status, body };
}
// 결과 state: found(리포스트+댓글 확인) | not_found(못 찾음, missing 에 빠진 것) | no_account(계정 없음) | error(API 장애·크레딧 소진·호출 한도)
// ★ 2026-12-07 시즌2: 리포스트에 더해 '댓글(답글)'도 확인. 같은 API 호출 결과(최근 게시물 5개)에서 함께 찾으므로 X API 비용은 그대로
//   - 리포스트 : referenced_tweets 의 type 'retweeted' 이고 대상이 홍보 트윗
//   - 댓글     : type 'replied_to'(답글) 또는 'quoted'(인용) 이고 대상이 홍보 트윗
//   - REQUIRE_REPLY = false 로 바꾸면 예전처럼 리포스트만 확인
const REQUIRE_REPLY = true;
async function checkRepost(token, tweetId, username, knownUserId) {
  let userId = knownUserId ? String(knownUserId) : null; // X 연동(OAuth)으로 계정 번호를 이미 알면 조회 생략 (호출 1건 절약)
  if (!userId) {
    const u = await xGet("/users/by/username/" + encodeURIComponent(username), token);
    if (u.status !== 200) return { state: "error" };
    if (!u.body || !u.body.data) return { state: "no_account" };
    userId = String(u.body.data.id);
  }
  const t =await xGet("/users/" + userId + "/tweets?max_results=5&tweet.fields=referenced_tweets", token);
  if (t.status !== 200) return { state: "error", userId };
  const list = (t.body && t.body.data) || [];
  const refs = (type) => list.some((p) => (p.referenced_tweets || []).some((r) => type.includes(r.type) && String(r.id) === String(tweetId)));
  const reposted = refs(["retweeted"]);
  const replied = !REQUIRE_REPLY || refs(["replied_to", "quoted"]);
  const missing = [];
  if (!reposted) missing.push("repost");
  if (!replied) missing.push("reply");
  return { state: missing.length ? "not_found" : "found", missing, userId };
}

// ============================================================
//  인용 리트윗 미션 검증 (2026-12-08) — General 탭의 'quote:' 미션만
//  그 유저의 최근 게시물 5개에서 대상 트윗을 인용(quoted)한 글이 있는지 확인. 호출 1번(계정 번호를 모르면 2번)
//  결과 state: found | not_found | no_account | error(API 장애·크레딧 소진·지출 한도 → 화면에선 통과 처리)
// ============================================================
async function checkQuote(token, tweetId, username, knownUserId) {
  let userId = knownUserId ? String(knownUserId) : null;
  if (!userId) {                                   // X 로그인 연동 전(시즌1 초기)에 핸들만 입력한 유저 → 핸들로 계정 번호 조회
    if (!username) return { state: "no_account" };
    const u = await xGet("/users/by/username/" + encodeURIComponent(username), token);
    if (u.status !== 200) return { state: "error" };
    if (!u.body || !u.body.data) return { state: "no_account" };
    userId = String(u.body.data.id);
  }
  const t = await xGet("/users/" + userId + "/tweets?max_results=5&tweet.fields=referenced_tweets", token);
  if (t.status !== 200) return { state: "error" };
  const list = (t.body && t.body.data) || [];
  const hit = list.some((p) => (p.referenced_tweets || []).some((r) => r.type === "quoted" && String(r.id) === String(tweetId)));
  return { state: hit ? "found" : "not_found" };
}

Deno.serve(async (req) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey" };
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

  try {
    const body = await req.json();
    const { action, mission_id, referrer_id } = body;

    // ===== 관리자 리더보드 (팀 비밀번호를 서버가 검증) =====
    if (action === "admin_leaderboard") {
      const pw = Deno.env.get("ADMIN_PASSWORD");
      if (!pw || body.password !== pw) return json({ ok: false, reason: "unauthorized" }, 401);
      const dbA = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
      const seasonA = seasonInfo(await getSeason(dbA)); // 어드민의 '추첨 자격' 계산용 (기준 점수)
      if (!body.force && adminCache.users.length && Date.now() - adminCache.t < 60000) return json({ ok: true, users: adminCache.users, at: adminCache.t, cached: true, season: seasonA });
      // ★ Supabase 는 한 번에 최대 1000행만 줌 → 1000명씩 끊어서 끝까지 반복해 전부 가져옴 (정렬이 항상 같아서 페이지가 겹치거나 빠지지 않음)
      const users = [];
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await dbA.from("app_users")
          .select("name, points, referrals, wallet, x_handle, x_repost_status, telegram_id, onboarded, created_at, registered_at")
          // ★ 순위 규칙: 포인트 높은 순 → 동점이면 먼저 가입한 순 → 그래도 같으면 텔레그램 ID 작은 순(항상 같은 순서가 나오게)
          .order("points", { ascending: false })
          .order("created_at", { ascending: true })
          .order("telegram_id", { ascending: true })
          .range(from, from + PAGE - 1);
        if (error) return json({ ok: false, reason: "error", detail: String(error.message || error) }, 500);
        const rows = data || [];
        users.push(...rows);
        if (rows.length < PAGE) break;
      }
      adminCache = { t: Date.now(), users };
      return json({ ok: true, users, at: adminCache.t, season: seasonA });
    }
    // ===== 관리자: 특정 유저의 포인트 내역 (어드민 표에서 행을 눌렀을 때). 같은 팀 비밀번호로 보호 =====
    if (action === "admin_user_log") {
      const pw = Deno.env.get("ADMIN_PASSWORD");
      if (!pw || body.password !== pw) return json({ ok: false, reason: "unauthorized" }, 401);
      const dbL = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
      // ★ 시즌이 시작된 뒤에는 '이번 시즌 내역'만 (2026-12-08). 지난 시즌 기록은 DB 에 그대로 있고 화면에서만 숨김
      const seasonL = await getSeason(dbL);
      let qL = dbL.from("point_log").select("kind, points, note, created_at").eq("telegram_id", Number(body.telegram_id));
      if (seasonState(seasonL) !== "not_started") qL = qL.gte("created_at", seasonL.start);
      const { data } = await qL.order("created_at", { ascending: false }).limit(200);
      return json({ ok: true, list: data || [] });
    }

    const who = await resolveUserId(body); // ★ 서버가 신원 확인
    if (who.error) return json({ ok: false, reason: who.error }, 401);
    const telegram_id = who.id;

    const db = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
    const season = await getSeason(db); // 시즌 기간·추첨 기준 (60초 캐시)
    const sState = seasonState(season);
    // 포인트가 쌓이는 동작(출석·미션)이 시즌 밖이면 돌려줄 응답
    const seasonClosed = () => json({ ok: false, reason: sState === "not_started" ? "season_not_started" : "season_ended", season: seasonInfo(season) });

    // ===== 내 정보 불러오기 (앱 켤 때 호출) =====
    //  DB를 클라이언트가 직접 못 읽게 잠갔으므로, 읽기도 이 창구로만.
    //  처음 온 유저면 여기서 새로 등록. 텔레그램 이름 바뀌었으면 최신화.
    if (action === "load_user") {
      let { data: u } = await db.from("app_users")
        .select("name, points, streak, last_checkin, discord, wallet, x_handle, x_connected, agreed, onboarded, referred_by, referrals")
        .eq("telegram_id", telegram_id).maybeSingle();
      if (!u) {
        await db.from("app_users").insert({ telegram_id, name: who.name, points: 0, streak: 0 });
        u = { name: who.name, points: 0, streak: 0, last_checkin: null };
      } else if (who.name && u.name !== who.name) {
        await db.from("app_users").update({ name: who.name }).eq("telegram_id", telegram_id); // 이름 최신화
      }
      const { data: comp } = await db.from("completions")
        .select("mission_id").eq("telegram_id", telegram_id).in("day", [utcToday(), "2000-01-01"]);
      // 주간 미스터리박스 당첨 확인 (최근 7일 안의 당첨 1건). 화면이 '처음 본 당첨'이면 축하 팝업을 띄움
      const { data: mb } = await db.from("point_log").select("id, points")
        .eq("telegram_id", telegram_id).eq("kind", "mystery")
        .gte("created_at", new Date(Date.now() - 7 * 86400000).toISOString())
        .order("created_at", { ascending: false }).limit(1);
      const mystery = (mb && mb.length) ? mb[0] : null;
      return json({ ok: true, user: u, oauth: oauthOn(), completions: (comp || []).map((c) => c.mission_id), season: seasonInfo(season), mystery });
    }

    // ===== 내 포인트 내역 (상단 History 클릭 시) =====
    //  최근 100건, 최신순. 읽기만 함. (point_log 가 없거나 실패하면 빈 목록)
    //  ★ 시즌이 시작된 뒤에는 '이번 시즌 내역'만 보여줌 (지난 시즌 기록은 DB 에 그대로 남아 있음). 시작 전에는 전체
    if (action === "my_points_log") {
      let q = db.from("point_log").select("kind, points, note, created_at").eq("telegram_id", telegram_id);
      if (sState !== "not_started") q = q.gte("created_at", season.start);
      const { data: rows } = await q.order("created_at", { ascending: false }).limit(100);
      return json({ ok: true, list: rows || [] });
    }

    // ===== 내 초대 현황 (상단 Referrals 클릭 시) =====
    //  내가 초대한 친구 목록 + 각자 진행 상황(온보딩·미션 개수·보상 완료 여부). 읽기만 함.
    if (action === "my_referrals") {
      const { data: me } = await db.from("app_users").select("referrals").eq("telegram_id", telegram_id).maybeSingle();
      const { data: kids } = await db.from("app_users")
        .select("telegram_id, name, onboarded, referral_paid, created_at")
        .eq("referred_by", telegram_id).order("created_at", { ascending: false }).limit(100);
      const rows = kids || [];
      // 아직 보상 안 나간 친구만 미션 개수를 셈 (보상 완료자는 이미 조건 충족)
      const waitIds = rows.filter((k) => !k.referral_paid).map((k) => k.telegram_id);
      const counts = {};
      if (waitIds.length) {
        const { data: comp } = await db.from("completions").select("telegram_id").in("telegram_id", waitIds);
        (comp || []).forEach((c) => { counts[c.telegram_id] = (counts[c.telegram_id] || 0) + 1; });
      }
      const list = rows.map((k) => ({
        name: k.name || "Friend",
        onboarded: !!k.onboarded,
        paid: !!k.referral_paid,
        missions: counts[k.telegram_id] || 0,
      }));
      return json({
        ok: true,
        enabled: REFERRAL_ENABLED,
        reward: REFERRAL_POINTS,
        need_missions: REFERRAL_MIN_MISSIONS,
        max: REFERRAL_MAX_PAID,
        rewarded: (me && me.referrals) || 0,      // 실제 보상이 나간 초대 수 (상한 반영)
        pending: list.filter((x) => !x.paid).length,
        list,
      });
    }

    // ===== 온보딩 2단계: X 연동(OAuth) 시작 =====
    //  1회용 state + PKCE 검증값을 DB(x_oauth)에 저장하고 X 승인 주소를 돌려줌. 승인 결과는 x-callback 함수가 받아 저장.
    if (action === "x_oauth_start") {
      if (!oauthOn()) return json({ ok: false, reason: "disabled" });
      if (sState === "ended") return json({ ok: false, reason: "closed" }); // 시즌 마감 후엔 X 연동도 막음 (시작 전에는 신규 유저가 미리 온보딩할 수 있게 허용)
      const { data: cu } = await db.from("app_users").select("x_repost_status").eq("telegram_id", telegram_id).maybeSingle();
      if (cu && cu.x_repost_status === "verified") return json({ ok: false, reason: "x_locked" }); // 검증 끝난 뒤엔 계정 변경 불가
      const rnd = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
      const state = rnd(24), verifier = rnd(48);
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      await db.from("x_oauth").delete().eq("telegram_id", telegram_id); // 이전 시도 정리
      const { error: oe } = await db.from("x_oauth").insert({ state, telegram_id, verifier });
      if (oe) return json({ ok: false, reason: "error", detail: String(oe.message || "") }, 500);
      const redirect = Deno.env.get("SUPABASE_URL") + "/functions/v1/x-callback";
      const url = "https://x.com/i/oauth2/authorize?response_type=code&client_id=" + encodeURIComponent(Deno.env.get("X_CLIENT_ID"))
        + "&redirect_uri=" + encodeURIComponent(redirect) + "&scope=" + encodeURIComponent("users.read tweet.read")
        + "&state=" + state + "&code_challenge=" + challenge + "&code_challenge_method=S256";
      return json({ ok: true, url });
    }

    // X 연동이 끝났는지 확인 (화면이 연동 창에서 돌아온 뒤 주기적으로 호출)
    if (action === "x_oauth_status") {
      const { data: me } = await db.from("app_users").select("x_handle, x_connected").eq("telegram_id", telegram_id).maybeSingle();
      return json({ ok: true, connected: !!(me && me.x_connected), x_handle: me ? me.x_handle : null });
    }

    // ===== 온보딩 3단계: 홍보 트윗 리포스트 확인 =====
    //  입력한 X 핸들이 홍보 트윗을 리포스트했는지 X API 로 확인. (X API 미설정이면 "disabled" → 화면이 기존 연출로 진행)
    if (action === "verify_repost") {
      const token = Deno.env.get("X_BEARER_TOKEN"), tweetId = Deno.env.get("X_CAMPAIGN_TWEET_ID");
      if (!token || !tweetId) return json({ ok: false, reason: "disabled" });
      const oa = oauthOn(); // X 연동이 켜져 있으면 입력값이 아니라 '연동된 계정'을 사용
      const { data: me } = await db.from("app_users")
        .select("x_handle, x_user_id, x_connected, x_repost_status, x_check_count, x_check_day").eq("telegram_id", telegram_id).maybeSingle();
      let x, knownId = null;
      if (oa) {
        if (!me || !me.x_connected || !me.x_user_id || !me.x_handle) return json({ ok: false, reason: "x_not_connected" });
        x = me.x_handle; knownId = me.x_user_id;
      } else {
        const nx = normalizeX(body.x_handle);
        if (!nx.x || !nx.ok) return json({ ok: false, reason: "bad_x" });
        x = nx.x;
      }
      if (me && me.x_repost_status === "verified" && me.x_handle === x) return json({ ok: true }); // 이미 확인됨 → API 재호출 안 함(비용 절약)
      if (!oa) {
        const { data: dupX } = await db.from("app_users").select("telegram_id").eq("x_handle", x).neq("telegram_id", telegram_id).limit(1);
        if (dupX && dupX.length) return json({ ok: false, reason: "x_taken" });
      }
      // 하루 시도 제한 (비용 상한). 호출 전에 횟수부터 기록해서 연타해도 한도를 넘지 않게 함
      const today = utcToday();
      const used = (me && me.x_check_day === today) ? (me.x_check_count || 0) : 0;
      if (used >= X_MAX_CHECKS_PER_DAY) return json({ ok: false, reason: "limit", left: 0 });
      await db.from("app_users").upsert({ telegram_id, x_check_day: today, x_check_count: used + 1 });
      const left = X_MAX_CHECKS_PER_DAY - (used + 1);
      const r = await checkRepost(token, tweetId, x, knownId);
      if (r.state === "error") { // API 장애·크레딧 소진 → 유저를 막지 않고 통과시키되 '미검증(skipped)'으로 표시 (지급 전 점검 대상)
        const { error: e1 } = await db.from("app_users").upsert({ telegram_id, x_handle: x, x_repost_status: "skipped" });
        if (e1 && String(e1.message || "").includes("app_users_xhandle_uniq")) return json({ ok: false, reason: "x_taken" });
        return json({ ok: true, unverified: true });
      }
      if (r.state === "no_account") return json({ ok: false, reason: "no_account", left });
      if (r.state === "not_found") return json({ ok: false, reason: "not_found", missing: r.missing, left }); // missing: 빠진 것 ["repost"] / ["reply"] / 둘 다
      // 확인됨. 같은 X 계정 번호를 다른 텔레그램 계정이 이미 썼는지 확인 (핸들만 바꿔서 여러 계정을 만드는 것 방지)
      if (!oa) { // 연동 방식은 x-callback 이 이미 중복을 막음
        const { data: dupId } = await db.from("app_users").select("telegram_id").eq("x_user_id", r.userId).neq("telegram_id", telegram_id).limit(1);
        if (dupId && dupId.length) return json({ ok: false, reason: "x_taken" });
      }
      const { error: e2 } = await db.from("app_users").upsert({ telegram_id, x_handle: x, x_user_id: r.userId, x_repost_status: "verified" });
      if (e2) {
        const m = String(e2.message || "");
        if (m.includes("app_users_xhandle_uniq") || m.includes("app_users_xuserid_uniq")) return json({ ok: false, reason: "x_taken" });
        return json({ ok: false, reason: "error", detail: m }, 500);
      }
      return json({ ok: true });
    }

    // ===== 출석체크 =====
    if (action === "checkin") {
      if (sState !== "live") return seasonClosed(); // 시즌 기간에만 출석 가능
      const { data: u } = await db.from("app_users").select("points, streak, last_checkin, onboarded").eq("telegram_id", telegram_id).maybeSingle();
      if (!u || !u.onboarded) return json({ ok: false, reason: "not_onboarded" }); // ★ 온보딩(X 연동·리포스트)을 끝낸 유저만 포인트 적립
      const today = utcToday();
      if (u.last_checkin === today) return json({ ok: false, reason: "already", points: u.points || 0, streak: u.streak || 0 });
      const newStreak = (u.last_checkin === utcYesterday()) ? ((u.streak || 0) + 1) : 1; // 연속/리셋
      const lucky = rollLucky(); // 럭키박스 보너스 (서버가 뽑음)
      const newPoints = (u.points || 0) + CHECKIN_POINTS + lucky;
      // ★ 동시요청 방어: "오늘 출석 안 한 행"만 갱신하는 조건부 UPDATE.
      //   DB가 한 요청만 통과시키므로, 연타/동시 호출해도 점수가 딱 한 번만 들어감.
      const { data: claimed } = await db.from("app_users")
        .update({ streak: newStreak, last_checkin: today, points: newPoints })
        .eq("telegram_id", telegram_id)
        .or(`last_checkin.is.null,last_checkin.neq.${today}`)
        .select("points");
      if (!claimed || claimed.length === 0) {
        const { data: cur } = await db.from("app_users").select("points, streak").eq("telegram_id", telegram_id).maybeSingle();
        return json({ ok: false, reason: "already", points: cur ? cur.points || 0 : 0, streak: cur ? cur.streak || 0 : 0 });
      }
      await logPoints(db, telegram_id, "checkin", CHECKIN_POINTS, "Daily check-in (" + newStreak + " day streak)"); // 내역 기록
      await logPoints(db, telegram_id, "lucky", lucky, "Lucky Box"); // 럭키박스는 따로 한 줄 (내역에서 구분되게)
      return json({ ok: true, points: newPoints, streak: newStreak, lucky });
    }

    // ===== 등록/온보딩 저장 =====
    if (action === "register") {
      if (sState === "ended") return json({ ok: false, reason: "closed" }); // ★ 시즌 마감 후엔 등록·수정 불가 (마감은 app_config 의 season_end)
      // X API 리포스트 검증이 켜져 있으면: 검증(또는 장애로 skipped) 없이는 온보딩 완료 불가, 검증된 X 핸들은 변경 불가
      const xOn = !!(Deno.env.get("X_BEARER_TOKEN") && Deno.env.get("X_CAMPAIGN_TWEET_ID"));
      const oa = oauthOn(); // X 연동이 켜져 있으면 핸들은 연동으로만 정해지고, 입력값(body.x_handle)은 무시
      let cur = null;
      if (xOn || oa) { const rc = await db.from("app_users").select("x_handle, x_repost_status, x_connected").eq("telegram_id", telegram_id).maybeSingle(); cur = rc.data; }
      if (oa && body.onboarded === true && !(cur && cur.x_connected)) return json({ ok: false, reason: "x_not_connected" });
      if (xOn && body.onboarded === true && !(cur && ["verified", "skipped"].includes(cur.x_repost_status))) return json({ ok: false, reason: "repost_required" });
      const upd = { telegram_id };
      if (body.discord !== undefined) upd.discord = body.discord;
      if (body.x_handle !== undefined && !oa) {
        // X 핸들 정리: 앞의 @ 제거 + 소문자 (X 핸들은 대소문자 구분이 없음) + 형식 확인(영문·숫자·_ 최대 15자)
        const x = String(body.x_handle || "").trim().replace(/^@+/, "").toLowerCase();
        if (x && !/^[a-z0-9_]{1,15}$/.test(x)) return json({ ok: false, reason: "bad_x" });
        if (xOn && cur && cur.x_repost_status === "verified" && x && cur.x_handle !== x) return json({ ok: false, reason: "x_locked" });
        if (x) { // 다른 계정이 이미 쓰는 핸들이면 거절 (1인 1계정 방지)
          const { data: dupX } = await db.from("app_users").select("telegram_id").eq("x_handle", x).neq("telegram_id", telegram_id).limit(1);
          if (dupX && dupX.length) return json({ ok: false, reason: "x_taken" });
        }
        upd.x_handle = x || null;
      }
      if (body.agreed !== undefined) upd.agreed = body.agreed;
      if (body.onboarded !== undefined) upd.onboarded = body.onboarded;
      if (body.wallet !== undefined) {
        const w = String(body.wallet || "").trim();
        if (w && !/^0x[a-fA-F0-9]{40}$/.test(w)) return json({ ok: false, reason: "bad_wallet" }); // EVM 주소 형식(0x + 40자리 16진수) 엄격 검증
        if (w) { // 다른 계정이 이미 쓰는 지갑이면 거절 (대소문자 무시, 지갑은 16진수라 ilike 안전)
          const { data: dupW } = await db.from("app_users").select("telegram_id").ilike("wallet", w).neq("telegram_id", telegram_id).limit(1);
          if (dupW && dupW.length) return json({ ok: false, reason: "wallet_taken" });
        }
        upd.wallet = w || null;
      }
      upd.registered_at = new Date().toISOString();
      const { error: upErr } = await db.from("app_users").upsert(upd);
      if (upErr) { // DB의 유일(unique) 인덱스가 마지막으로 막아줌 (동시에 같은 값을 저장하려는 경우)
        const m = String(upErr.message || "");
        if (m.includes("app_users_wallet_uniq")) return json({ ok: false, reason: "wallet_taken" });
        if (m.includes("app_users_xhandle_uniq") || m.includes("app_users_xuserid_uniq")) return json({ ok: false, reason: "x_taken" });
        return json({ ok: false, reason: "error", detail: m }, 500);
      }
      await tryPayReferral(db, telegram_id); // 온보딩 완료로 초대 보상 조건이 채워졌을 수 있음
      return json({ ok: true });
    }

    // ===== 미션 완료 (+텔레그램 검증) =====
    if (mission_id) {
      if (sState !== "live") return seasonClosed(); // 시즌 기간에만 미션 포인트 적립
      const { data: ob } = await db.from("app_users").select("onboarded").eq("telegram_id", telegram_id).maybeSingle();
      if (!ob || !ob.onboarded) return json({ ok: false, reason: "not_onboarded" }); // ★ 온보딩 안 끝낸 유저는 미션 불가
      const { data: mission } = await db.from("missions")
        .select("title, points, category, active, verify_type, verify_target, link").eq("id", mission_id).maybeSingle();
      if (!mission || !mission.active) return json({ ok: false, reason: "no_mission" }, 404);
      if (mission.verify_type === "telegram") {
        const joined = await isTelegramMember(mission.verify_target, telegram_id);
        if (!joined) return json({ ok: false, reason: "not_joined" });
      }
      const day = mission.category === "general" ? "2000-01-01" : utcToday();

      // ★ 인용 리트윗 미션 실제 검증 (2026-12-08) — General 탭의 'quote:' 미션만. Daily 의 인용 미션은 검증 안 함
      //   하루 시도 횟수는 온보딩 리포스트 확인과 같은 칸(x_check_count, 하루 X_MAX_CHECKS_PER_DAY 번)을 같이 씀
      //   X API 가 장애·지출 한도면 막지 않고 통과시키되 포인트 내역에 '(unverified)' 표시 → 지급 전 점검 대상
      let unverified = false;
      const qm = String(mission.link || "").match(/^quote:\s*\S*\/status\/(\d+)/i);
      if (qm && mission.category === "general") {
        const { data: already } = await db.from("completions").select("mission_id")
          .eq("telegram_id", telegram_id).eq("mission_id", mission_id).eq("day", day).limit(1);
        if (already && already.length) {             // 이미 완료한 미션이면 API 를 부르지 않고 바로 '이미 완료' 응답
          const { data: u0 } = await db.from("app_users").select("points").eq("telegram_id", telegram_id).maybeSingle();
          return json({ ok: false, reason: "already", points: u0 ? u0.points : 0 });
        }
        const xtoken = Deno.env.get("X_BEARER_TOKEN");
        if (!xtoken) unverified = true;              // X API 설정이 없으면 검증 없이 통과
        else {
          const { data: xu } = await db.from("app_users").select("x_handle, x_user_id, x_check_count, x_check_day").eq("telegram_id", telegram_id).maybeSingle();
          if (!xu || (!xu.x_user_id && !xu.x_handle)) return json({ ok: false, reason: "x_not_connected" });
          const today = utcToday();
          const used = (xu.x_check_day === today) ? (xu.x_check_count || 0) : 0;
          if (used >= X_MAX_CHECKS_PER_DAY) return json({ ok: false, reason: "limit", left: 0 });
          await db.from("app_users").update({ x_check_day: today, x_check_count: used + 1 }).eq("telegram_id", telegram_id); // 호출 전에 횟수부터 기록
          const r = await checkQuote(xtoken, qm[1], xu.x_handle, xu.x_user_id);
          if (r.state === "not_found") return json({ ok: false, reason: "quote_not_found", left: X_MAX_CHECKS_PER_DAY - (used + 1) });
          if (r.state === "no_account") return json({ ok: false, reason: "x_not_connected" });
          if (r.state === "error") unverified = true; // 장애·한도 → 통과
        }
      }
      const { error: insErr } = await db.from("completions").insert({ telegram_id, mission_id, day });
      if (insErr) {
        const { data: u } = await db.from("app_users").select("points").eq("telegram_id", telegram_id).maybeSingle();
        return json({ ok: false, reason: "already", points: u ? u.points : 0 });
      }
      const { data: u } = await db.from("app_users").select("points").eq("telegram_id", telegram_id).maybeSingle();
      const newPoints = (u ? u.points : 0) + mission.points;
      await db.from("app_users").upsert({ telegram_id, points: newPoints });
      await logPoints(db, telegram_id, "mission", mission.points, (mission.title || "Mission") + (unverified ? " (unverified)" : "")); // 내역 기록 (검증 못 하고 통과했으면 표시)
      await tryPayReferral(db, telegram_id); // 미션 완료로 초대 보상 조건(미션 N개)이 채워졌을 수 있음
      return json({ ok: true, points: newPoints, added: mission.points });
    }

    // ===== 초대 =====
    if (referrer_id) {
      if (!REFERRAL_ENABLED) return json({ ok: false, reason: "disabled" }); // 기능 꺼짐 → 초대 기록도 안 함
      if (Number(referrer_id) === Number(telegram_id)) return json({ ok: false, reason: "self" });
      const { data: me } = await db.from("app_users").select("referred_by, onboarded").eq("telegram_id", telegram_id).maybeSingle();
      if (me && me.referred_by) return json({ ok: false, reason: "already_referred" });
      if (me && me.onboarded) return json({ ok: false, reason: "not_new" }); // 이미 가입·온보딩한 기존 유저는 초대 대상 아님
      const { data: ref } = await db.from("app_users").select("telegram_id").eq("telegram_id", referrer_id).maybeSingle();
      if (!ref) return json({ ok: false, reason: "no_referrer" });
      // ★ 여기선 '누가 초대했는지'만 기록. 보상은 피초대자가 온보딩+미션 N개를 끝낸 뒤(tryPayReferral)에 지급 → 부계정 어뷰징 방지
      await db.from("app_users").upsert({ telegram_id, referred_by: referrer_id });
      return json({ ok: true, reason: "referred" });
    }

    return json({ ok: false, reason: "no_action" }, 400);
  } catch (e) {
    return json({ ok: false, reason: "error", detail: String(e) }, 500);
  }
});
