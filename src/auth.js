// Verrou de l'appli par code d'accès, vérifié par le serveur (donc valable sur tous les appareils).
// Mode sûr : le code est rangé dans le secret Cloudflare ACCESS_CODE (jamais dans le dépôt, qui est public).
// Mode provisoire (si ce secret n'existe pas) : seules des empreintes du code sont dans wrangler.toml
//   ACCESS_CODE_HASH = PBKDF2-SHA256(code)  et  SESSION_HASH = SHA-256(jeton de session).
//   Moins sûr : un code à 4 chiffres se retrouve vite à partir de ces empreintes publiques.
// Le jeton de session est le même dans les deux modes : passer au secret ne déconnecte personne.

const COOKIE = "yf_auth";
const MAX_FAILS = 8; // essais ratés autorisés…
const LOCK_MIN = 15; // …avant un blocage de 15 minutes (par adresse IP)

const enc = new TextEncoder();
async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sameText(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
// Jeton du cookie : dépend du code (changer le code déconnecte tous les appareils)
const tokenFor = (env) => hmacHex(env.ACCESS_CODE, "yupoo-finder-session-v1");

function getCookie(request, name) {
  const m = (request.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}

const hashMode = (env) => !env.ACCESS_CODE && Boolean(env.ACCESS_CODE_HASH && env.SESSION_HASH);
export const lockEnabled = (env) => Boolean(env.ACCESS_CODE) || hashMode(env);

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pbkdf2Hex(code) {
  const k = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode("yupoo-finder-v1"), iterations: 5000 }, k, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const sessionToken = (code) => hmacHex(code, "yupoo-finder-session-v1");

export async function isAuthed(request, env) {
  if (!lockEnabled(env)) return true;
  const c = getCookie(request, COOKIE);
  if (!c) return false;
  if (hashMode(env)) return sameText(await sha256Hex(c), env.SESSION_HASH);
  return sameText(c, await tokenFor(env));
}

async function codeOk(code, env) {
  if (!code) return false;
  if (env.ACCESS_CODE) return sameText(code, env.ACCESS_CODE);
  return sameText(await pbkdf2Hex(code), env.ACCESS_CODE_HASH);
}

// Compteur d'essais ratés par IP (cache Cloudflare, approximatif mais suffisant)
const failKey = (ip) => new Request(`https://auth.fails/${encodeURIComponent(ip)}`);
async function getFails(ip) {
  const r = await caches.default.match(failKey(ip));
  return r ? parseInt(await r.text(), 10) || 0 : 0;
}
async function setFails(ip, n) {
  await caches.default.put(failKey(ip), new Response(String(n), { headers: { "cache-control": `max-age=${LOCK_MIN * 60}` } }));
}

const jsonRes = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

// POST /auth/login { code } → cookie valable 1 an ; POST /auth/logout → efface le cookie
export async function handleAuth(request, env, url) {
  if (url.pathname === "/auth/logout") {
    return jsonRes({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  }
  if (url.pathname !== "/auth/login" || request.method !== "POST") return jsonRes({ error: "not found" }, 404);
  if (!lockEnabled(env)) return jsonRes({ ok: true });
  const ip = request.headers.get("cf-connecting-ip") || "?";
  const fails = await getFails(ip);
  if (fails >= MAX_FAILS) return jsonRes({ error: "locked", minutes: LOCK_MIN }, 429);
  const body = await request.json().catch(() => ({}));
  const code = String(body.code || "").trim();
  if (await codeOk(code, env)) {
    await setFails(ip, 0);
    return jsonRes({ ok: true }, 200, {
      "set-cookie": `${COOKIE}=${await sessionToken(code)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
    });
  }
  await setFails(ip, fails + 1);
  await new Promise((r) => setTimeout(r, 700)); // ralentit les essais en rafale
  return jsonRes({ error: "bad", left: Math.max(0, MAX_FAILS - fails - 1) }, 401);
}

// Réponse quand on n'est pas connecté : écran de code pour les pages, 401 pour le reste
export function lockedResponse(request, url) {
  const wantsPage = request.method === "GET" && !/^\/(api|img|index|models)\b/.test(url.pathname) && !/\.\w{2,5}$/.test(url.pathname);
  if (!wantsPage) return jsonRes({ error: "Code d'accès requis" }, 401);
  return new Response(LOCK_PAGE, { status: 401, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const LOCK_PAGE = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<title>Yupoo Finder</title>
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Yupoo Finder">
<meta name="theme-color" content="#0b0b12">
<style>
:root { --bg:#f4f3fa; --text:#0b0b12; --muted:rgba(60,60,80,.6); --key:rgba(255,255,255,.75); --keyp:rgba(255,255,255,.4); --grad:linear-gradient(135deg,#4f8cff,#8b5cf6 50%,#ec4899); }
@media (prefers-color-scheme: dark) { :root { --bg:#050508; --text:#f5f5fa; --muted:rgba(235,235,245,.6); --key:rgba(255,255,255,.12); --keyp:rgba(255,255,255,.28); } }
* { box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
html,body { margin:0; height:100%; background:var(--bg); color:var(--text); font:17px -apple-system,BlinkMacSystemFont,system-ui,sans-serif; -webkit-user-select:none; user-select:none; overflow:hidden; }
.glow { position:fixed; width:120vw; height:120vw; max-width:700px; max-height:700px; left:50%; top:-25%; transform:translateX(-50%); background:radial-gradient(circle,rgba(139,92,246,.45),transparent 65%); pointer-events:none; }
main { position:relative; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:26px; padding:env(safe-area-inset-top) 24px env(safe-area-inset-bottom); }
.logo { width:72px; height:72px; border-radius:22px; background:var(--grad); display:grid; place-items:center; box-shadow:0 14px 34px rgba(139,92,246,.35); }
.logo svg { width:34px; height:34px; color:#fff; }
h1 { font-size:22px; margin:0; font-weight:700; letter-spacing:-.01em; }
p { margin:-16px 0 0; color:var(--muted); font-size:15px; min-height:20px; text-align:center; }
.dots { display:flex; gap:18px; }
.dots i { width:14px; height:14px; border-radius:50%; border:1.5px solid var(--text); transition:background .15s, transform .2s; }
.dots i.on { background:var(--text); transform:scale(1.1); }
.dots.shake { animation:shake .45s; }
@keyframes shake { 20%,60% { transform:translateX(-10px); } 40%,80% { transform:translateX(10px); } }
.pad { display:grid; grid-template-columns:repeat(3,78px); gap:16px 24px; }
.pad button { width:78px; height:78px; border-radius:50%; border:0; background:var(--key); color:var(--text); font-size:32px; font-weight:400; backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px); transition:background .1s; }
.pad button:active { background:var(--keyp); }
.pad button.ghost { background:none; font-size:16px; }
.pad button:disabled { opacity:.35; }
</style></head>
<body><div class="glow"></div>
<main>
  <div class="logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg></div>
  <h1 id="t">Entre ton code</h1>
  <p id="m"></p>
  <div class="dots" id="d"><i></i><i></i><i></i><i></i></div>
  <div class="pad" id="pad"></div>
</main>
<script>
var L = (navigator.language || "fr").slice(0, 2);
var T = { fr: ["Entre ton code", "Code incorrect", "Trop d'essais : réessaie dans {n} min", "Effacer", "Encore {n} essais"],
          en: ["Enter your code", "Wrong code", "Too many attempts: try again in {n} min", "Delete", "{n} attempts left"],
          es: ["Introduce tu código", "Código incorrecto", "Demasiados intentos: vuelve a intentarlo en {n} min", "Borrar", "Quedan {n} intentos"] }[L] || null;
if (!T) T = ["Entre ton code", "Code incorrect", "Trop d'essais : réessaie dans {n} min", "Effacer", "Encore {n} essais"];
document.getElementById("t").textContent = T[0];
var code = "", busy = false, d = document.getElementById("d"), m = document.getElementById("m"), pad = document.getElementById("pad");
var keys = ["1","2","3","4","5","6","7","8","9","","0","del"];
keys.forEach(function (k) {
  var b = document.createElement("button");
  if (!k) { b.className = "ghost"; b.disabled = true; b.style.visibility = "hidden"; }
  else if (k === "del") { b.className = "ghost"; b.textContent = T[3]; b.onclick = function () { code = code.slice(0, -1); draw(); }; }
  else { b.textContent = k; b.onclick = function () { press(k); }; }
  pad.appendChild(b);
});
document.addEventListener("keydown", function (e) { if (/^\\d$/.test(e.key)) press(e.key); else if (e.key === "Backspace") { code = code.slice(0, -1); draw(); } });
function draw() { [].forEach.call(d.children, function (x, i) { x.className = i < code.length ? "on" : ""; }); }
function press(k) {
  if (busy || code.length >= 4) return;
  code += k; draw();
  if (navigator.vibrate) navigator.vibrate(8);
  if (code.length === 4) send();
}
function send() {
  busy = true;
  fetch("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code }), credentials: "same-origin" })
    .then(function (r) { return r.json().then(function (j) { return [r.status, j]; }); })
    .then(function (x) {
      if (x[0] === 200) { m.textContent = ""; location.reload(); return; }
      d.classList.remove("shake"); void d.offsetWidth; d.classList.add("shake");
      if (navigator.vibrate) navigator.vibrate([40, 60, 40]);
      m.textContent = x[0] === 429 ? T[2].replace("{n}", x[1].minutes || 15) : T[1] + (x[1].left != null && x[1].left <= 3 ? " · " + T[4].replace("{n}", x[1].left) : "");
      setTimeout(function () { code = ""; draw(); busy = false; }, 450);
    })
    .catch(function () { code = ""; draw(); busy = false; });
}
</script></body></html>`;
