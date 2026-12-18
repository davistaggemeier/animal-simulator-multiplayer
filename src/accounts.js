const SESSION_TTL = 60 * 60 * 24 * 30;
const ACTION_TTL = 60 * 60;
const MAX_SAVE_BYTES = 128 * 1024;

const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,PUT,OPTIONS", "access-control-allow-headers": "Content-Type,Authorization", ...headers }
});
const fail = (error, status = 400) => response({ error }, status);
const now = () => Math.floor(Date.now() / 1000);
const random = (bytes = 32) => {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(value, b => b.toString(16).padStart(2, "0")).join("");
};
const hash = async value => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
};
const clean = (v, max = 80) => typeof v === "string" ? v.replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max) : "";
const emailValue = v => clean(v, 254).toLowerCase();
const jsonBody = async request => {
  try { const value = await request.json(); return value && typeof value === "object" && !Array.isArray(value) ? value : null; }
  catch { return null; }
};
const cors = request => ({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  "access-control-allow-headers": "Content-Type,Authorization",
  "vary": "Origin"
});
async function issueSession(db, userId) {
  const token = random(32), timestamp = now();
  await db.prepare("INSERT INTO auth_sessions (token_hash,user_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .bind(await hash(token), userId, timestamp + SESSION_TTL, timestamp, timestamp).run();
  return token;
}
async function currentUser(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer ([a-f0-9]{64})$/i);
  if (!match) return null;
  const tokenHash = await hash(match[1]);
  const row = await env.DB.prepare("SELECT u.id,u.email,u.display_name,u.is_guest,u.email_verified_at,s.expires_at FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?")
    .bind(tokenHash).first();
  if (!row || row.expires_at <= now()) {
    if (row) await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash=?").bind(tokenHash).run();
    return null;
  }
  await env.DB.prepare("UPDATE auth_sessions SET last_seen_at=? WHERE token_hash=?").bind(now(), tokenHash).run();
  return { ...row, tokenHash };
}
async function passwordHash(password, salt) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations: 310000, hash: "SHA-256" }, material, 256);
  return Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2, "0")).join("");
}
async function sendEmail(env, to, subject, html) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) throw new Error("EMAIL_NOT_CONFIGURED");
  const result = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, html })
  });
  if (!result.ok) throw new Error("EMAIL_DELIVERY_FAILED");
}
async function createActionToken(db, userId, purpose) {
  const token = random(32), timestamp = now();
  await db.prepare("INSERT INTO account_action_tokens (token_hash,user_id,purpose,expires_at,created_at) VALUES (?,?,?,?,?)")
    .bind(await hash(token), userId, purpose, timestamp + 3600, timestamp).run();
  return token;
}
async function handle(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  if (!env.DB) return fail("ACCOUNT_DATABASE_NOT_CONFIGURED", 503);

  if (path === "/api/auth/guest" && request.method === "POST") {
    const body = await jsonBody(request);
    const userId = crypto.randomUUID(), timestamp = now();
    const displayName = clean(body?.name, 20) || "Visitante";
    await env.DB.prepare("INSERT INTO users (id,email,display_name,is_guest,created_at,updated_at) VALUES (?,NULL,?,1,?,?)")
      .bind(userId, displayName, timestamp, timestamp).run();
    await env.DB.prepare("INSERT INTO player_saves (user_id,data_json,updated_at) VALUES (?, '{}', ?)").bind(userId, timestamp).run();
    return response({ token: await issueSession(env.DB, userId), user: { id: userId, email: null, displayName, isGuest: true } }, 201, cors(request));
  }

  if (path === "/api/auth/register" && request.method === "POST") {
    const body = await jsonBody(request), email = emailValue(body?.email), password = body?.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof password !== "string" || password.length < 10 || password.length > 128)
      return fail("INVALID_EMAIL_OR_PASSWORD");
    const authUser = await currentUser(request, env);
    const userId = authUser?.is_guest ? authUser.id : crypto.randomUUID();
    const timestamp = now(), salt = random(16), derived = await passwordHash(password, salt);
    try {
      if (authUser?.is_guest) {
        await env.DB.prepare("UPDATE users SET email=?,display_name=?,is_guest=0,updated_at=? WHERE id=? AND is_guest=1")
          .bind(email, clean(body?.name, 40) || "Jogador", timestamp, userId).run();
      } else {
        await env.DB.prepare("INSERT INTO users (id,email,display_name,is_guest,created_at,updated_at) VALUES (?,?,?,0,?,?)")
          .bind(userId, email, clean(body?.name, 40) || "Jogador", timestamp, timestamp).run();
        await env.DB.prepare("INSERT INTO player_saves (user_id,data_json,updated_at) VALUES (?, '{}', ?)").bind(userId, timestamp).run();
      }
      await env.DB.prepare("INSERT INTO auth_identities (id,user_id,provider,password_hash,password_salt,created_at) VALUES (?,?, 'password',?,?,?)")
        .bind(crypto.randomUUID(), userId, derived, salt, timestamp).run();
      const verify = await createActionToken(env.DB, userId, "verify_email");
      const link = url.origin + "/api/auth/verify-email?token=" + encodeURIComponent(verify);
      try { await sendEmail(env, email, "Confirme seu e-mail — Animal Simulator.io", '<p>Confirme seu e-mail:</p><p><a href="' + link + '">Verificar e-mail</a></p><p>O link expira em 1 hora.</p>'); }
      catch (e) { return response({ error: e.message, accountCreated: true, emailVerificationPending: true }, 503, cors(request)); }
      return response({ token: await issueSession(env.DB, userId), user: { id: userId, email, displayName: clean(body?.name,40) || "Jogador", isGuest: false }, emailVerificationPending: true }, 201, cors(request));
    } catch (e) {
      if (String(e).includes("UNIQUE")) return fail("EMAIL_ALREADY_REGISTERED", 409);
      throw e;
    }
  }

  if (path === "/api/auth/login" && request.method === "POST") {
    const body = await jsonBody(request), email = emailValue(body?.email);
    const row = await env.DB.prepare("SELECT u.id,u.email,u.display_name,u.is_guest,u.email_verified_at,i.password_hash,i.password_salt FROM users u JOIN auth_identities i ON i.user_id=u.id AND i.provider='password' WHERE u.email=?")
      .bind(email).first();
    if (!row || typeof body?.password !== "string" || await passwordHash(body.password, row.password_salt) !== row.password_hash)
      return fail("INVALID_CREDENTIALS", 401);
    return response({ token: await issueSession(env.DB, row.id), user: { id: row.id, email: row.email, displayName: row.display_name, isGuest: false, emailVerified: !!row.email_verified_at } }, 200, cors(request));
  }

  if (path === "/api/auth/logout" && request.method === "POST") {
    const user = await currentUser(request, env);
    if (user) await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash=?").bind(user.tokenHash).run();
    return response({ ok: true }, 200, cors(request));
  }

  if (path === "/api/auth/me" && request.method === "GET") {
    const user = await currentUser(request, env);
    if (!user) return fail("UNAUTHENTICATED", 401);
    return response({ user: { id: user.id, email: user.email, displayName: user.display_name, isGuest: !!user.is_guest, emailVerified: !!user.email_verified_at } }, 200, cors(request));
  }

  if (path === "/api/player/save" && (request.method === "GET" || request.method === "PUT")) {
    const user = await currentUser(request, env);
    if (!user) return fail("UNAUTHENTICATED", 401);
    if (request.method === "GET") {
      const row = await env.DB.prepare("SELECT save_version,data_json,updated_at FROM player_saves WHERE user_id=?").bind(user.id).first();
      return response({ save: row ? JSON.parse(row.data_json) : {}, version: row?.save_version || 1, updatedAt: row?.updated_at || null }, 200, cors(request));
    }
    const raw = await request.text();
    if (raw.length > MAX_SAVE_BYTES) return fail("SAVE_TOO_LARGE", 413);
    let data;
    try { data = JSON.parse(raw); } catch { return fail("INVALID_JSON"); }
    if (!data || typeof data !== "object" || Array.isArray(data)) return fail("INVALID_SAVE");
    const timestamp = now();
    await env.DB.prepare("INSERT INTO player_saves (user_id,save_version,data_json,updated_at) VALUES (?,1,?,?) ON CONFLICT(user_id) DO UPDATE SET data_json=excluded.data_json,save_version=player_saves.save_version+1,updated_at=excluded.updated_at")
      .bind(user.id, JSON.stringify(data), timestamp).run();
    return response({ ok: true, updatedAt: timestamp }, 200, cors(request));
  }

  if (path === "/api/auth/verify-email" && (request.method === "POST" || request.method === "GET")) {
    const body = request.method === "POST" ? await jsonBody(request) : null;
    const actionToken = request.method === "GET" ? url.searchParams.get("token") : body?.token;
    const tokenHash = await hash(clean(actionToken, 128));
    const token = await env.DB.prepare("SELECT user_id FROM account_action_tokens WHERE token_hash=? AND purpose='verify_email' AND used_at IS NULL AND expires_at>?").bind(tokenHash, now()).first();
    if (!token) return fail("INVALID_OR_EXPIRED_TOKEN", 400);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET email_verified_at=?,updated_at=? WHERE id=?").bind(now(), now(), token.user_id),
      env.DB.prepare("UPDATE account_action_tokens SET used_at=? WHERE token_hash=?").bind(now(), tokenHash)
    ]);
    if (request.method === "GET") return new Response("<!doctype html><meta charset=utf-8><meta name=viewport content=width=device-width,initial-scale=1><title>E-mail confirmado</title><main style='font:16px system-ui;max-width:520px;margin:15vh auto;padding:24px;text-align:center'><h1>E-mail confirmado</h1><p>Sua conta Animal Simulator.io foi verificada. Você já pode voltar ao jogo.</p></main>", { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    return response({ ok: true }, 200, cors(request));
  }

  if (path === "/api/auth/forgot-password" && request.method === "POST") {
    const body = await jsonBody(request), email = emailValue(body?.email);
    const row = await env.DB.prepare("SELECT u.id FROM users u JOIN auth_identities i ON i.user_id=u.id AND i.provider='password' WHERE u.email=? AND u.is_guest=0").bind(email).first();
    if (row) {
      const token = await createActionToken(env.DB, row.id, "reset_password");
      const link = url.origin + "/api/auth/reset-password?token=" + encodeURIComponent(token);
      try { await sendEmail(env, email, "Redefinir senha — Animal Simulator.io", '<p>Redefina sua senha:</p><p><a href="' + link + '">Criar nova senha</a></p><p>O link expira em 1 hora.</p>'); } catch {}
    }
    return response({ ok: true, message: "Se a conta existir, enviaremos as instruções." }, 200, cors(request));
  }

  if (path === "/api/auth/reset-password" && (request.method === "POST" || request.method === "GET")) {
    if (request.method === "GET") {
      const resetToken = clean(url.searchParams.get("token"), 128);
      if (!resetToken) return fail("INVALID_OR_EXPIRED_TOKEN");
      const safeToken = resetToken.replace(/[^a-f0-9]/gi, "");
      const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Redefinir senha</title><main style="font:16px system-ui;max-width:440px;margin:12vh auto;padding:24px"><h1>Redefinir senha</h1><p>Crie uma nova senha com pelo menos 10 caracteres.</p><input id="p" type="password" minlength="10" maxlength="128" placeholder="Nova senha" style="box-sizing:border-box;width:100%;padding:12px"><button id="b" style="margin-top:12px;padding:12px 18px">Salvar senha</button><p id="m"></p></main><script>document.getElementById("b").onclick=async()=>{const p=document.getElementById("p").value,m=document.getElementById("m");if(p.length<10){m.textContent="Use pelo menos 10 caracteres.";return;}const r=await fetch(location.pathname,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:"${safeToken}",password:p})});const d=await r.json();m.textContent=r.ok?"Senha alterada. Você já pode voltar ao jogo.":(d.error||"Não foi possível alterar a senha.");};<\/script>`;
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    const body = await jsonBody(request);
    if (typeof body?.password !== "string" || body.password.length < 10 || body.password.length > 128) return fail("PASSWORD_TOO_SHORT");
    const tokenHash = await hash(clean(body?.token, 128));
    const token = await env.DB.prepare("SELECT user_id FROM account_action_tokens WHERE token_hash=? AND purpose='reset_password' AND used_at IS NULL AND expires_at>?").bind(tokenHash, now()).first();
    if (!token) return fail("INVALID_OR_EXPIRED_TOKEN");
    const salt = random(16), derived = await passwordHash(body.password, salt), timestamp = now();
    await env.DB.batch([
      env.DB.prepare("UPDATE auth_identities SET password_hash=?,password_salt=? WHERE user_id=? AND provider='password'").bind(derived, salt, token.user_id),
      env.DB.prepare("UPDATE account_action_tokens SET used_at=? WHERE token_hash=?").bind(timestamp, tokenHash),
      env.DB.prepare("DELETE FROM auth_sessions WHERE user_id=?").bind(token.user_id)
    ]);
    return response({ ok: true }, 200, cors(request));
  }

  if (path === "/api/auth/google/start" && request.method === "POST") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_REDIRECT_URI) return fail("GOOGLE_OAUTH_NOT_CONFIGURED", 503);
    const guest = await currentUser(request, env);
    const state = random(32), timestamp = now();
    await env.DB.prepare("INSERT INTO oauth_states (state_hash,session_user_id,expires_at,created_at) VALUES (?,?,?,?)")
      .bind(await hash(state), guest?.id || null, timestamp + 600, timestamp).run();
    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: env.GOOGLE_REDIRECT_URI,
      response_type: "code",
      scope: "openid email profile",
      state,
      prompt: "select_account"
    });
    return response({ url: "https://accounts.google.com/o/oauth2/v2/auth?" + params.toString() }, 200, cors(request));
  }

  if (path === "/api/auth/google/callback" && request.method === "GET") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) return fail("GOOGLE_OAUTH_NOT_CONFIGURED", 503);
    const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "";
    if (!state || !code) return fail("GOOGLE_OAUTH_CANCELLED", 400);
    const stateHash = await hash(state);
    const oauthState = await env.DB.prepare("SELECT session_user_id FROM oauth_states WHERE state_hash=? AND used_at IS NULL AND expires_at>?")
      .bind(stateHash, now()).first();
    if (!oauthState) return fail("INVALID_OR_EXPIRED_OAUTH_STATE", 400);
    await env.DB.prepare("UPDATE oauth_states SET used_at=? WHERE state_hash=? AND used_at IS NULL").bind(now(), stateHash).run();

    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: env.GOOGLE_REDIRECT_URI,
        grant_type: "authorization_code"
      })
    });
    if (!tokenResponse.ok) return fail("GOOGLE_TOKEN_EXCHANGE_FAILED", 401);
    const tokenData = await tokenResponse.json();
    if (!tokenData.access_token) return fail("GOOGLE_TOKEN_EXCHANGE_FAILED", 401);
    const profileResponse = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { authorization: "Bearer " + tokenData.access_token }
    });
    if (!profileResponse.ok) return fail("GOOGLE_PROFILE_FAILED", 401);
    const profile = await profileResponse.json();
    if (!profile.sub || !profile.email || profile.email_verified !== true) return fail("GOOGLE_EMAIL_NOT_VERIFIED", 403);

    let identity = await env.DB.prepare("SELECT user_id FROM auth_identities WHERE provider='google' AND provider_subject=?")
      .bind(profile.sub).first();
    let userId;
    if (identity) {
      userId = identity.user_id;
      if (oauthState.session_user_id && oauthState.session_user_id !== userId) return fail("GOOGLE_ACCOUNT_ALREADY_LINKED", 409);
    } else if (oauthState.session_user_id) {
      const guest = await env.DB.prepare("SELECT id,is_guest FROM users WHERE id=?").bind(oauthState.session_user_id).first();
      if (!guest || !guest.is_guest) return fail("GUEST_SESSION_EXPIRED", 401);
      const emailOwner = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(emailValue(profile.email)).first();
      if (emailOwner) return fail("EMAIL_ALREADY_IN_USE_SIGN_IN_FIRST", 409);
      userId = guest.id;
      await env.DB.prepare("UPDATE users SET email=?,display_name=?,is_guest=0,email_verified_at=?,updated_at=? WHERE id=?")
        .bind(emailValue(profile.email), clean(profile.name, 40) || "Jogador", now(), now(), userId).run();
      await env.DB.prepare("INSERT INTO auth_identities (id,user_id,provider,provider_subject,created_at) VALUES (?,?, 'google',?,?)")
        .bind(crypto.randomUUID(), userId, profile.sub, now()).run();
    } else {
      const emailOwner = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(emailValue(profile.email)).first();
      if (emailOwner) return fail("EMAIL_ALREADY_REGISTERED_USE_EXISTING_LOGIN", 409);
      userId = crypto.randomUUID();
      const timestamp = now();
      await env.DB.prepare("INSERT INTO users (id,email,display_name,is_guest,email_verified_at,created_at,updated_at) VALUES (?,?,?,0,?,?,?)")
        .bind(userId, emailValue(profile.email), clean(profile.name, 40) || "Jogador", timestamp, timestamp, timestamp).run();
      await env.DB.prepare("INSERT INTO auth_identities (id,user_id,provider,provider_subject,created_at) VALUES (?,?, 'google',?,?)")
        .bind(crypto.randomUUID(), userId, profile.sub, timestamp).run();
      await env.DB.prepare("INSERT INTO player_saves (user_id,data_json,updated_at) VALUES (?, '{}', ?)").bind(userId, timestamp).run();
    }
    const sessionToken = await issueSession(env.DB, userId);
    const destination = env.PUBLIC_GAME_URL;
    if (destination) return Response.redirect(destination.replace(/\/$/, "") + "/#auth_token=" + encodeURIComponent(sessionToken), 302);
    return response({ token: sessionToken, user: { id: userId, email: emailValue(profile.email), displayName: clean(profile.name, 40) || "Jogador", isGuest: false } }, 200, cors(request));
  }

  return fail("NOT_FOUND", 404);
}
export { handle as handleAccountRequest };
