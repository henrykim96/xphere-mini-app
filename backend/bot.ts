// ============================================================
//  bot — 텔레그램 봇 '채팅 서버' (webhook)
// ------------------------------------------------------------
//  텔레그램이 유저 메시지(/start 등)를 이 함수로 보내줌(webhook).
//  /start 를 받으면 → 환영 메시지 + 버튼(Play 등)을 답장.
//  ※ BOT_TOKEN(Secrets)로 답장 전송. 이 함수는 'Verify JWT' 꺼야 함.
// ============================================================

Deno.serve(async (req) => {
  const token = Deno.env.get("BOT_TOKEN");

  // (선택) 텔레그램 비밀토큰 확인 — TG_WEBHOOK_SECRET 넣었으면 검사
  const secret = Deno.env.get("TG_WEBHOOK_SECRET");
  if (secret && req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
    return new Response("forbidden", { status: 403 });
  }

  let update = null;
  try { update = await req.json(); } catch (e) { return new Response("ok"); }

  const msg = update && update.message;
  const text = msg && msg.text ? msg.text : "";

  // /start 명령에 답장
  if (msg && text.startsWith("/start")) {
    const chatId = msg.chat.id;
    let appUrl = "https://henrykim96.github.io/xphere-mini-app/"; // 미니앱 주소 (GitHub Pages)
    // ★ 초대 보강 (2026-12-04): 초대 링크가 봇 대화로 열린 경우(/start ref_123) 추천인 번호를 미니앱 주소 뒤에 붙여 넘김
    //   → 미니앱(index.html)이 주소의 ?ref= 를 읽어 초대를 기록. (텔레그램 Main Mini App 설정이 꺼져 있어도 초대가 기록되게)
    const payload = text.split(" ")[1] || "";              // "/start ref_123" 의 "ref_123" 부분
    const m = payload.match(/^ref_(\d{1,20})$/);           // 숫자만 허용 (이상한 값은 무시)
    if (m) appUrl += "?ref=" + m[1];

    // 환영 문구 (2026-12-07 시즌2용으로 교체)
    const welcome =
      "Welcome to the XPHERE Mini App! 🚀\n\n" +
      "Season 2: check in daily for a 🎁 Lucky Box, complete missions and invite friends to earn points.\n\n" +
      "💰 200,000 XP in rewards\n" +
      "🏆 Top 100 ranking + 🎲 raffle for everyone with 500+ points\n\n" +
      "Tap Play to get started.";

    const keyboard = {
      inline_keyboard: [
        [{ text: "🎮 Play", web_app: { url: appUrl } }],
        [{ text: "👥 My Referrals", web_app: { url: appUrl } }],
      ],
    };

    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: welcome, reply_markup: keyboard }),
    });
  }

  return new Response("ok"); // 텔레그램에는 항상 200 응답
});
