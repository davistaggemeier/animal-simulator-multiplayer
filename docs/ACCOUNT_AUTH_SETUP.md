# Account authentication and cloud saves — implementation plan

## Current repository audit

The current Worker in `src/index.js` is a WebSocket multiplayer service. Its Durable Object stores shared food state for a room. The branch now contains a D1 schema, token-based account routes, password login/registration, Google OAuth login/linking, email verification/reset flows, and a player-save API. These routes are not deployed and remain unavailable until infrastructure and secrets are configured.

The live multiplayer service must remain unchanged while this feature is developed.

## Foundation added in this branch

- `migrations/0001_accounts.sql` defines users, Google/password identities, hashed sessions, one-time account-action tokens, and cloud player saves.
- `migrations/0002_oauth_states.sql` stores one-time Google OAuth state values.
- `src/accounts.js` implements guest sessions, email/password registration and login, guest-to-email linking, Google OAuth, email verification, password reset, logout, session lookup, and cloud save GET/PUT.
- `src/index.js` routes `/api/*` to the account module; the existing WebSocket `/room/*` protocol is unchanged.
- `wrangler.accounts.example.toml` shows the D1 binding to add after the database is created.
- Guest accounts are represented as users with `is_guest = 1`; linking a guest must preserve the same user ID and save row.
- Passwords and session tokens must never be stored in plaintext. Store a salted password hash and only a one-way hash of each random session token.
- Google accounts must be identified by Google's verified stable subject (`sub`), not by an unverified email address.

## Required infrastructure before implementation/deployment

1. Create a Cloudflare D1 database and bind it to the Worker as `DB`.
2. Add Worker secrets for Google OAuth client ID/secret. Never commit secrets.
3. Choose an email delivery provider and configure its API secret and verified sender/domain for verification and password-reset messages.
4. Configure the exact public HTTPS callback URL for Google OAuth.
5. The updated HTML client is delivered separately as `Animal_Simulator_io_v9_5_Contas_Visitante_CloudSave.html`; it is not stored in this server repository.

## Implemented API routes in this branch (not deployed)

- `POST /api/auth/guest`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/google/start` and `GET /api/auth/google/callback`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/auth/verify-email?token=...` (email link) and `POST /api/auth/verify-email`
- `POST /api/auth/forgot-password`, `GET /api/auth/reset-password?token=...` (reset form), and `POST /api/auth/reset-password`
- `GET /api/player/save` and `PUT /api/player/save`

The API validates basic input, uses bearer tokens (not cookies), and expires one-time tokens. Distributed rate limiting, stronger abuse controls, and automated integration tests are still required before public release.

## Guest progression and account linking

A guest receives a random credential and a server-side user record. On linking Google or email/password, the server must authenticate the guest session, attach the new identity to that same user, and keep the existing `player_saves` record. Never merge accounts solely because their email strings match.

## Deployment safety

This branch intentionally does not change `main`, the deployed Worker, or the existing WebSocket protocol. Do not apply the migration or deploy authentication routes until D1, secrets, email delivery, OAuth callback configuration, and client integration are ready and tested.


## Environment variables / secrets

Configure these only in Cloudflare Worker settings (never commit values):
- D1 binding: `DB` (database `animal-simulator-accounts`).
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- `GOOGLE_REDIRECT_URI` (exact callback URL: `https://<worker-host>/api/auth/google/callback`).
- `RESEND_API_KEY` and `MAIL_FROM` (verified sender).
- `PUBLIC_GAME_URL` (HTTPS URL where the HTML client is hosted; required for the Google callback to return to the game).

Apply both migrations to D1 before deploying. The account API uses bearer tokens and no browser cookies. Passwords use PBKDF2-SHA-256 with a random per-user salt; only SHA-256 hashes of session/action tokens are stored. Cloud saves are limited to 128 KiB per request.

## Important remaining work

- The v9.5 HTML client now includes account UI, visitor creation, email/password registration/login, Google login initiation, and manual cloud upload/download. It calls the API host directly; these features remain unavailable until the Worker API and D1 database are deployed.
- Add abuse controls/rate limiting before public launch. This first API foundation does not yet implement distributed rate limits.
- Run automated tests for registration, guest linking, Google callback replay, session expiry, email token expiry, and save round trips before deployment.
- Do not deploy until D1 migrations, Google OAuth credentials, Resend sender, and callback URL are configured and verified.


## Google OAuth client created (2026-12-18)

The Google Cloud project `animal-simulator-io` now has an External OAuth consent screen named `Animal Simulator.io` in Testing mode and a Web application client named `Animal Simulator.io Web Client`.
- OAuth client ID: `426896471210-a9shi5pak95g41d01l4c9s6i0f145qio.apps.googleusercontent.com`
- Authorized redirect URI: `https://animal-simulator-multiplayer.davistaggemeier82.workers.dev/api/auth/google/callback`
- The Default Google account is listed as a test user.
- The client secret was generated, but has not been copied into Cloudflare. Add it as the encrypted Worker secret `GOOGLE_CLIENT_SECRET` manually; never commit it or paste it into chat.
- `GOOGLE_CLIENT_ID` and `GOOGLE_REDIRECT_URI` are now configured as non-secret Wrangler vars in this branch.
- OAuth consent remains in Testing; only listed test users can sign in until the app is reviewed/published.
