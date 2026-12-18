# Account authentication and cloud saves — implementation plan

## Current repository audit

The current Worker in `src/index.js` is a WebSocket multiplayer service. Its Durable Object stores shared food state for a room. The repository currently has no D1 binding, account routes, Google OAuth flow, password login, email delivery integration, or player-save API.

The live multiplayer service must remain unchanged while this feature is developed.

## Foundation added in this branch

- `migrations/0001_accounts.sql` defines users, Google/password identities, hashed sessions, one-time account-action tokens, and cloud player saves.
- Guest accounts are represented as users with `is_guest = 1`; linking a guest must preserve the same user ID and save row.
- Passwords and session tokens must never be stored in plaintext. Store a salted password hash and only a one-way hash of each random session token.
- Google accounts must be identified by Google's verified stable subject (`sub`), not by an unverified email address.

## Required infrastructure before implementation/deployment

1. Create a Cloudflare D1 database and bind it to the Worker as `DB`.
2. Add Worker secrets for Google OAuth client ID/secret and the password/session pepper or signing key. Never commit secrets.
3. Choose an email delivery provider and configure its API secret and verified sender/domain for verification and password-reset messages.
4. Configure the exact public HTTPS callback URL for Google OAuth.
5. Locate the game's client repository/source so the login, guest-to-account linking, and save-sync screens can be integrated. This repository contains the multiplayer Worker, not the game UI.

## Planned API (not deployed)

- `POST /api/auth/guest`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/google` and `GET /api/auth/google/callback`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `POST /api/auth/verify-email`
- `POST /api/auth/forgot-password` and `POST /api/auth/reset-password`
- `GET /api/player/save` and `PUT /api/player/save`

All endpoints need strict input validation, rate limiting, origin/CSRF protection where applicable, neutral account-enumeration responses, expiry and revocation handling, and automated tests.

## Guest progression and account linking

A guest receives a random credential and a server-side user record. On linking Google or email/password, the server must authenticate the guest session, attach the new identity to that same user, and keep the existing `player_saves` record. Never merge accounts solely because their email strings match.

## Deployment safety

This branch intentionally does not change `main`, the deployed Worker, or the existing WebSocket protocol. Do not apply the migration or deploy authentication routes until D1, secrets, email delivery, OAuth callback configuration, and client integration are ready and tested.
