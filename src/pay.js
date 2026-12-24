// درگاه کارت‌به‌کارت با تایید خودکار از روی پیامک واریز بانک
// فعال‌سازی: متغیرهای SMS_SECRET و BANK_SENDER (بدون این دو، ربات مثل قبل کار می‌کنه)
import PAY_HTML from "./web/pay.generated.js";

const TTL = 15 * 60 * 1000;
const DAY = 86400000;
// الگوی مبلغ واریز؛ با SMS_PATTERN طبق پیامک بانک خودت تنظیمش کن
const DEFAULT_PATTERN = "(?:واریز\\s*:?\\s*\\+?|\\+)\\s*([\\d,]+)";
const DEFAULT_DEBIT = "(?:برداشت\\s*:?\\s*-?|-)\\s*([\\d,]+)";
const DEFAULT_BALANCE = "(?:مانده|موجودی)\\s*:?\\s*([\\d,]+)";
const num = (m) => (m ? Number(m[1].replace(/,/g, "")) : null);
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export const payEnabled = (env) => String(env.SMS_SECRET || "").length >= 16 && !!env.BANK_SENDER;

async function sign(env, orderId) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SMS_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`pay:${orderId}`))).slice(0, 32);
}
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
// مقایسه‌ی هش‌ها تا زمان پاسخ چیزی از رمز لو نده
const safeEqual = async (a, b) => (await sha256(a)) === (await sha256(b));

let ready = false;
async function ensureSchema(env) {
  if (ready) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS pay_sessions (order_id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS pay_sms (hash TEXT PRIMARY KEY, at INTEGER NOT NULL)").run();
  ready = true;
}

// برای سفارش یک مبلغ یکتا رزرو می‌کنه. اگه نشد null (یعنی همون روال رسید دستی)
export async function createPayment(env, base, orderId, price) {
  if (!payEnabled(env) || !String(base).startsWith("https://")) return null;
  await ensureSchema(env);
  const now = Date.now();
  for (let i = 0; i < 20; i++) {
    const amount = price + 1 + Math.floor(Math.random() * 999);
    // مبلغ تا ۲۴ ساعت تکرار نمیشه؛ شرط و درج در یک دستور (بدون تداخل هم‌زمان)
    const r = await env.DB.prepare(
      "INSERT INTO pay_sessions (order_id, amount, created_at, expires_at) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM pay_sessions WHERE amount=? AND created_at>?)"
    ).bind(orderId, amount, now, now + TTL, amount, now - DAY).run();
    if (r.meta?.changes > 0) return { amount, url: `${base}/pay/${orderId}/${await sign(env, orderId)}` };
  }
  return null;
}

const text = (body, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

async function handlePage(env, orderId, key, wantStatus) {
  if (!(await safeEqual(key, await sign(env, orderId)))) return text("not found", 404);
  await ensureSchema(env);
  const s = await env.DB.prepare(
    "SELECT p.amount, p.expires_at, o.status FROM pay_sessions p JOIN orders o ON o.id=p.order_id WHERE p.order_id=?"
  ).bind(orderId).first();
  if (!s) return text("not found", 404);
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  if (wantStatus) return Response.json({ paid: s.status === "approved" }, { headers });
  const card = String(await env.getCard()).replace(/\D/g, "");
  const left = s.status === "rejected" ? 0 : Math.max(0, Math.floor((s.expires_at - Date.now()) / 1000));
  const html = PAY_HTML.replaceAll("__CARD__", card).replaceAll("__AMOUNT__", String(s.amount)).replaceAll("__LEFT__", String(left));
  return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
}

async function handleSms(request, env, hooks) {
  if (!(await safeEqual(request.headers.get("X-Secret") || "", env.SMS_SECRET))) return text("forbidden", 403);
  const data = await request.json().catch(() => ({}));
  const norm = (v) => String(v || "").replace(/[\s"']/g, "").toLowerCase();
  if (norm(data.from) !== norm(env.BANK_SENDER)) {
    // فقط فرستنده گزارش میشه، نه متن پیامک (ممکنه رمز یک‌بارمصرف باشه)
    await hooks.notify(`پیامکی رسید ولی فرستنده با BANK_SENDER یکی نیست.\nفرستنده‌ی دریافتی: ${data.from || "(خالی؛ Template برنامه رو چک کن)"}\nBANK_SENDER فعلی: ${env.BANK_SENDER}`);
    return text("ignored");
  }
  const body = String(data.text || "");
  const clean = body
    .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d))
    .replace(/٬/g, ",")
    .trim();
  const deposit = num(clean.match(new RegExp(env.SMS_PATTERN || DEFAULT_PATTERN)));
  const debit = deposit === null ? num(clean.match(new RegExp(env.SMS_DEBIT_PATTERN || DEFAULT_DEBIT))) : null;
  const balance = num(clean.match(new RegExp(env.SMS_BALANCE_PATTERN || DEFAULT_BALANCE)));
  if (deposit === null && debit === null) {
    await hooks.notify(`پیامک بانک با الگو تطبیق نشد:\n${body}`);
    return text("no match");
  }
  await ensureSchema(env);
  const now = Date.now();
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO pay_sms (hash, at) VALUES (?,?)").bind(await sha256(clean), now).run();
  if (!(ins.meta?.changes > 0)) return text("duplicate");

  // زنجیره‌ی مانده: مانده‌ی جدید باید دقیقاً «مانده‌ی قبلی ± مبلغ» باشه.
  // پیامک ناجور مانده‌ی ثبت‌شده رو عوض نمی‌کنه؛ فقط ادمین می‌تونه تاییدش کنه.
  let trusted = false;
  if (balance !== null) {
    const expected = balance - (deposit ?? -debit);
    const r = await env.DB.prepare("UPDATE settings SET value=? WHERE key='pay_balance' AND value=?").bind(String(balance), String(expected)).run();
    trusted = r.meta?.changes > 0;
  }

  const order = deposit === null ? null : await env.DB.prepare(
    "SELECT o.*, p.amount AS pay_amount FROM pay_sessions p JOIN orders o ON o.id=p.order_id WHERE p.amount=? AND p.expires_at>? AND o.status IN ('awaiting_receipt','pending')"
  ).bind(deposit / Number(env.SMS_UNIT || 10), now).first(); // پیامک ریالی: 10

  if (!trusted) {
    if (order) await env.DB.prepare("UPDATE orders SET status='pending' WHERE id=? AND status='awaiting_receipt'").bind(order.id).run();
    await hooks.review(body, balance, order);
    return text("untrusted");
  }
  if (deposit === null) return text("ok");
  if (!order) {
    await hooks.notify(`واریز نیازمند بررسی دستی:\n${body}`);
    return text("manual");
  }
  await env.DB.prepare("UPDATE orders SET status='pending' WHERE id=? AND status='awaiting_receipt'").bind(order.id).run();
  await hooks.approve(order);
  return text("ok");
}

// خروجی null یعنی این درخواست مربوط به درگاه نیست
export async function handlePay(request, env, hooks) {
  if (!payEnabled(env)) return null;
  const { pathname } = new URL(request.url);
  if (request.method === "POST" && pathname === "/sms") return handleSms(request, env, hooks);
  const m = request.method === "GET" && pathname.match(/^\/pay\/(\d+)\/([a-f0-9]{32})(\/status)?$/);
  return m ? handlePage({ ...env, getCard: hooks.getCard }, Number(m[1]), m[2], !!m[3]) : null;
}
