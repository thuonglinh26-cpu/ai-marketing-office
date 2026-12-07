// api/gemini.js — Vercel Serverless Function
// Nhận: { model, systemInstruction, userPrompt, temperature, urls? }
// Trả:  { text, model, usage }
// Biến môi trường trên Vercel: GEMINI_API_KEY (hoặc GOOGLE_API_KEY)

const DEFAULT_MODEL = "gemini-4-hydrogen";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callOnce(model, key, body) {
  const res = await fetch(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body)
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { res, data };
}

function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("").trim();
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!key) return res.status(500).json({ error: "Thiếu biến môi trường GEMINI_API_KEY trên Vercel" });

  const { model, systemInstruction = "", userPrompt = "", temperature = 0.4, urls = [] } = req.body || {};
  const safeModel = /^[a-z0-9.\-]+$/i.test(model || "") ? model : DEFAULT_MODEL;
  if (!userPrompt) return res.status(400).json({ error: "Thiếu userPrompt" });

  const urlList = Array.isArray(urls) ? urls.filter((u) => /^https?:\/\//i.test(u)).slice(0, 10) : [];
  const prompt = urlList.length
    ? `${userPrompt}\n\nLINK THAM KHẢO (hãy mở đọc nội dung các link này trước khi trả lời):\n${urlList.join("\n")}`
    : userPrompt;

  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature: Number(temperature) || 0.4 }
  };
  if (systemInstruction) body.systemInstruction = { parts: [{ text: systemInstruction }] };
  if (urlList.length) body.tools = [{ url_context: {} }];

  // Tối đa 3 lần: tự thử lại khi Google báo quá tải (429/5xx); nếu model không hỗ trợ đọc link thì bỏ công cụ đó.
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(attempt * 3000);
    const { res: r, data } = await callOnce(safeModel, key, body);
    if (r.ok) {
      const text = extractText(data);
      if (text) return res.status(200).json({ text, model: safeModel, usage: data.usageMetadata || null });
      last = { status: 502, msg: "AI không trả về nội dung (có thể bị bộ lọc an toàn chặn)" };
      break;
    }
    const msg = data?.error?.message || `HTTP ${r.status}`;
    last = { status: r.status, msg };
    if (body.tools && r.status === 400 && /tool|url_context|not supported/i.test(msg)) {
      delete body.tools; // model chưa hỗ trợ đọc link → chạy tiếp không có link
      continue;
    }
    if (!(r.status === 429 || r.status >= 500)) break;
  }
  return res.status(last?.status || 500).json({ error: last?.msg || "Lỗi gọi Gemini" });
}
