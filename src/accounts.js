const SESSION_DAYS = 30;
const MAX_SAVE_BYTES = 64 * 1024;

export async function handleAccountRequest(request, env, url) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.APP_ORIGIN || origin || "*";
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": allowed === "*" ? "*" : allowed,
    "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
    "access-control-allow-headers": "Content-Type,Authorization",
    "vary": "Origin"
  };
  const reply = (data, status = 200, extra = {}) =>
    new Response(JSON.stringify(data), { status, headers: { ...headers, ...extra } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (!env.DB) return reply({ error: "Banco D1 não configurado (binding DB)." }, 503);
  if (!env.AUTH_SECRET) return reply({ error: "AUTH_SECRET não configurado." }, 503);

  const path = url.pathname;
  if (!path.startsWith("/api/")) return null;
  try {
    if (path === "/api/auth/google/callback" && request.method === "GET") {
      return await googleCallback(request, env, url, reply);
    }
    if (path === "/api/auth/google/start" && request.method === "POST") {
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return reply({ error: "Google OAuth não configurado no Worker." }, 503);
      const originToReturn = safeReturnOrigin(request, env);
      const redirectUri = url.origin + "/api/auth/google/callback";
      const guestSession = await getSession(request, env);
      const guestId = guestSession?.user?.is_guest ? guestSession.user.id : null;
      const state = await signState({ origin: originToReturn, guestId, exp: Date.now() + 10 * 60 * 1000 }, env.AUTH_SECRET);
      const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      google.search = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state,
        prompt: "select_account"
      }).toString();
      return reply({ url: google.toString() });
    }
    if (path === "/api/auth/guest" && request.method === "POST") {
      const body = await readBody(request);
      const id = crypto.randomUUID(), now = Date.now();
      const name = cleanName(body.name) || "Visitante";
      await env.DB.prepare("INSERT INTO users (id,email,display_name,password_hash,google_sub,is_guest,created_at,updated_at) VALUES (?,NULL,?,NULL,NULL,1,?,?)")
        .bind(id, name, now, now).run();
      const session = await createSession(env, id);
      return reply({ token: session.token, user: publicUser({ id, display_name: name, email: null, is_guest: 1 }) }, 201);
    }
    if (path === "/api/auth/register" && request.method === "POST") {
      const body = await readBody(request);
      const email = cleanEmail(body.email), name = cleanName(body.name) || "Jogador";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !/^\S+@\S+\.\S+$/.test(email)) return reply({ error: "Informe um e-mail válido." }, 400);
      if (password.length < 10 || password.length > 128) return reply({ error: "A senha deve ter entre 10 e 128 caracteres." }, 400);
      const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return reply({ error: "Este e-mail já possui uma conta." }, 409);
      const current = await getSession(request, env);
      if (current?.user?.is_guest) {
        const hash = await hashPassword(password);
        await env.DB.prepare("UPDATE users SET email=?,display_name=?,password_hash=?,is_guest=0,updated_at=? WHERE id=?")
          .bind(email, name, hash, Date.now(), current.user.id).run();
        const session = await createSession(env, current.user.id);
        return reply({ token: session.token, user: publicUser({ ...current.user, email, display_name: name, is_guest: 0 }) }, 200);
      }
      const id = crypto.randomUUID(), now = Date.now(), hash = await hashPassword(password);
      await env.DB.prepare("INSERT INTO users (id,email,display_name,password_hash,google_sub,is_guest,created_at,updated_at) VALUES (?,?,?, ?,NULL,0,?,?)")
        .bind(id, email, name, hash, now, now).run();
      const session = await createSession(env, id);
      return reply({ token: session.token, user: publicUser({ id, email, display_name: name, is_guest: 0 }) }, 201);
    }
    if (path === "/api/auth/login" && request.method === "POST") {
      const body = await readBody(request), email = cleanEmail(body.email);
      const user = await env.DB.prepare("SELECT * FROM users WHERE email = ? AND is_guest = 0").bind(email).first();
      if (!user || !user.password_hash || !(await verifyPassword(body.password, user.password_hash))) return reply({ error: "E-mail ou senha incorretos." }, 401);
      const session = await createSession(env, user.id);
      return reply({ token: session.token, user: publicUser(user) });
    }
    if (path === "/api/auth/me" && request.method === "GET") {
      const current = await getSession(request, env);
      if (!current) return reply({ error: "Sessão inválida ou expirada." }, 401);
      return reply({ user: publicUser(current.user) });
    }
    if (path === "/api/auth/logout" && request.method === "POST") {
      const token = bearer(request);
      if (token) await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash=?").bind(await sha256(token)).run();
      return reply({ ok: true });
    }
    if (path === "/api/player/save" && (request.method === "GET" || request.method === "PUT")) {
      const current = await getSession(request, env);
      if (!current) return reply({ error: "Entre novamente para acessar o salvamento." }, 401);
      if (request.method === "GET") {
        const row = await env.DB.prepare("SELECT save_json,updated_at FROM player_saves WHERE user_id=?").bind(current.user.id).first();
        return reply({ save: row ? JSON.parse(row.save_json) : null, updatedAt: row?.updated_at || null });
      }
      const raw = await request.text();
      if (raw.length > MAX_SAVE_BYTES) return reply({ error: "O arquivo de progresso excede o limite permitido." }, 413);
      let save;
      try { save = JSON.parse(raw); } catch { return reply({ error: "Progresso inválido." }, 400); }
      if (!save || typeof save !== "object" || Array.isArray(save)) return reply({ error: "Formato de progresso inválido." }, 400);
      const now = Date.now();
      await env.DB.prepare("INSERT INTO player_saves (user_id,save_json,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET save_json=excluded.save_json,updated_at=excluded.updated_at")
        .bind(current.user.id, JSON.stringify(save), now).run();
      return reply({ ok: true, updatedAt: now });
    }
    if (path === "/api/auth/forgot-password" && request.method === "POST") {
      return reply({ error: "Redefinição de senha ainda requer configurar um serviço de envio de e-mail." }, 501);
    }
    return reply({ error: "Endpoint não encontrado." }, 404);
  } catch (error) {
    console.error("Account API error", error);
    return reply({ error: "Falha interna na API de contas." }, 500);
  }
}

async function googleCallback(request, env, url, reply) {
  const state = await verifyState(url.searchParams.get("state") || "", env.AUTH_SECRET);
  if (!state || state.exp < Date.now()) return reply({ error: "Estado OAuth inválido ou expirado." }, 400);
  const code = url.searchParams.get("code");
  if (!code) return reply({ error: "Autorização Google cancelada." }, 400);
  const redirectUri = url.origin + "/api/auth/google/callback";
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri, grant_type: "authorization_code"
    })
  });
  const tokens = await tokenResponse.json();
  if (!tokenResponse.ok || !tokens.access_token) return reply({ error: "Não foi possível validar a autorização Google." }, 401);
  const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: "Bearer " + tokens.access_token }
  });
  const profile = await profileResponse.json();
  if (!profileResponse.ok || !profile.sub || !profile.email || profile.email_verified !== true) return reply({ error: "A conta Google não forneceu um e-mail verificado." }, 401);
  const email = cleanEmail(profile.email), now = Date.now();
  let user = null;
  if (state.guestId) {
    const guest = await env.DB.prepare("SELECT * FROM users WHERE id=? AND is_guest=1").bind(state.guestId).first();
    const emailOwner = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first();
    if (guest && (!emailOwner || emailOwner.id === guest.id)) {
      await env.DB.prepare("UPDATE users SET google_sub=?,email=?,display_name=?,is_guest=0,updated_at=? WHERE id=?")
        .bind(profile.sub, email, cleanName(profile.name) || "Jogador", now, guest.id).run();
      user = { ...guest, google_sub: profile.sub, email, display_name: cleanName(profile.name) || "Jogador", is_guest: 0 };
    }
  }
  if (!user) user = await env.DB.prepare("SELECT * FROM users WHERE google_sub=? OR email=?").bind(profile.sub, email).first();
  if (user) {
    if (user.google_sub && user.google_sub !== profile.sub) return reply({ error: "Este e-mail já está associado a outro provedor." }, 409);
    await env.DB.prepare("UPDATE users SET google_sub=?,email=?,display_name=?,is_guest=0,updated_at=? WHERE id=?")
      .bind(profile.sub, email, cleanName(profile.name) || "Jogador", now, user.id).run();
    user = { ...user, google_sub: profile.sub, email, display_name: cleanName(profile.name) || "Jogador", is_guest: 0 };
  } else {
    const id = crypto.randomUUID();
    user = { id, email, display_name: cleanName(profile.name) || "Jogador", is_guest: 0 };
    await env.DB.prepare("INSERT INTO users (id,email,display_name,password_hash,google_sub,is_guest,created_at,updated_at) VALUES (?,?,?,NULL,?,0,?,?)")
      .bind(id, email, user.display_name, profile.sub, now, now).run();
  }
  const session = await createSession(env, user.id);
  const target = new URL(state.origin);
  target.hash = "auth_token=" + encodeURIComponent(session.token);
  return Response.redirect(target.toString(), 302);
}

async function createSession(env, userId) {
  const token = randomToken(), now = Date.now(), expires = now + SESSION_DAYS * 86400000;
  await env.DB.prepare("INSERT INTO auth_sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)")
    .bind(crypto.randomUUID(), userId, await sha256(token), expires, now).run();
  return { token };
}
async function getSession(request, env) {
  const token = bearer(request);
  if (!token || token.length > 256) return null;
  const row = await env.DB.prepare("SELECT u.* FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?")
    .bind(await sha256(token), Date.now()).first();
  return row ? { user: row } : null;
}
function bearer(request) {
  const value = request.headers.get("Authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
function publicUser(user) {
  return { id: user.id, email: user.email || null, displayName: user.display_name || "Jogador", isGuest: !!user.is_guest };
}
function cleanEmail(value) { return typeof value === "string" ? value.trim().toLowerCase().slice(0,254) : ""; }
function cleanName(value) { return typeof value === "string" ? value.replace(/[<>\u0000-\u001f]/g,"").trim().slice(0,40) : ""; }
function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, b => b.toString(16).padStart(2,"0")).join("");
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name:"PBKDF2", salt, iterations:210000, hash:"SHA-256" }, key, 256);
  return "pbkdf2$210000$" + toBase64Url(salt) + "$" + toBase64Url(new Uint8Array(bits));
}
async function verifyPassword(password, stored) {
  if (typeof password !== "string" || !stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  try {
    const salt = fromBase64Url(parts[2]), expected = fromBase64Url(parts[3]), iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 500000) return false;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name:"PBKDF2", salt, iterations, hash:"SHA-256" }, key, 256));
    return constantTimeEqual(bits, expected);
  } catch { return false; }
}
async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toBase64Url(new Uint8Array(digest));
}
function constantTimeEqual(a,b) { if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0; }
function toBase64Url(bytes) {
  let binary=""; for(const b of bytes) binary+=String.fromCharCode(b);
  return btoa(binary).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
function fromBase64Url(value) {
  const s=value.replace(/-/g,"+").replace(/_/g,"/");
  const binary=atob(s+"=".repeat((4-s.length%4)%4));
  return Uint8Array.from(binary,c=>c.charCodeAt(0));
}
async function signState(payload, secret) {
  const data=toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const sig=new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(data)));
  return data+"."+toBase64Url(sig);
}
async function verifyState(value, secret) {
  try {
    const [data,signature]=value.split(".");
    const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
    const valid=await crypto.subtle.verify("HMAC",key,fromBase64Url(signature),new TextEncoder().encode(data));
    return valid ? JSON.parse(new TextDecoder().decode(fromBase64Url(data))) : null;
  } catch { return null; }
}
async function readBody(request) {
  const text=await request.text();
  if(text.length>8192) throw new Error("Solicitação muito grande.");
  try { return JSON.parse(text || "{}"); } catch { throw new Error("JSON inválido."); }
}
function safeReturnOrigin(request, env) {
  const configured=env.APP_ORIGIN;
  if(configured) return new URL(configured).origin;
  const origin=request.headers.get("Origin");
  if(origin && origin !== "null") return new URL(origin).origin;
  throw new Error("Configure APP_ORIGIN com a origem do jogo antes de iniciar o Google OAuth.");
}
