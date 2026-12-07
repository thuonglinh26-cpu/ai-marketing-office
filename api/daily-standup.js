// api/daily-standup.js — Vercel Cron: họp giao ban 9:00 sáng (giờ Việt Nam) mỗi ngày
// Lịch trong vercel.json: "0 2 * * *" (UTC) = 9:00 giờ VN. Gói Hobby chạy trong khung 9:00–9:59.
//
// Biến môi trường cần thêm trên Vercel:
//   GEMINI_API_KEY              — khoá Gemini (đã có)
//   SUPABASE_SERVICE_ROLE_KEY   — Supabase → Project Settings → API → service_role (BÍ MẬT, chỉ để trên Vercel)
//   OWNER_USER_ID               — UID tài khoản của Sếp (Supabase → Authentication → Users)
//   CRON_SECRET                 — chuỗi ngẫu nhiên bất kỳ; Vercel tự gửi kèm khi gọi cron
//   SUPABASE_URL                — (tuỳ chọn) mặc định dùng URL dự án hiện tại

const SB_URL = process.env.SUPABASE_URL || "https://ecqwkbnrkhsfmixurqdk.supabase.co";
const SRK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const OWNER = process.env.OWNER_USER_ID;
const GEMINI_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const DEFAULT_MODEL = "gemini-4-hydrogen";
const STANDUP_PREFIX = "☀️ Giao ban sáng";

const STANDUP_TEMPLATE = `# BIÊN BẢN GIAO BAN SÁNG
## 1. Hôm qua đã làm được gì (theo từng thành viên)
## 2. Việc dở dang & vướng mắc
## 3. Mục tiêu hôm nay
| Thành viên | Mục tiêu hôm nay | Đầu ra cụ thể | Ưu tiên (Cao/TB/Thấp) |
## 4. Việc cần Sếp quyết định
## 5. Đề xuất chủ đề cuộc họp chiến dịch tiếp theo (nếu có)`;

async function sb(path, { method = "GET", body } = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SRK,
      Authorization: `Bearer ${SRK}`,
      "Content-Type": "application/json",
      Prefer: "return=representation"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Supabase ${path}: ${data?.message || r.status}`);
  return data;
}

function vnParts(d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(d).map((x) => [x.type, x.value])
  );
  return { y: +p.year, m: +p.month, d: +p.day };
}
const vnDateStr = () => { const p = vnParts(); return `${String(p.d).padStart(2, "0")}/${String(p.m).padStart(2, "0")}/${p.y}`; };
const vnDayStartUTC = (off) => { const p = vnParts(); return new Date(Date.UTC(p.y, p.m - 1, p.d + off) - 7 * 3600 * 1000); };
const fmtVN = (d) => new Date(d).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit", year: "numeric" });

async function gemini(model, systemInstruction, userPrompt) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 5000));
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.3 }
      })
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = (data?.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
      if (text) return text;
      throw new Error("Gemini không trả về nội dung");
    }
    if (!(r.status === 429 || r.status >= 500)) throw new Error(data?.error?.message || `Gemini HTTP ${r.status}`);
  }
  throw new Error("Gemini quá tải, đã thử lại 3 lần");
}

export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!SRK || !OWNER || !GEMINI_KEY) {
    return res.status(500).json({ error: "Thiếu SUPABASE_SERVICE_ROLE_KEY / OWNER_USER_ID / GEMINI_API_KEY" });
  }

  try {
    const title = `${STANDUP_PREFIX} ${vnDateStr()}`;
    const own = `user_id=eq.${OWNER}`;

    const exist = await sb(`campaigns?select=id&${own}&title=eq.${encodeURIComponent(title)}&limit=1`);
    if (exist?.length) return res.status(200).json({ skipped: true, reason: "Hôm nay đã giao ban" });

    const since = vnDayStartUTC(-1).toISOString();
    const [agents, brand, rules, minutes, camps] = await Promise.all([
      sb(`agents?select=*&${own}`),
      sb(`brand_brain?select=*&${own}&limit=1`),
      sb(`learned_rules?select=rule_content&${own}&is_active=eq.true`),
      sb(`meeting_minutes?select=title,content_md,created_at&${own}&created_at=gte.${since}&order=created_at.desc&limit=8`),
      sb(`campaigns?select=title,current_step,created_at&${own}&order=created_at.desc&limit=40`)
    ]);

    const leader = agents.find((a) => a.code === "leader");
    if (!leader) throw new Error("Không tìm thấy agent leader");
    const model = leader.model_name || DEFAULT_MODEL;
    const bb = brand?.[0];
    const real = camps.filter((c) => !String(c.title).startsWith(STANDUP_PREFIX));
    const unfinished = real.filter((c) => c.current_step !== "done").slice(0, 10);
    const recent = real.filter((c) => c.created_at >= since).slice(0, 10);

    const system = [
      `VAI TRÒ: ${leader.name} — chủ trì buổi GIAO BAN SÁNG 15 phút của phòng Marketing.`,
      "Tổng kết đúng những gì dữ liệu cho thấy đã làm hôm qua, nêu việc dở dang, rồi đặt mục tiêu HÔM NAY cụ thể, đo lường được cho từng thành viên.",
      "Không bịa kết quả không có trong dữ liệu. Nếu hôm qua không có hoạt động, nói rõ và đề xuất mục tiêu hợp lý dựa trên Brand Brain & việc dở dang.",
      bb ? `HỒ SƠ THƯƠNG HIỆU: ${bb.brand_name}\n- Sản phẩm: ${bb.product_info}\n- Khách hàng: ${bb.target_audience}\n- Giọng văn: ${bb.brand_voice}\n- Luật cấm: ${bb.negative_constraints}` : "",
      `KHUNG BIÊN BẢN BẮT BUỘC:\n${STANDUP_TEMPLATE}`
    ].filter(Boolean).join("\n\n");

    const ctx = [
      `NGÀY GIAO BAN: ${vnDateStr()} (giờ Việt Nam)`,
      `THÀNH VIÊN: ${agents.map((a) => `${a.name} (${a.role_title || a.code})`).join("; ")}`,
      minutes.length ? `BIÊN BẢN TỪ HÔM QUA ĐẾN NAY:\n\n${minutes.map((m) => `### ${m.title}\n${String(m.content_md).slice(0, 6000)}`).join("\n\n---\n\n")}` : "BIÊN BẢN TỪ HÔM QUA: (không có cuộc họp nào được ghi nhận)",
      recent.length ? `CHIẾN DỊCH MỚI TẠO:\n${recent.map((c) => `- ${c.title} (bước hiện tại: ${c.current_step})`).join("\n")}` : "",
      unfinished.length ? `CHIẾN DỊCH CÒN DỞ DANG:\n${unfinished.map((c) => `- ${c.title} (đang chờ: ${c.current_step})`).join("\n")}` : "CHIẾN DỊCH DỞ DANG: không có",
      rules.length ? `QUY TẮC SẾP ĐÃ DẶN:\n${rules.map((r) => "- " + r.rule_content).join("\n")}` : ""
    ].filter(Boolean).join("\n\n");

    const text = await gemini(model, system, ctx);

    const [camp] = await sb("campaigns", { method: "POST", body: { user_id: OWNER, title, brief_input: "Giao ban sáng tự động 9:00", status: "completed", current_step: "done" } });
    await sb("meeting_logs", { method: "POST", body: [
      { user_id: OWNER, campaign_id: camp.id, sender_type: "boss", step_name: "Triệu tập giao ban 9:00", message_content: `☀️ Giao ban sáng ${vnDateStr()} — tổng kết hôm qua & đặt mục tiêu hôm nay.` },
      { user_id: OWNER, campaign_id: camp.id, sender_type: "agent", agent_code: "leader", step_name: "Chủ trì giao ban", message_content: text }
    ] });
    const header = `> 🗓️ ${fmtVN(new Date())} · Chủ trì: ${leader.name} · Model: \`${model}\` · Tự động (lịch 9:00)\n\n`;
    await sb("meeting_minutes", { method: "POST", body: { user_id: OWNER, campaign_id: String(camp.id), kind: "standup", title, content_md: header + text, model_name: model } });

    return res.status(200).json({ ok: true, campaign_id: camp.id, title });
  } catch (err) {
    return res.status(500).json({ error: String(err.message || err) });
  }
}
