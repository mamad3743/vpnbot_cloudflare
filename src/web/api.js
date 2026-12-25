import { newSecret, topupLimits } from "../pay.js";
/**
 * پنل وب مدیریت ربات — API + صفحه
 * مسیرها: /panel (صفحه)، /panel/login?t= (لینک ورود از ربات)، /api/* (JSON)
 * ورود: رمز PANEL_PASSWORD  یا  لینک یک‌بار مصرف از دستور /panel داخل ربات (فقط ادمین‌ها)
 */
import PANEL_HTML from "./ui.generated.js";
import { stats as optStats, invalidateSettings, cacheJson, dropCache } from "./optimizer.js";
import { cfUsage, cfConfigured } from "./cfstats.js";
import { miniappCfg, MINIAPP_ACCENTS } from "./miniapp.js";
import { verifyPassword, hashPassword, getInstallCfg, saveInstallCfg, adminList as adminListI } from "./install.js";

const enc = new TextEncoder();
const SESSION_DAYS = 7;
const TABLES = ["users", "products", "categories", "configs", "orders", "referrals", "channels", "exit_logs", "panels", "ext_services", "settings", "state", "resellers", "coupons", "tickets", "ticket_messages", "transactions", "audit_logs", "server_health"];
// جدول state موقتیه؛ فقط اسم‌های دلخواه سرویس‌ها (svcname:*) بکاپ/بازیابی میشن
const tFilter = (t) => (t === "state" ? "WHERE key LIKE 'svcname:%'" : t === "settings" ? "WHERE key NOT IN ('install_cfg','install_pending')" : "");
const VERSION = "6.0.0";

let ORIGIN = "";
export const getOrigin = () => ORIGIN;
export function setOrigin(env, o) {
  const real = o && !/^https?:\/\/(internal|localhost:0)(\/|$)/.test(o) ? o : "";
  ORIGIN = (env.PUBLIC_URL || real || ORIGIN || "").replace(/\/+$/, "");
}

// ---------- ابزارهای پایه ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
const err = (msg, status = 400) => json({ ok: false, error: msg }, status);
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const randHex = (n = 24) => hex(crypto.getRandomValues(new Uint8Array(n)));
const int = (v, d = 0) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const num = (v, d = 0) => (Number.isFinite(Number(v)) && v !== "" && v !== null ? Number(v) : d);
const str = (v, max = 4000) => (v === undefined || v === null ? "" : String(v)).slice(0, max);
const safeJson = (s, d = {}) => {
  try {
    return s ? JSON.parse(s) : d;
  } catch {
    return d;
  }
};

async function hmacKey(env) {
  const secret = env.SESSION_SECRET || `${env.PANEL_PASSWORD || env.PANEL_PASSWORD_HASH || ""}|${env.BOT_TOKEN || ""}|${env.WEBHOOK_SECRET || ""}`;
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function signToken(env, payload) {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  const sig = b64u(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body)));
  return `${body}.${sig}`;
}
async function readToken(env, token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const expect = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body)));
  let got;
  try {
    got = unb64u(sig);
  } catch {
    return null;
  }
  if (got.length !== expect.length) return null;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ expect[i];
  if (diff) return null;
  const p = safeJson(new TextDecoder().decode(unb64u(body)), null);
  return p && p.e > Date.now() ? p : null;
}
async function safeEqual(env, a, b) {
  const k = await hmacKey(env);
  const x = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(String(a))));
  const y = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(String(b))));
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const cookieOf = (request, name) => {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${name}=([^;]+)`));
  return m ? m[1] : null;
};
const isHttps = (request) => new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
async function sessionCookie(env, request, uid) {
  const tok = await signToken(env, { u: uid, e: Date.now() + SESSION_DAYS * 86400000 });
  return `vp_s=${tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${isHttps(request) ? "; Secure" : ""}`;
}
const clientIp = (r) => (r.headers.get("cf-connecting-ip") || r.headers.get("x-forwarded-for") || "?").split(",")[0].trim();

// محدودیت تلاش ورود (۸ تلاش ناموفق در ۱۰ دقیقه)
async function rlCheck(env, ip) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key=?").bind(`rl:${ip}`).first();
  const v = safeJson(row?.value, { n: 0, t: 0 });
  return !(v.t > Date.now() - 600000 && v.n >= 8);
}
async function rlFail(env, ip) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key=?").bind(`rl:${ip}`).first();
  let v = safeJson(row?.value, { n: 0, t: 0 });
  if (v.t < Date.now() - 600000) v = { n: 0, t: Date.now() };
  v.n++;
  await env.DB.prepare("INSERT INTO state (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind(`rl:${ip}`, JSON.stringify(v), Date.now()).run();
}

export async function createLoginLink(env, userId) {
  const origin = ORIGIN;
  if (!origin) return null;
  const token = randHex(24);
  await env.DB.prepare("INSERT INTO state (key,value,updated_at) VALUES (?,?,?)")
    .bind(`plogin:${await sha256(token)}`, JSON.stringify({ u: userId, e: Date.now() + 300000 }), Date.now()).run();
  return `${origin}/panel/login?t=${token}`;
}

const adminList = (env) => (env.ADMIN_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

// ---------- روتر ----------
const routes = [];
const R = (method, path, fn) => routes.push({ method, re: new RegExp(`^${path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`), fn });

export async function handleWeb(request, env, ctx, I) {
  const url = new URL(request.url);
  const p = url.pathname;
  const m = request.method;

  const secHeaders = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  };

  if (m === "GET" && p === "/panel") {
    return new Response(PANEL_HTML, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://cdn.jsdelivr.net; font-src https://cdn.jsdelivr.net; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        ...secHeaders,
      },
    });
  }
  if (m === "GET" && p === "/panel/manifest.webmanifest") {
    return json({
      name: "پنل ربات", short_name: "پنل", lang: "fa", dir: "rtl", start_url: "/panel", display: "standalone",
      background_color: "#080811", theme_color: "#080811",
      icons: [{ src: "/panel/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
    }, 200, { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=3600" });
  }
  if (m === "GET" && p === "/panel/icon.svg") {
    return new Response(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#080811"/><path d="M32 10 49 17v13c0 11-7 19-17 24C22 49 15 41 15 30V17z" fill="none" stroke="#c084fc" stroke-width="4" stroke-linejoin="round"/><path d="M26 31l5 5 9-10" fill="none" stroke="#fbbf24" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } }
    );
  }

  // لینک ورود یک‌بار مصرف از ربات
  if (m === "GET" && p === "/panel/login") {
    const t = url.searchParams.get("t") || "";
    const row = t ? await env.DB.prepare("DELETE FROM state WHERE key=? RETURNING value").bind(`plogin:${await sha256(t)}`).first() : null;
    const v = safeJson(row?.value, null);
    if (!v || v.e < Date.now()) {
      return new Response(`<meta charset=utf-8><meta name=viewport content="width=device-width"><body style="font-family:Tahoma;background:#080811;color:#e4e1ef;display:grid;place-items:center;height:100vh;margin:0;text-align:center" dir=rtl><div>⛔ لینک نامعتبر یا منقضی شده.<br><br>داخل ربات دوباره <b>/panel</b> بفرست.</div>`, { status: 403, headers: { "Content-Type": "text/html; charset=utf-8", ...secHeaders } });
    }
    return new Response(null, { status: 302, headers: { Location: "/panel", "Set-Cookie": await sessionCookie(env, request, v.u), "Cache-Control": "no-store" } });
  }

  if (!p.startsWith("/api/")) return new Response("not found", { status: 404 });

  // ورود با رمز
  if (m === "POST" && p === "/api/login") {
    if (!env.PANEL_PASSWORD && !env.PANEL_PASSWORD_HASH) return err("ورود با رمز فعال نیست؛ PANEL_PASSWORD رو ست کن یا داخل ربات /panel بزن.", 403);
    const ip = clientIp(request);
    if (!(await rlCheck(env, ip))) return err("تلاش زیاد. ۱۰ دقیقه بعد دوباره امتحان کن.", 429);
    const body = await request.json().catch(() => ({}));
    const okPw = env.PANEL_PASSWORD ? await safeEqual(env, str(body.password, 200), env.PANEL_PASSWORD) : await verifyPassword(str(body.password, 200), env.PANEL_PASSWORD_HASH);
    if (!okPw) {
      await rlFail(env, ip);
      return err("رمز اشتباهه.", 401);
    }
    return json({ ok: true }, 200, { "Set-Cookie": await sessionCookie(env, request, 0) });
  }
  if (m === "POST" && p === "/api/logout") {
    return json({ ok: true }, 200, { "Set-Cookie": "vp_s=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" });
  }

  const session = await readToken(env, cookieOf(request, "vp_s"));
  if (!session) {
    if (p === "/api/me") return json({ ok: false, error: "unauth", passwordLogin: !!(env.PANEL_PASSWORD || env.PANEL_PASSWORD_HASH) }, 401);
    return err("unauth", 401);
  }
  if (m !== "GET") {
    if (request.headers.get("x-panel") !== "1") return err("bad request", 403);
    const o = request.headers.get("origin");
    if (o && o !== new URL(request.url).origin) return err("bad origin", 403);
  }

  for (const r of routes) {
    if (r.method !== m) continue;
    const mm = p.match(r.re);
    if (!mm) continue;
    const c = { request, env, url, I, session, params: mm.groups || {}, ctx };
    c.body = async () => (await request.json().catch(() => ({}))) || {};
    try {
      return await r.fn(c);
    } catch (e) {
      console.error("api error", p, e);
      return err(String(e?.message || e).slice(0, 300), 500);
    }
  }
  return err("not found", 404);
}

// ---------- امکانات مدیریتی نسخه ۶ ----------
async function audit(env, session, request, action, targetType = "", targetId = "", details = "") {
  await env.DB.prepare("INSERT INTO audit_logs (admin_id,action,target_type,target_id,details,ip,created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(session?.u || null, str(action, 80), str(targetType, 40), str(targetId, 80), str(details, 500), clientIp(request), Date.now()).run();
}
R("GET", "/api/advanced/summary", async ({ env }) => {
  const r = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) n FROM resellers WHERE enabled=1"),
    env.DB.prepare("SELECT COUNT(*) n FROM coupons WHERE enabled=1"),
    env.DB.prepare("SELECT COUNT(*) n FROM tickets WHERE status IN ('open','pending')"),
    env.DB.prepare("SELECT COUNT(*) n FROM audit_logs"),
    env.DB.prepare("SELECT COALESCE(SUM(amount),0) total FROM transactions WHERE type='wallet_adjustment' AND created_at>=?").bind(Date.now()-30*86400000),
  ]);
  return json({ok:true,resellers:r[0].results[0].n,coupons:r[1].results[0].n,openTickets:r[2].results[0].n,auditEvents:r[3].results[0].n,walletAdjustments30d:r[4].results[0].total});
});
R("GET", "/api/resellers", async ({ env, url }) => {
  const q=(url.searchParams.get("q")||"").trim();
  const rows=await env.DB.prepare(`SELECT r.*,u.username,u.first_name,u.wallet_balance FROM resellers r LEFT JOIN users u ON u.id=r.user_id ${q?"WHERE CAST(r.user_id AS TEXT)=? OR u.username LIKE ? OR u.first_name LIKE ?":""} ORDER BY r.created_at DESC LIMIT 200`)
    .bind(...(q?[q,`%${q.replace(/^@/,"")}%`,`%${q}%`]:[])).all();
  return json({ok:true,rows:rows.results||[]});
});
R("POST", "/api/resellers", async ({ env, body, session, request }) => {
  const b=await body(), userId=int(b.user_id), commission=num(b.commission_percent), markup=num(b.price_markup_percent), now=Date.now();
  if(userId<=0) return err("آیدی عددی کاربر نامعتبره");
  if(commission<0||commission>100||markup<0||markup>500) return err("درصد کمیسیون یا افزایش قیمت خارج از محدوده است");
  const u=await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(userId).first(); if(!u) return err("کاربر ابتدا باید ربات را استارت کرده باشد",404);
  await env.DB.prepare(`INSERT INTO resellers(user_id,commission_percent,price_markup_percent,enabled,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET commission_percent=excluded.commission_percent,price_markup_percent=excluded.price_markup_percent,enabled=excluded.enabled,note=excluded.note,updated_at=excluded.updated_at`)
    .bind(userId,commission,markup,b.enabled===false?0:1,str(b.note,300),now,now).run();
  await audit(env,session,request,"reseller.save","user",userId,`commission=${commission};markup=${markup}`);
  return json({ok:true});
});
R("DELETE", "/api/resellers/:id", async ({ env, params, session, request }) => {
  await env.DB.prepare("DELETE FROM resellers WHERE user_id=?").bind(params.id).run();
  await audit(env,session,request,"reseller.delete","user",params.id);
  return json({ok:true});
});
R("GET", "/api/coupons", async ({ env }) => {
  const r=await env.DB.prepare("SELECT * FROM coupons ORDER BY id DESC LIMIT 200").all(); return json({ok:true,rows:r.results||[]});
});
R("POST", "/api/coupons", async ({ env, body, session, request }) => {
  const b=await body(), code=str(b.code,40).trim().toUpperCase().replace(/\s+/g,"");
  const type=b.discount_type==="fixed"?"fixed":"percent", value=int(b.discount_value), max=int(b.max_uses), now=Date.now();
  if(!/^[A-Z0-9_-]{3,40}$/.test(code)) return err("کد باید ۳ تا ۴۰ کاراکتر انگلیسی، عدد یا خط تیره باشد");
  if(value<=0||(type==="percent"&&value>100)) return err("مقدار تخفیف نامعتبره");
  try {
    if(b.id) await env.DB.prepare("UPDATE coupons SET code=?,discount_type=?,discount_value=?,max_uses=?,starts_at=?,expires_at=?,enabled=? WHERE id=?").bind(code,type,value,Math.max(0,max),int(b.starts_at)||null,int(b.expires_at)||null,b.enabled===false?0:1,b.id).run();
    else await env.DB.prepare("INSERT INTO coupons(code,discount_type,discount_value,max_uses,starts_at,expires_at,enabled,created_at) VALUES(?,?,?,?,?,?,1,?)").bind(code,type,value,Math.max(0,max),int(b.starts_at)||null,int(b.expires_at)||null,now).run();
  } catch(e) { if(String(e.message).includes("UNIQUE")) return err("این کد قبلاً ثبت شده"); throw e; }
  await audit(env,session,request,"coupon.save","coupon",b.id||code,`${type}:${value}`); return json({ok:true});
});
R("DELETE", "/api/coupons/:id", async ({ env, params, session, request }) => {
  await env.DB.prepare("DELETE FROM coupons WHERE id=?").bind(params.id).run(); await audit(env,session,request,"coupon.delete","coupon",params.id); return json({ok:true});
});
R("GET", "/api/tickets", async ({ env, url }) => {
  const status=url.searchParams.get("status")||"", where=status?"WHERE t.status=?":"";
  const [tot,rows]=await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) n FROM tickets t ${where}`).bind(...(status?[status]:[])),
    env.DB.prepare(`SELECT t.*,u.username,u.first_name,(SELECT message FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) last_message FROM tickets t LEFT JOIN users u ON u.id=t.user_id ${where} ORDER BY t.updated_at DESC LIMIT 100`).bind(...(status?[status]:[])),
  ]); return json({ok:true,total:tot.results[0].n,rows:rows.results||[]});
});
R("GET", "/api/tickets/:id", async ({ env, params }) => {
  const [t,m]=await env.DB.batch([env.DB.prepare("SELECT * FROM tickets WHERE id=?").bind(params.id),env.DB.prepare("SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY id ASC LIMIT 200").bind(params.id)]);
  if(!t.results[0]) return err("تیکت پیدا نشد",404); return json({ok:true,ticket:t.results[0],messages:m.results||[]});
});
R("POST", "/api/tickets/:id/reply", async ({ env, params, body, I, session, request }) => {
  const b=await body(), message=str(b.message,3500).trim(), t=await env.DB.prepare("SELECT user_id,status FROM tickets WHERE id=?").bind(params.id).first();
  if(!t) return err("تیکت پیدا نشد",404); if(!message) return err("متن پاسخ خالیه");
  const adminId=session.u||int(adminList(env)[0]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO ticket_messages(ticket_id,sender_id,sender_type,message,created_at) VALUES(?,?,'admin',?,?)").bind(params.id,adminId,message,Date.now()),
    env.DB.prepare("UPDATE tickets SET status='pending',updated_at=? WHERE id=?").bind(Date.now(),params.id),
  ]);
  const sent=await I.sendMessage(env,t.user_id,`🎫 پاسخ پشتیبانی (تیکت #${params.id}):\n\n${message}`);
  await audit(env,session,request,"ticket.reply","ticket",params.id);
  return sent?.ok===false?err(sent.description||"پاسخ ذخیره شد اما ارسال تلگرام ناموفق بود"):json({ok:true});
});
R("POST", "/api/tickets/:id/status", async ({ env, params, body, session, request }) => {
  const b=await body(), status=["open","pending","closed"].includes(b.status)?b.status:"open";
  const r=await env.DB.prepare("UPDATE tickets SET status=?,updated_at=?,closed_at=? WHERE id=?").bind(status,Date.now(),status==="closed"?Date.now():null,params.id).run();
  if(!(r.meta?.changes>0)) return err("تیکت پیدا نشد",404); await audit(env,session,request,"ticket.status","ticket",params.id,status); return json({ok:true});
});
R("GET", "/api/finance/transactions", async ({ env, url }) => {
  const page=Math.max(1,int(url.searchParams.get("page"),1)), size=30, q=(url.searchParams.get("q")||"").trim();
  const where=q?"WHERE t.user_id=? OR u.username LIKE ?":"", b=q?[int(q,-1),`%${q}%`]:[];
  const [tot,rows]=await env.DB.batch([env.DB.prepare(`SELECT COUNT(*) n FROM transactions t LEFT JOIN users u ON u.id=t.user_id ${where}`).bind(...b),env.DB.prepare(`SELECT t.*,u.username,u.first_name FROM transactions t LEFT JOIN users u ON u.id=t.user_id ${where} ORDER BY t.id DESC LIMIT ? OFFSET ?`).bind(...b,size,(page-1)*size)]);
  return json({ok:true,total:tot.results[0].n,page,size,rows:rows.results||[]});
});
R("GET", "/api/audit", async ({ env }) => { const r=await env.DB.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 150").all(); return json({ok:true,rows:r.results||[]}); });
R("GET", "/api/server-health", async ({ env }) => { const r=await env.DB.prepare("SELECT h.*,p.name panel_name FROM server_health h LEFT JOIN panels p ON p.id=h.panel_id ORDER BY h.id DESC LIMIT 100").all(); return json({ok:true,rows:r.results||[]}); });
R("POST", "/api/server-health/check", async ({ env, I, session, request }) => {
  const p=await env.DB.prepare("SELECT id,name FROM panels WHERE enabled=1 ORDER BY id LIMIT 20").all(), rows=[];
  for(const panel of p.results||[]){
    const started=Date.now(); let status="error", message="";
    try { const full=await I.getPanel(env,panel.id); message=await I.panelTest(full); status="ok"; }
    catch(e){ message=str(e?.message||e,300); }
    const latency=Date.now()-started;
    await env.DB.prepare("INSERT INTO server_health(panel_id,status,latency_ms,message,checked_at) VALUES(?,?,?,?,?)").bind(panel.id,status,latency,message,Date.now()).run();
    rows.push({panel_id:panel.id,name:panel.name,status,latency_ms:latency,message});
  }
  await audit(env,session,request,"panels.health_check","panels","all",`checked=${rows.length}`);
  return json({ok:true,rows});
});

// ---------- me / overview ----------
R("GET", "/api/me", async ({ env, session, I }) =>
  json({
    botOn: (await I.getSetting(env, "bot_enabled", "1")) !== "0", botOffText: await I.getSetting(env, "bot_off_text", ""),
    ok: true, version: VERSION, runtime: env.RUNTIME === "node" ? "railway" : "cloudflare", user: session.u,
    kv: !!env.KV, cf: cfConfigured(env), password: !!(env.PANEL_PASSWORD || env.PANEL_PASSWORD_HASH),
  })
);

// ترمیم محصول‌های حجم‌دلخواه که نسخه‌ی قبلی پنل با قیمت ۰ ساخته بود («از ۰ تومان» توی ربات)
async function healCustomProducts(env) {
  const { results } = await env.DB.prepare("SELECT id, custom FROM products WHERE custom IS NOT NULL AND price <= 0").all();
  const stmts = [];
  for (const r of results || []) {
    const c = safeJson(r.custom, null);
    if (!c || !(c.price_per_gb >= 0) || !(c.min_gb > 0)) continue;
    const price = Math.round(c.min_gb * c.price_per_gb + c.min_days * (c.price_per_day || 0));
    if (price > 0) stmts.push(env.DB.prepare("UPDATE products SET price=?, duration_days=?, data_limit_gb=? WHERE id=?").bind(price, c.min_days, c.min_gb, r.id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

const DAY = 86400000, TZ = 12600000; // ایران UTC+3:30
R("GET", "/api/overview", async ({ env, I }) => {
  await I.ensureCatSchema(env);
  await healCustomProducts(env).catch(() => {});
  const now = Date.now();
  const t0 = Math.floor((now + TZ) / DAY) * DAY - TZ;
  const d7 = t0 - 6 * DAY, d30 = t0 - 29 * DAY, d14 = t0 - 13 * DAY;
  const S = (sql, ...b) => env.DB.prepare(sql).bind(...b);
  const rs = await env.DB.batch([
    S(`SELECT COUNT(*) total, COALESCE(SUM(registered=1),0) reg, COALESCE(SUM(is_banned),0) banned, COALESCE(SUM(joined_at>=?),0) new_today,
       COALESCE(SUM(last_seen>=?),0) active24, COALESCE(SUM(wallet_balance),0) wallets FROM users`, t0, now - DAY),
    S(`SELECT COALESCE(SUM(status='pending'),0) pending,
       COALESCE(SUM(CASE WHEN status='approved' AND type IN ('purchase','renew') AND amount>0 AND t>=? THEN amount END),0) rev_today,
       COALESCE(SUM(CASE WHEN status='approved' AND type IN ('purchase','renew') AND amount>0 AND t>=? THEN amount END),0) rev_7,
       COALESCE(SUM(CASE WHEN status='approved' AND type IN ('purchase','renew') AND amount>0 THEN amount END),0) rev_30,
       COALESCE(SUM(CASE WHEN status='approved' AND type IN ('purchase','renew') AND amount>0 AND t>=? THEN 1 END),0) cnt_today,
       COALESCE(SUM(CASE WHEN status='approved' AND type='topup' AND t>=? THEN amount END),0) topup_today
       FROM (SELECT status,type,amount,COALESCE(decided_at,created_at) t FROM orders WHERE COALESCE(decided_at,created_at)>=? OR status='pending')`, t0, d7, t0, t0, d30),
    S(`SELECT CAST((COALESCE(decided_at,created_at)+?)/? AS INTEGER) d, COUNT(*) c, SUM(amount) s FROM orders
       WHERE status='approved' AND type IN ('purchase','renew') AND amount>0 AND COALESCE(decided_at,created_at)>=? GROUP BY d`, TZ, DAY, d14),
    S(`SELECT o.id,o.type,o.amount,o.user_id,o.created_at,(o.receipt_file_id IS NOT NULL) has_receipt,u.first_name,u.username,p.name pname
       FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN products p ON p.id=o.product_id WHERE o.status='pending' ORDER BY o.id DESC LIMIT 8`),
    S(`SELECT p.id,p.name,COALESCE(SUM(c.is_used=0),0) avail FROM products p LEFT JOIN configs c ON c.product_id=p.id
       WHERE p.enabled=1 AND p.panel_id IS NULL AND p.custom IS NULL AND p.is_trial=0 GROUP BY p.id HAVING avail<=3 LIMIT 6`),
    S(`SELECT (SELECT COUNT(*) FROM products WHERE enabled=1) products, (SELECT COUNT(*) FROM panels WHERE enabled=1) panels`),
  ]);
  const g = (i) => rs[i].results || [];
  const byDay = Object.fromEntries(g(2).map((r) => [r.d, r]));
  const base = Math.floor((t0 + TZ) / DAY);
  const series = [];
  for (let i = 13; i >= 0; i--) {
    const k = base - i;
    series.push({ day: t0 - i * DAY, sum: byDay[k]?.s || 0, count: byDay[k]?.c || 0 });
  }
  return json({ ok: true, users: g(0)[0], orders: g(1)[0], series, pending: g(3), lowStock: g(4), counts: g(5)[0] });
});

// ---------- سفارش‌ها ----------
R("GET", "/api/orders", async ({ env, url }) => {
  const st = url.searchParams.get("status") || "", ty = url.searchParams.get("type") || "", q = (url.searchParams.get("q") || "").trim();
  const page = Math.max(1, int(url.searchParams.get("page"), 1)), size = 20;
  const w = [], b = [];
  if (st) { w.push("o.status=?"); b.push(st); }
  if (ty) { w.push("o.type=?"); b.push(ty); }
  if (q) {
    w.push("(o.id=? OR o.user_id=? OR u.username LIKE ? OR u.first_name LIKE ?)");
    b.push(int(q, -1), int(q, -1), `%${q.replace(/^@/, "")}%`, `%${q}%`);
  }
  const where = w.length ? "WHERE " + w.join(" AND ") : "";
  const [tot, rows] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) n FROM orders o LEFT JOIN users u ON u.id=o.user_id ${where}`).bind(...b),
    env.DB.prepare(`SELECT o.id,o.user_id,o.product_id,o.type,o.amount,o.status,o.created_at,o.decided_at,o.gb,o.days,o.panel_username,(o.receipt_file_id IS NOT NULL) has_receipt,
      u.first_name,u.username,p.name pname FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN products p ON p.id=o.product_id ${where}
      ORDER BY o.id DESC LIMIT ? OFFSET ?`).bind(...b, size, (page - 1) * size),
  ]);
  return json({ ok: true, total: tot.results[0].n, page, size, rows: rows.results });
});
R("GET", "/api/orders/:id/receipt", async ({ env, params, I }) => {
  const o = await env.DB.prepare("SELECT receipt_file_id FROM orders WHERE id=?").bind(params.id).first();
  if (!o?.receipt_file_id) return err("رسیدی ثبت نشده", 404);
  const f = await I.rawCall(env, "getFile", { file_id: o.receipt_file_id });
  if (!f.ok) return err(f.description || "خطا در گرفتن فایل از تلگرام", 502);
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("content-type") || "image/jpeg", "Cache-Control": "private, max-age=600" } });
});
R("POST", "/api/orders/:id/approve", async ({ env, params, I }) => {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(params.id).first();
  if (!order || order.status !== "pending") return err("این سفارش قبلا رسیدگی شده.");
  const r = await I.fulfillOrder(env, order);
  return r.ok ? json({ ok: true }) : err(I.reasonText(r));
});
R("POST", "/api/orders/:id/reject", async ({ env, params, I }) => {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(params.id).first();
  const rj = await env.DB.prepare("UPDATE orders SET status='rejected', decided_at=? WHERE id=? AND status='pending'").bind(Date.now(), params.id).run();
  if (!order || !(rj.meta && rj.meta.changes > 0)) return err("این سفارش قبلا رسیدگی شده.");
  await I.sendMessage(env, order.user_id, `❌ رسید سفارش #${order.id} تایید نشد. برای پیگیری با پشتیبانی تماس بگیر.`);
  await I.logEvent(env, "receipt", `❌ <b>رسید رد شد</b> (سفارش #${order.id}) — از پنل وب\n👤 ${await I.logUserTag(env, order.user_id)}\n💵 ${I.fmtMoney(order.amount)}`);
  return json({ ok: true });
});

// ---------- کاربران ----------
R("GET", "/api/users", async ({ env, url }) => {
  const q = (url.searchParams.get("q") || "").trim(), f = url.searchParams.get("f") || "";
  const page = Math.max(1, int(url.searchParams.get("page"), 1)), size = 20;
  const w = [], b = [];
  if (q) { w.push("(id=? OR username LIKE ? OR first_name LIKE ?)"); b.push(int(q, -1), `%${q.replace(/^@/, "")}%`, `%${q}%`); }
  if (f === "banned") w.push("is_banned=1");
  if (f === "rich") w.push("wallet_balance>0");
  const where = w.length ? "WHERE " + w.join(" AND ") : "";
  const order = f === "rich" ? "wallet_balance DESC" : "last_seen DESC";
  const [tot, rows] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) n FROM users ${where}`).bind(...b),
    env.DB.prepare(`SELECT id,username,first_name,wallet_balance,referral_count,is_banned,registered,joined_at,last_seen FROM users ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...b, size, (page - 1) * size),
  ]);
  return json({ ok: true, total: tot.results[0].n, page, size, rows: rows.results });
});
R("GET", "/api/users/:id", async ({ env, params }) => {
  const [u, o] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM users WHERE id=?").bind(params.id),
    env.DB.prepare(`SELECT o.id,o.type,o.amount,o.status,o.created_at,p.name pname FROM orders o LEFT JOIN products p ON p.id=o.product_id WHERE o.user_id=? ORDER BY o.id DESC LIMIT 15`).bind(params.id),
  ]);
  if (!u.results[0]) return err("کاربر پیدا نشد", 404);
  return json({ ok: true, user: u.results[0], orders: o.results });
});
R("POST", "/api/users/:id/ban", async ({ env, params, body }) => {
  const b = await body();
  await env.DB.prepare("UPDATE users SET is_banned=? WHERE id=?").bind(b.banned ? 1 : 0, params.id).run();
  return json({ ok: true });
});
R("POST", "/api/users/:id/wallet", async ({ env, params, body, I, session, request }) => {
  const b = await body();
  const delta = Math.round(num(b.delta, 0));
  if (!delta) return err("مبلغ نامعتبره");
  const before = await env.DB.prepare("SELECT wallet_balance FROM users WHERE id=?").bind(params.id).first();
  if (!before) return err("کاربر پیدا نشد", 404);
  const r = await env.DB.prepare("UPDATE users SET wallet_balance = MAX(0, wallet_balance + ?) WHERE id=?").bind(delta, params.id).run();
  if (!(r.meta && r.meta.changes > 0)) return err("موجودی تغییر نکرد", 409);
  if (b.notify) {
    await I.sendMessage(env, params.id, delta > 0 ? `💰 ${I.fmtMoney(delta)} به کیف پول شما اضافه شد.` : `💳 ${I.fmtMoney(-delta)} از کیف پول شما کم شد.`);
  }
  const u = await env.DB.prepare("SELECT wallet_balance FROM users WHERE id=?").bind(params.id).first();
  await env.DB.prepare("INSERT INTO transactions(user_id,type,amount,balance_after,note,admin_id,created_at) VALUES(?,?,?,?,?,?,?)")
    .bind(params.id,"wallet_adjustment",u.wallet_balance-Number(before.wallet_balance||0),u.wallet_balance,str(b.note||"تغییر موجودی از پنل",250),session?.u||null,Date.now()).run();
  await env.DB.prepare("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details,ip,created_at) VALUES(?,?,?,?,?,?,?)")
    .bind(session?.u||null,"wallet.adjust","user",params.id,`delta=${delta};balance=${u.wallet_balance}`,clientIp(request),Date.now()).run();
  return json({ ok: true, balance: u.wallet_balance });
});
R("POST", "/api/users/:id/message", async ({ env, params, body, I }) => {
  const b = await body();
  const text = str(b.text, 3800).trim();
  if (!text) return err("متن خالیه");
  const r = await I.sendMessage(env, params.id, text);
  return r.ok ? json({ ok: true }) : err(r.description || "ارسال نشد");
});

// ---------- دسته‌بندی‌ها ----------
R("GET", "/api/categories", async ({ env, I }) => {
  await I.ensureCatSchema(env);
  const { results } = await env.DB.prepare(`SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id) products FROM categories c ORDER BY sort_order, id`).all();
  return json({ ok: true, rows: results });
});
R("POST", "/api/categories", async ({ env, body, I }) => {
  await I.ensureCatSchema(env);
  const b = await body();
  const name = str(b.name, 80).trim();
  if (!name) return err("نام دسته الزامیه");
  if (b.id) {
    await env.DB.prepare("UPDATE categories SET name=?, enabled=?, sort_order=? WHERE id=?").bind(name, b.enabled === false || b.enabled === 0 ? 0 : 1, int(b.sort_order), b.id).run();
    return json({ ok: true, id: b.id });
  }
  const r = await env.DB.prepare("INSERT INTO categories (name, enabled, sort_order, created_at) VALUES (?,1,?,?)").bind(name, int(b.sort_order), Date.now()).run();
  return json({ ok: true, id: r.meta.last_row_id });
});
R("DELETE", "/api/categories/:id", async ({ env, params }) => {
  await env.DB.batch([
    env.DB.prepare("UPDATE products SET category_id=NULL WHERE category_id=?").bind(params.id),
    env.DB.prepare("DELETE FROM categories WHERE id=?").bind(params.id),
  ]);
  return json({ ok: true });
});

// ---------- محصولات ----------
R("GET", "/api/products", async ({ env, I }) => {
  await I.ensureCatSchema(env);
  await healCustomProducts(env).catch(() => {});
  const { results } = await env.DB.prepare(`SELECT p.*, pn.name panel_name, c.name category_name, COALESCE(s.avail,0) avail, COALESCE(s.used,0) used
    FROM products p LEFT JOIN panels pn ON pn.id=p.panel_id LEFT JOIN categories c ON c.id=p.category_id
    LEFT JOIN (SELECT product_id, SUM(is_used=0) avail, SUM(is_used=1) used FROM configs GROUP BY product_id) s ON s.product_id=p.id ORDER BY p.id DESC`).all();
  return json({ ok: true, rows: results.map((r) => ({ ...r, custom: safeJson(r.custom, null) })) });
});
R("POST", "/api/products", async ({ env, body, I }) => {
  await I.ensureCatSchema(env);
  const b = await body();
  const name = str(b.name, 120).trim();
  if (!name) return err("نام محصول الزامیه");
  const price = Math.round(num(b.price, 0));
  if (price < 0) return err("قیمت منفی نمیشه");
  if (b.is_trial && b.custom) return err("محصول حجم دلخواه نمی‌تونه تست رایگان باشه.");
  let custom = null, ck = null;
  if (b.custom) {
    const c = b.custom;
    const k = { min_gb: num(c.min_gb), max_gb: num(c.max_gb), min_days: int(c.min_days), max_days: int(c.max_days), price_per_gb: num(c.price_per_gb), price_per_day: num(c.price_per_day) };
    if (k.min_gb <= 0 || k.max_gb < k.min_gb) return err("بازه گیگ نامعتبره");
    if (k.min_days < 1 || k.max_days < k.min_days) return err("بازه روز نامعتبره");
    if (k.price_per_gb < 0 || k.price_per_day < 0) return err("قیمت‌ها منفی نمیشن");
    if (Math.round(k.min_gb * k.price_per_gb + k.min_days * k.price_per_day) <= 0) return err("قیمت کمترین بسته صفر میشه");
    custom = JSON.stringify(k);
    ck = k;
  }
  // محصول حجم‌دلخواه: مثل خود ربات، قیمت = کمترین بسته (برچسب «از X تومان»)، مدت = کمترین روز، حجم = کمترین گیگ
  const vals = [name, ck ? Math.round(ck.min_gb * ck.price_per_gb + ck.min_days * ck.price_per_day) : price, ck ? ck.min_days : int(b.duration_days, 30), str(b.description, 1500), b.is_trial ? 1 : 0, b.enabled === false || b.enabled === 0 ? 0 : 1,
    b.panel_id ? int(b.panel_id) : null, ck ? ck.min_gb : num(b.data_limit_gb, 0), custom, b.category_id ? int(b.category_id) : null];
  if (b.is_trial) await env.DB.prepare("UPDATE products SET is_trial=0 WHERE is_trial=1").run(); // فقط یک محصول تست
  if (b.id) {
    await env.DB.prepare(`UPDATE products SET name=?, price=?, duration_days=?, description=?, is_trial=?, enabled=?, panel_id=?, data_limit_gb=?, custom=?, category_id=? WHERE id=?`).bind(...vals, b.id).run();
    return json({ ok: true, id: b.id });
  }
  const r = await env.DB.prepare(`INSERT INTO products (name, price, duration_days, description, is_trial, enabled, panel_id, data_limit_gb, custom, category_id) VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(...vals).run();
  return json({ ok: true, id: r.meta.last_row_id });
});
R("DELETE", "/api/products/:id", async ({ env, params }) => {
  await env.DB.batch([env.DB.prepare("DELETE FROM products WHERE id=?").bind(params.id), env.DB.prepare("DELETE FROM configs WHERE product_id=?").bind(params.id)]);
  return json({ ok: true });
});
R("GET", "/api/products/:id/configs", async ({ env, params }) => {
  const { results } = await env.DB.prepare("SELECT id, config_text, is_used, assigned_to FROM configs WHERE product_id=? ORDER BY is_used, id LIMIT 200").bind(params.id).all();
  return json({ ok: true, rows: results });
});
R("POST", "/api/products/:id/configs", async ({ env, params, body }) => {
  const b = await body();
  const lines = str(b.text, 600000).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 1000);
  if (!lines.length) return err("هیچ کانفیگی وارد نشده");
  const stmts = [];
  for (let i = 0; i < lines.length; i += 40) {
    const chunk = lines.slice(i, i + 40);
    stmts.push(env.DB.prepare(`INSERT INTO configs (product_id, config_text) VALUES ${chunk.map(() => "(?,?)").join(",")}`).bind(...chunk.flatMap((l) => [params.id, l])));
  }
  await env.DB.batch(stmts);
  return json({ ok: true, added: lines.length });
});
R("DELETE", "/api/configs/:id", async ({ env, params }) => {
  await env.DB.prepare("DELETE FROM configs WHERE id=? AND is_used=0").bind(params.id).run();
  return json({ ok: true });
});

// ---------- پنل‌های VPN ----------
const maskPanel = (r) => {
  const { password, api_token, extra, ...rest } = r;
  return { ...rest, extra: safeJson(extra), has_password: !!password, has_token: !!api_token };
};
R("GET", "/api/vpnpanels", async ({ env, I }) => {
  const { results } = await env.DB.prepare("SELECT *, (SELECT COUNT(*) FROM products WHERE panel_id=panels.id) products FROM panels ORDER BY id DESC").all();
  return json({ ok: true, types: I.PANEL_TYPES, rows: results.map(maskPanel) });
});
R("POST", "/api/vpnpanels", async ({ env, body, I }) => {
  const b = await body();
  const type = str(b.type, 20);
  if (!I.PANEL_TYPES[type]) return err("نوع پنل نامعتبره");
  const name = str(b.name, 80).trim(), base_url = str(b.base_url, 300).trim().replace(/\/+$/, "");
  if (!name) return err("نام پنل الزامیه");
  if (!/^https?:\/\//i.test(base_url)) return err("آدرس پنل باید با http:// یا https:// شروع بشه");
  if (I.isIpHost(base_url)) return err("آدرس پنل IP خامه. Cloudflare Workers اجازه اتصال مستقیم به IP نمیده (خطای 1003)؛ باید یه دامنه (با SSL) برای پنل بدی (Cloudflare Tunnel یا Nginx/Caddy روی 443).");
  const x = b.extra || {};
  const extra = {};
  const sub = str(x.sub_base, 300).trim().replace(/\/+$/, "");
  if (sub) extra.sub_base = sub;
  if (x.flow) extra.flow = str(x.flow, 60).trim();
  if (type === "marzban" && x.protocols) {
    const arr = (Array.isArray(x.protocols) ? x.protocols : String(x.protocols).split(",")).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (arr.some((s) => !["vless", "vmess", "trojan", "shadowsocks"].includes(s))) return err("پروتکل نامعتبره");
    if (arr.length) extra.protocols = arr;
  }
  if (type === "pasarguard" && x.group_ids) {
    const arr = (Array.isArray(x.group_ids) ? x.group_ids : String(x.group_ids).split(",")).map((s) => int(s)).filter((n) => n > 0);
    if (arr.length) extra.group_ids = arr;
  }
  if (type === "sanaei") {
    if (!int(x.inbound_id)) return err("آیدی اینباند (عدد) الزامیه");
    extra.inbound_id = int(x.inbound_id);
    if (!/^https?:\/\//i.test(sub)) return err("آدرس ساب (با http/https) الزامیه");
  }
  let old = null;
  if (b.id) old = await env.DB.prepare("SELECT * FROM panels WHERE id=?").bind(b.id).first();
  const username = str(b.username, 120).trim();
  const password = b.password ? str(b.password, 200) : old?.password || "";
  const token = b.clear_token ? "" : b.api_token ? str(b.api_token, 400) : old?.api_token || "";
  if (!token && (!username || !password)) return err("یوزرنیم و پسورد الزامیه (یا توکن API برای سنایی)");
  const enabled = b.enabled === false || b.enabled === 0 ? 0 : 1;
  let id = b.id;
  if (old) {
    await env.DB.prepare("UPDATE panels SET name=?, type=?, base_url=?, username=?, password=?, api_token=?, extra=?, enabled=? WHERE id=?")
      .bind(name, type, base_url, username, password, token, JSON.stringify(extra), enabled, b.id).run();
  } else {
    const r = await env.DB.prepare("INSERT INTO panels (name,type,base_url,username,password,api_token,extra,enabled) VALUES (?,?,?,?,?,?,?,?)")
      .bind(name, type, base_url, username, password, token, JSON.stringify(extra), enabled).run();
    id = r.meta.last_row_id;
  }
  I.clearPanelCache();
  return json({ ok: true, id });
});
R("DELETE", "/api/vpnpanels/:id", async ({ env, params, I }) => {
  await env.DB.batch([env.DB.prepare("UPDATE products SET panel_id=NULL WHERE panel_id=?").bind(params.id), env.DB.prepare("DELETE FROM panels WHERE id=?").bind(params.id)]);
  I.clearPanelCache();
  return json({ ok: true });
});
R("POST", "/api/vpnpanels/:id/test", async ({ env, params, I }) => {
  const pn = await I.getPanel(env, params.id);
  if (!pn) return err("پنل پیدا نشد", 404);
  try {
    return json({ ok: true, message: await I.panelTest(pn) });
  } catch (e) {
    return err(String(e?.message || e));
  }
});

// ---------- تنظیمات ----------
const SIMPLE_KEYS = { bot_off_text: 500, card_number: 60, card_holder: 80, support_text: 3500, tutorial_text: 3500, bot_display_name: 80 };
R("GET", "/api/settings", async ({ env, I }) => {
  const g = (k, d = "") => I.getSetting(env, k, d);
  const [ui, log, wheel] = await Promise.all([I.loadUiCfg(env), I.getLogCfg(env), I.getWheelPrizes(env)]);
  const { results: channels } = await env.DB.prepare("SELECT ref, title FROM channels").all();
  let secret = env.SMS_SECRET || "";
  if (secret.length < 16) secret = newSecret();
  // کلید همیشه توی دیتابیس هم ذخیره میشه تا همراه بکاپ منتقل بشه
  if ((await I.getSetting(env, "pay_secret", "")) !== secret) await I.setSetting(env, "pay_secret", secret);
  const lim = topupLimits(env);
  return json({
    ok: true,
    pay: {
      on: env.PAY_OFF !== "1", sender: env.BANK_SENDER || "", unit: String(env.SMS_UNIT || 10), min: lim.min, max: lim.max,
      url: ORIGIN ? `${ORIGIN}/sms` : "", headers: JSON.stringify({ "X-Secret": secret }),
    },
    simple: {
      card_number: await g("card_number"), card_holder: await g("card_holder"), support_text: await g("support_text"),
      tutorial_text: await g("tutorial_text"), bot_display_name: await g("bot_display_name", "ربات فروش کانفیگ"),
      referral_percent: await g("referral_percent", "10"), bot_off_text: await g("bot_off_text"),
    },
    wheel,
    ui: {
      menu: ui.menu, roles: ui.roles, rules_enabled: ui.rules_enabled !== false, rules_text: ui.rules_text || "", rules_btn: ui.rules_btn || "",
      qr_enabled: ui.qr_enabled !== false, ext_verify: ui.ext_verify !== false, transfer_enabled: ui.transfer_enabled !== false,
      features: { coupons: ui.features?.coupons !== false, wheel: ui.features?.wheel !== false, referrals: ui.features?.referrals !== false, tickets: ui.features?.tickets !== false },
      welcome_text: ui.welcome_text || "", welcome_back_text: ui.welcome_back_text || "",
      layout: Array.isArray(ui.layout) ? ui.layout : null,
      miniapp: { ...miniappCfg(ui), url: ORIGIN ? `${ORIGIN}/app` : "", https: ORIGIN.startsWith("https://"), accents: MINIAPP_ACCENTS },
    },
    defaults: { layout: I.DEFAULT_MENU_LAYOUT, rules_text: I.DEFAULT_RULES_TEXT, rules_btn: I.DEFAULT_RULES_BTN, welcome_text: I.DEFAULT_WELCOME_TEXT, welcome_back_text: I.DEFAULT_WELCOME_BACK_TEXT, menu: I.MENU_ITEMS },
    log: { chat_id: log.chat_id, off: log.off, topics: Object.entries(I.LOG_TOPICS).map(([k, v]) => ({ key: k, label: v.label })) },
    channels,
  });
});

const TG_HTML_OK = /^(?:[^<]|<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a(?: href="[^"]*")?|tg-spoiler|blockquote)>)*$/;
R("POST", "/api/settings", async ({ env, body, I, session }) => {
  const b = await body();
  let menuToggle = null; // اگه وضعیت مینی‌اپ عوض شد، دکمه‌ی منوی تلگرام هم به‌روز میشه
  if (b.pay) {
    const p = b.pay, min = Math.round(num(p.min)), max = Math.round(num(p.max));
    if (!(min >= 1000 && max >= min)) return err("حداقل شارژ باید از ۱۰۰۰ تومان بیشتر و از حداکثر کمتر باشه");
    await I.setSetting(env, "pay_on", p.on ? "1" : "0");
    await I.setSetting(env, "pay_sender", str(p.sender, 40).trim());
    await I.setSetting(env, "pay_unit", String(p.unit) === "1" ? "1" : "10");
    await I.setSetting(env, "topup_min", String(min));
    await I.setSetting(env, "topup_max", String(max));
    if (p.new_secret) await I.setSetting(env, "pay_secret", newSecret());
  }
  if (b.simple) {
    for (const [k, max] of Object.entries(SIMPLE_KEYS)) if (k in b.simple) await I.setSetting(env, k, str(b.simple[k], max));
    if ("referral_percent" in b.simple) {
      const n = num(b.simple.referral_percent, -1);
      if (n < 0 || n > 100) return err("درصد کمیسیون باید بین ۰ تا ۱۰۰ باشه");
      await I.setSetting(env, "referral_percent", String(n));
    }
  }
  if (Array.isArray(b.wheel)) {
    const w = b.wheel.map((x) => ({ label: str(x.label, 60).trim(), amount: Math.max(0, Math.round(num(x.amount))), weight: Math.max(0, num(x.weight)) })).filter((x) => x.label);
    if (!w.length) return err("حداقل یک جایزه لازمه");
    // انتخابگر ربات وزن ۰ رو ۱ حساب می‌کنه ((p.weight || 1))؛ پس وزن صفر معنی «غیرفعال» نمیده و نباید ذخیره بشه
    if (w.some((x) => !(x.weight > 0))) return err("وزن هر جایزه باید بیشتر از صفر باشه. برای حذف یک جایزه، خودش رو پاک کن.");
    await I.setSetting(env, "wheel_prizes", JSON.stringify(w));
  }
  if (b.ui) {
    const cfg = await I.loadUiCfg(env);
    const u = b.ui;
    if (u.menu && typeof u.menu === "object") {
      for (const [key, v] of Object.entries(u.menu)) {
        const def = I.MENU_ITEMS.find((m) => m.key === key);
        if (!def) continue;
        const cur = { ...(cfg.menu[key] || {}) };
        if ("label" in v) { const l = str(v.label, 60).trim(); if (l && l !== def.label) { if (cur.label && cur.label !== l) cur.aliases = [...new Set([...(cur.aliases || []), cur.label])].slice(-5); cur.label = l; } else delete cur.label; }
        if ("style" in v) { if (v.style && v.style !== def.style && I.VALID_STYLES.includes(v.style)) cur.style = v.style; else delete cur.style; }
        if ("hidden" in v) { if (v.hidden && key !== "admin") cur.hidden = true; else delete cur.hidden; }
        if (Object.keys(cur).length) cfg.menu[key] = cur; else delete cfg.menu[key];
      }
    }
    if ("layout" in u) {
      if (u.layout === null) delete cfg.layout;
      else {
        const keys = I.MENU_ITEMS.map((m) => m.key);
        if (!Array.isArray(u.layout) || u.layout.length > 14) return err("چیدمان نامعتبره");
        const seen = new Set(), rows = [];
        for (const r of u.layout) {
          if (!Array.isArray(r) || r.length > 8) return err("هر ردیف حداکثر ۸ دکمه می‌تونه داشته باشه.");
          const row = [];
          for (const k of r) {
            if (!keys.includes(k) || seen.has(k)) return err("دکمه‌ی نامعتبر یا تکراری توی چیدمان.");
            seen.add(k);
            row.push(k);
          }
          if (row.length) rows.push(row);
        }
        for (const k of keys) if (!seen.has(k)) rows.push([k]); // دکمه‌ای که جا نشده آخر میاد
        if (JSON.stringify(rows) === JSON.stringify(I.DEFAULT_MENU_LAYOUT)) delete cfg.layout;
        else cfg.layout = rows;
      }
    }
    if (u.roles && typeof u.roles === "object") {
      for (const r of ["primary", "success", "danger"]) if (r in u.roles) { if (I.VALID_STYLES.includes(u.roles[r]) && u.roles[r] !== r) cfg.roles[r] = u.roles[r]; else delete cfg.roles[r]; }
    }
    if ("rules_enabled" in u) cfg.rules_enabled = !!u.rules_enabled;
    if ("qr_enabled" in u) cfg.qr_enabled = !!u.qr_enabled;
    if ("ext_verify" in u) cfg.ext_verify = !!u.ext_verify;
    if ("transfer_enabled" in u) cfg.transfer_enabled = !!u.transfer_enabled;
    if (u.features && typeof u.features === "object") { cfg.features = { ...(cfg.features || {}) }; for (const k of ["coupons","wheel","referrals","tickets"]) if (k in u.features) cfg.features[k] = !!u.features[k]; }
    if (u.miniapp && typeof u.miniapp === "object") {
      const m = u.miniapp, cur = miniappCfg(cfg), wasOn = cur.enabled;
      const next = { ...cur };
      if ("enabled" in m) next.enabled = !!m.enabled;
      if ("accent" in m) { if (!MINIAPP_ACCENTS.includes(m.accent)) return err("رنگ نامعتبره"); next.accent = m.accent; }
      if ("title" in m) next.title = str(m.title, 40).trim();
      if ("banner" in m) next.banner = str(m.banner, 200).trim();
      if (m.sections && typeof m.sections === "object") for (const k of ["shop", "wallet", "referral", "support"]) if (k in m.sections) next.sections[k] = !!m.sections[k];
      if (next.enabled && !ORIGIN.startsWith("https://")) return err("مینی‌اپ فقط روی آدرس https کار می‌کنه (تلگرام آدرس http رو قبول نمی‌کنه).");
      cfg.miniapp = next;
      menuToggle = next.enabled !== wasOn || ("title" in m && next.enabled) ? next : null;
    }
    if ("rules_btn" in u) { const t = str(u.rules_btn, 60).trim(); if (t && t !== I.DEFAULT_RULES_BTN) cfg.rules_btn = t; else delete cfg.rules_btn; }
    if ("rules_text" in u) {
      const t = str(u.rules_text, 3500).trim();
      if (t && t !== I.DEFAULT_RULES_TEXT) {
        if (!TG_HTML_OK.test(t)) return err("متن قوانین HTML نامعتبر داره (فقط b, i, u, s, code, pre, a, blockquote مجازه).");
        cfg.rules_text = t;
      } else delete cfg.rules_text;
    }
    for (const [k, def] of [["welcome_text", I.DEFAULT_WELCOME_TEXT], ["welcome_back_text", I.DEFAULT_WELCOME_BACK_TEXT]]) {
      if (k in u) {
        const t = str(u[k], 1500).trim();
        if (t && t !== def) {
          if (!TG_HTML_OK.test(t)) return err("متن خوش‌آمد HTML نامعتبر داره.");
          cfg[k] = t;
        } else delete cfg[k];
      }
    }
    await I.saveUiCfg(env, cfg);
  }
  let menuButton = null;
  if (menuToggle) menuButton = await applyMenuButton(env, I, menuToggle);
  if (b.log) {
    const cfg = await I.getLogCfg(env);
    if (Array.isArray(b.log.off)) cfg.off = b.log.off.filter((k) => I.LOG_TOPICS[k]);
    if ("chat_id" in b.log) {
      if (b.log.chat_id === null || b.log.chat_id === "") { cfg.chat_id = null; cfg.topics = {}; }
      else { const c = int(b.log.chat_id, 0); if (!c) return err("آیدی گروه نامعتبره (مثل -1001234567890)"); if (c !== cfg.chat_id) cfg.topics = {}; cfg.chat_id = c; }
    }
    await I.saveLogCfg(env, cfg);
    if (b.log.test) for (const k of Object.keys(I.LOG_TOPICS)) await I.logEvent(env, k, `🧪 پیام تست از پنل وب — ${I.LOG_TOPICS[k].label}`);
  }
  if (b.rules_preview) {
    const cfg = await I.loadUiCfg(env);
    const to = session.u || adminList(env)[0];
    const text = str(b.rules_preview_text || cfg.rules_text || I.DEFAULT_RULES_TEXT, 3500);
    if (!TG_HTML_OK.test(text)) return err("HTML نامعتبره");
    const r = await I.rawCall(env, "sendMessage", { chat_id: to, text, parse_mode: "HTML" });
    if (!r.ok) return err(r.description || "تلگرام متن رو نپذیرفت");
  }
  return json({ ok: true, menuButton });
});
R("POST", "/api/channels", async ({ env, body }) => {
  const b = await body();
  const ref = str(b.ref, 80).trim();
  if (!/^@[A-Za-z0-9_]{4,}$/.test(ref) && !/^-100\d+$/.test(ref)) return err("آیدی کانال باید مثل @mychannel یا -100123... باشه");
  await env.DB.prepare("INSERT INTO channels (ref,title) VALUES (?,?) ON CONFLICT(ref) DO UPDATE SET title=excluded.title").bind(ref, str(b.title, 80).trim() || ref).run();
  return json({ ok: true });
});
R("DELETE", "/api/channels", async ({ env, url }) => {
  await env.DB.prepare("DELETE FROM channels WHERE ref=?").bind(url.searchParams.get("ref") || "").run();
  return json({ ok: true });
});

// دکمه‌ی آبی کنار نوار پیام ربات: مینی‌اپ روشن → web_app، خاموش → حالت پیش‌فرض
async function applyMenuButton(env, I, mc) {
  try {
    const menu_button = mc.enabled
      ? { type: "web_app", text: mc.title ? mc.title.slice(0, 16) : "📱 باز کردن", web_app: { url: `${ORIGIN}/app` } }
      : { type: "default" };
    const r = await I.rawCall(env, "setChatMenuButton", { menu_button });
    return r.ok ? { ok: true } : { ok: false, error: r.description || "تلگرام نپذیرفت" };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
R("POST", "/api/miniapp/apply", async ({ env, I }) => {
  const mc = miniappCfg(await I.loadUiCfg(env));
  if (mc.enabled && !ORIGIN.startsWith("https://")) return err("آدرس https مشخص نیست.");
  const r = await applyMenuButton(env, I, mc);
  return r.ok ? json({ ok: true }) : err(r.error);
});
// ---------- خاموش/روشن‌کردن ربات ----------
R("POST", "/api/bot/power", async ({ env, body, I, session }) => {
  const b = await body();
  const on = b.enabled !== false;
  if ("text" in b) await I.setSetting(env, "bot_off_text", str(b.text, 500).trim());
  await I.setSetting(env, "bot_enabled", on ? "1" : "0");
  await I.logEvent(env, "errors", `${on ? "🟢 <b>ربات روشن شد</b>" : "🔴 <b>ربات خاموش شد</b>"} (از پنل وب)\n👤 ${session.u ? await I.logUserTag(env, session.u) : "ورود با رمز پنل"}`);
  return json({ ok: true, enabled: on });
});

// ---------- پیام همگانی (موتور خود ربات: کار پایدار، قابل ادامه بعد از ری‌استارت، با رعایت سرعت تلگرام) ----------
const jobView = (raw) => {
  const j = safeJson(raw, null);
  return j ? { total: j.total, sent: j.sent, failed: j.failed, blocked: j.blocked, started: j.started, text: String(j.text || "").slice(0, 200) } : null;
};
R("GET", "/api/broadcast", async ({ env, I }) => json({ ok: true, job: jobView(await I.stateGet(env, "bc:job")), serverLoop: typeof env.kickBroadcast === "function" }));
R("POST", "/api/broadcast", async ({ env, body, I, session }) => {
  const b = await body();
  const text = str(b.text, 3800).trim();
  if (!text) return err("متن خالیه");
  const me = session.u || int(adminList(env)[0]);
  if (b.test) {
    const r = await I.sendMessage(env, me, text);
    return r.ok ? json({ ok: true }) : err(r.description || "ارسال نشد (متن نامعتبر؟)");
  }
  const r = await I.startBroadcast(env, me, me, text);
  if (r.error) return err(r.error);
  if (typeof env.kickBroadcast === "function") env.kickBroadcast(); // Railway: کار پس‌زمینه تا آخر
  else await I.runBroadcastTick(env, { maxSends: 40 }); // Cloudflare: ۴۰ تا همین الان، بقیه با «tick»های پنل/Cron
  return json({ ok: true, total: r.total, job: jobView(await I.stateGet(env, "bc:job")) });
});
// Cloudflare: پنل بعد از شروع، مدام این رو صدا می‌زنه تا کار سریع‌تر از Cron هر‌دقیقه جلو بره
R("POST", "/api/broadcast/tick", async ({ env, I }) => {
  if (typeof env.kickBroadcast === "function") env.kickBroadcast();
  else await I.runBroadcastTick(env, { maxSends: 40 });
  return json({ ok: true, job: jobView(await I.stateGet(env, "bc:job")) });
});
R("POST", "/api/broadcast/stop", async ({ env, I }) => json({ ok: true, stopped: await I.stopBroadcast(env) }));

// ---------- مصرف و سلامت ----------
R("GET", "/api/usage", async ({ env, url }) => {
  const fresh = url.searchParams.get("fresh") === "1";
  const lite = url.searchParams.get("lite") === "1"; // نسخه‌ی سبک برای هدر (بدون شمارش جدول‌ها و بدون API کلادفلر)
  const out = { ok: true, runtime: env.RUNTIME === "node" ? "railway" : "cloudflare", optimizer: { ...optStats }, kvBound: !!env.KV };
  if (lite) return json(out);
  const UT = TABLES.filter((t) => t !== "state");
  const tableCounts = await env.DB.batch(UT.map((t) => env.DB.prepare(`SELECT COUNT(*) n FROM ${t}`)));
  out.tables = Object.fromEntries(UT.map((t, i) => [t, tableCounts[i].results[0].n]));
  if (env.RUNTIME === "node") {
    out.node = typeof env.RUNTIME_STATS === "function" ? await env.RUNTIME_STATS() : {};
  } else if (cfConfigured(env)) {
    if (fresh) dropCache("cfusage");
    out.cf = await cacheJson(env, "cfusage", 300, () => cfUsage(env));
  } else {
    out.cf = null;
  }
  return json(out);
});
R("POST", "/api/cache/clear", async ({ env, I }) => {
  await invalidateSettings(env);
  dropCache("cfusage");
  I.clearPanelCache();
  return json({ ok: true });
});

// ---------- بکاپ / بازیابی ----------
async function liveColumns(env, table) {
  const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  return results.map((r) => r.name);
}
R("GET", "/api/backup/meta", async ({ env, I }) => {
  await I.ensureCatSchema(env);
  const counts = await env.DB.batch(TABLES.map((t) => env.DB.prepare(`SELECT COUNT(*) n FROM ${t} ${tFilter(t)}`)));
  const nightly = int(await I.stateGet(env, "backup_last").then((v) => (v ? Date.parse(v) : 0)).catch(() => 0));
  return json({ ok: true, nightly: nightly || null, tables: TABLES.map((t, i) => ({ name: t, rows: counts[i].results[0].n })), version: VERSION, runtime: env.RUNTIME === "node" ? "railway" : "cloudflare" });
});
R("GET", "/api/backup/table", async ({ env, url }) => {
  const name = url.searchParams.get("name");
  if (!TABLES.includes(name)) return err("جدول نامعتبره");
  const offset = Math.max(0, int(url.searchParams.get("offset"))), limit = Math.min(1000, Math.max(1, int(url.searchParams.get("limit"), 500)));
  const columns = await liveColumns(env, name);
  const { results } = await env.DB.prepare(`SELECT * FROM ${name} ${tFilter(name)} ORDER BY rowid LIMIT ? OFFSET ?`).bind(limit, offset).all();
  return json({ ok: true, columns, rows: results.map((r) => columns.map((c) => r[c] ?? null)), done: results.length < limit });
});
R("POST", "/api/restore", async ({ env, body, I }) => {
  const b = await body();
  const t = b.table;
  if (!TABLES.includes(t)) return err("جدول نامعتبره");
  await I.ensureCatSchema(env);
  const live = await liveColumns(env, t);
  const cols = (Array.isArray(b.columns) ? b.columns : []).map((c, i) => [c, i]).filter(([c]) => live.includes(c));
  if (!cols.length) return err("ستون‌های جدول با دیتابیس نمیخونه");
  const stmts = [];
  if (b.first && b.mode !== "merge") stmts.push(env.DB.prepare(`DELETE FROM ${t} ${tFilter(t)}`));
  let rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 100);
  if (t === "settings") {
    // کلیدهای نصب‌کننده هیچ‌وقت از فایل بکاپ نوشته نمیشن
    const ki = cols.find(([c]) => c === "key")?.[1];
    if (ki !== undefined) rows = rows.filter((r) => !String(r[ki] ?? "").startsWith("install_"));
  }
  const sql = `INSERT OR REPLACE INTO ${t} (${cols.map(([c]) => c).join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
  for (const r of rows) stmts.push(env.DB.prepare(sql).bind(...cols.map(([, i]) => (r[i] === undefined ? null : r[i]))));
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, inserted: rows.length });
});
const whoTagEarly = (...a) => whoTag(...a);
R("POST", "/api/restore/finish", async ({ env, body, I, session }) => {
  const b = await body();
  await invalidateSettings(env);
  I.clearPanelCache();
  await I.logEvent(env, "backup", `♻️ <b>بازیابی بکاپ انجام شد</b>\n👤 ${await whoTagEarly(I, env, session)}\n🔁 حالت: ${b.mode === "merge" ? "ادغام" : "جایگزینی کامل"}\n📦 ${int(b.tables).toLocaleString("fa-IR")} جدول · ${int(b.rows).toLocaleString("fa-IR")} ردیف`);
  return json({ ok: true });
});

// بکاپ SQL فشرده (همون فرمت بکاپ شبانه‌ی ربات؛ با wrangler d1 execute یا import-sql هم قابل بازیابیه)
R("GET", "/api/backup/sql", async ({ env, I }) => {
  const { sql } = await I.dumpDatabaseSql(env);
  const gz = await I.gzipText(sql);
  const name = `backup-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.sql.gz`;
  return new Response(gz, { headers: { "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" } });
});
// ارسال بکاپ همین الان به تاپیک «💾 بکاپ» گروه گزارش (یا پیوی ادمین‌ها اگه گروه وصل نیست)
R("POST", "/api/backup/telegram", async ({ env, I }) => {
  const r = await I.sendBackupToLog(env, { auto: false });
  return r.ok ? json({ ok: true }) : err(r.error || "ارسال نشد");
});
// بازیابی دامپ SQL (.sql / .sql.gz) — فقط روی Railway/Node
R("POST", "/api/restore/sql", async ({ env, request, I, session }) => {
  if (typeof env.RESTORE_SQL !== "function") return err("بازیابی فایل SQL از پنل فقط روی Railway ممکنه. روی Cloudflare از «بازیابی بکاپ JSON» یا دستور wrangler d1 execute استفاده کن.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return err("فایل خالیه");
  const result = await env.RESTORE_SQL(bytes);
  await invalidateSettings(env);
  I.clearPanelCache();
  await I.logEvent(env, "backup", `♻️ <b>بازیابی بکاپ SQL از پنل وب</b>\n👤 ${await whoTag(I, env, session)}\n📦 ${Object.values(result).filter((v) => typeof v === "number").reduce((n, v) => n + v, 0).toLocaleString("fa-IR")} ردیف`);
  return json({ ok: true, restored: result });
});
const whoTag = async (I, env, session) => (session.u ? await I.logUserTag(env, session.u) : "ورود با رمز پنل");
R("POST", "/api/backup/log", async ({ env, body, I, session }) => {
  const b = await body();
  if (b.action === "download") {
    await I.logEvent(env, "backup", `📥 <b>بکاپ از پنل وب دانلود شد</b> (${b.kind === "sql" ? "SQL" : "JSON"})\n👤 ${await whoTag(I, env, session)}`);
  }
  return json({ ok: true });
});

// پاکسازی توکن‌های ورود و شمارنده‌های تلاش ناموفق (روزی یک‌بار از بکاپ شبانه / تایمر سرور)
export async function runPanelCleanup(env) {
  await env.DB.prepare("DELETE FROM state WHERE (key LIKE 'plogin:%' OR key LIKE 'rl:%') AND updated_at < ?").bind(Date.now() - 86400000).run();
  await env.DB.prepare("DELETE FROM state WHERE key LIKE 'xfer:%' AND updated_at < ?").bind(Date.now() - 2 * 86400000).run();
  await env.DB.prepare("DELETE FROM state WHERE key LIKE 'offmsg:%' AND updated_at < ?").bind(Date.now() - 86400000).run(); // شمارنده‌ی روزانه‌ی انتقال سرویس
}

// ---------- اتصال و دسترسی (مقادیر ذخیره‌شده توسط نصب‌کننده) ----------
R("GET", "/api/install/info", async ({ env }) => {
  const from = env.__fromDb || [];
  const src = (k) => (from.includes(k) ? "db" : env[k] ? "env" : "none");
  return json({
    ok: true, admins: adminListI(env.ADMIN_IDS),
    sources: { BOT_TOKEN: src("BOT_TOKEN"), ADMIN_IDS: src("ADMIN_IDS"), PANEL_PASSWORD: env.PANEL_PASSWORD ? "env" : from.includes("PANEL_PASSWORD_HASH") ? "db" : "none" },
  });
});
R("POST", "/api/install/update", async ({ env, body, I }) => {
  const b = await body();
  const from = env.__fromDb || [];
  const cfg = await getInstallCfg(env, true);
  const changed = [];
  if (b.admins !== undefined) {
    if (!from.includes("ADMIN_IDS")) return err("آیدی ادمین‌ها از متغیر محیطی ADMIN_IDS میاد؛ از همون‌جا عوضش کن.");
    const ids = [...new Set((Array.isArray(b.admins) ? b.admins : String(b.admins).split(/[,\s،]+/)).map((x) => String(x).trim()).filter(Boolean))];
    if (!ids.length || ids.some((a) => !/^\d{5,15}$/.test(a))) return err("آیدی عددی ادمین‌ها نامعتبره (فقط عدد، حداقل یکی).");
    cfg.ADMIN_IDS = ids.join(",");
    changed.push("admins");
  }
  let relogin = false;
  if (b.password) {
    if (env.PANEL_PASSWORD) return err("رمز پنل از متغیر محیطی PANEL_PASSWORD میاد؛ از همون‌جا عوضش کن.");
    const pw = String(b.password);
    if (pw.length < 8 || pw.length > 200) return err("رمز باید حداقل ۸ کاراکتر باشه.");
    cfg.PANEL_PASSWORD_HASH = await hashPassword(pw);
    changed.push("password");
    relogin = true;
  }
  if (b.token) {
    if (!from.includes("BOT_TOKEN")) return err("توکن ربات از متغیر محیطی BOT_TOKEN میاد؛ از همون‌جا عوضش کن.");
    const token = String(b.token).trim();
    if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return err("فرمت توکن درست نیست.");
    const me = await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json().catch(() => ({}));
    if (!me.ok) return err(`تلگرام توکن رو نپذیرفت: ${me.description || "نامعتبر"}`);
    if (ORIGIN.startsWith("https://")) {
      const r = await (await fetch(`https://api.telegram.org/bot${token}/setWebhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: `${ORIGIN}/webhook/${env.WEBHOOK_SECRET}`, allowed_updates: ["message", "callback_query", "chat_member"] }) })).json().catch(() => ({}));
      if (!r.ok) return err(`وبهوک ربات جدید ست نشد: ${r.description || "؟"}`);
    }
    cfg.BOT_TOKEN = token;
    changed.push("token");
  }
  if (!changed.length) return err("چیزی برای تغییر نیست.");
  await saveInstallCfg(env, cfg);
  if (env.RUNTIME === "node") {
    // سرور Node یک env ثابت داره؛ مقدارهای تغییرکرده رو همین‌جا جایگزین می‌کنیم
    if (cfg.ADMIN_IDS && from.includes("ADMIN_IDS")) env.ADMIN_IDS = cfg.ADMIN_IDS;
    if (cfg.BOT_TOKEN && from.includes("BOT_TOKEN")) env.BOT_TOKEN = cfg.BOT_TOKEN;
    if (cfg.PANEL_PASSWORD_HASH && from.includes("PANEL_PASSWORD_HASH")) env.PANEL_PASSWORD_HASH = cfg.PANEL_PASSWORD_HASH;
  }
  return json({ ok: true, changed, relogin });
});

// ---------- سیستم / وبهوک ----------
R("GET", "/api/system", async ({ env, I }) => {
  const [me, wh] = await Promise.all([I.rawCall(env, "getMe", {}).catch(() => null), I.rawCall(env, "getWebhookInfo", {}).catch(() => null)]);
  const expected = env.WEBHOOK_SECRET && ORIGIN ? `${ORIGIN}/webhook/${env.WEBHOOK_SECRET}` : null;
  const cur = wh?.result?.url || "";
  return json({
    ok: true, version: VERSION, runtime: env.RUNTIME === "node" ? "railway" : "cloudflare", origin: ORIGIN, mode: env.BOT_MODE || null,
    bot: me?.ok ? { username: me.result.username, name: me.result.first_name } : null,
    webhook: wh?.ok ? { url_set: !!cur, matches: !!expected && cur === expected, pending: wh.result.pending_update_count, last_error: wh.result.last_error_message || null, last_error_at: (wh.result.last_error_date || 0) * 1000 } : null,
    env: {
      BOT_TOKEN: !!env.BOT_TOKEN, ADMIN_IDS: adminList(env).length, WEBHOOK_SECRET: !!env.WEBHOOK_SECRET, PANEL_PASSWORD: !!(env.PANEL_PASSWORD || env.PANEL_PASSWORD_HASH),
      SESSION_SECRET: !!env.SESSION_SECRET, KV: !!env.KV, CF_API_TOKEN: !!env.CF_API_TOKEN, CF_ACCOUNT_ID: !!env.CF_ACCOUNT_ID,
      D1_DATABASE_ID: !!env.D1_DATABASE_ID, KV_NAMESPACE_ID: !!env.KV_NAMESPACE_ID, NO_BUTTON_STYLE: env.NO_BUTTON_STYLE === "1",
    },
  });
});
R("POST", "/api/system/webhook", async ({ env, body, I }) => {
  const b = await body();
  if (env.BOT_MODE && env.BOT_MODE !== "webhook" && b.action !== "delete") return err(`ربات در حالت ${env.BOT_MODE} اجرا میشه؛ برای وبهوک باید BOT_MODE رو حذف کنی یا webhook بذاری.`);
  if (b.action === "delete") {
    const r = await I.rawCall(env, "deleteWebhook", { drop_pending_updates: !!b.drop });
    return r.ok ? json({ ok: true }) : err(r.description || "خطا");
  }
  if (!env.WEBHOOK_SECRET) return err("WEBHOOK_SECRET ست نشده");
  if (!ORIGIN.startsWith("https://")) return err("آدرس عمومی HTTPS مشخص نیست (PUBLIC_URL)");
  const r = await I.rawCall(env, "setWebhook", { url: `${ORIGIN}/webhook/${env.WEBHOOK_SECRET}`, allowed_updates: ["message", "callback_query", "chat_member"], drop_pending_updates: !!b.drop });
  return r.ok ? json({ ok: true }) : err(r.description || "خطا");
});
