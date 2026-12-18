# Animal Simulator.io — Account API setup

This branch adds the account endpoints while preserving the existing WebSocket room handler.

## 1. Create the D1 database

In Cloudflare Dashboard, open **Workers & Pages → D1 SQL Database → Create database**.
Create a database named `animal-simulator-accounts`, then copy its database ID.

In the repository's `wrangler.toml`, add:

```toml
[[d1_databases]]
binding = "DB"
database_name = "animal-simulator-accounts"
database_id = "PASTE_THE_REAL_DATABASE_ID_HERE"
```

Do not deploy while the placeholder is present.

## 2. Apply the schema

From the repository root, run:

```sh
npx wrangler d1 execute animal-simulator-accounts --remote --file=migrations/0001_accounts.sql
```

## 3. Configure Worker secrets and variables

In the Worker **Settings → Variables and Secrets → Production**, configure:

- Secret `AUTH_SECRET`: generate a long random value (at least 32 random bytes).
- Variable `APP_ORIGIN`: exact public origin where the game HTML is hosted, e.g. `https://your-game-domain.example` (no path, no trailing slash).
- Variable `GOOGLE_CLIENT_ID`: OAuth Web application client ID.
- Secret `GOOGLE_CLIENT_SECRET`: OAuth Web application client secret.

The D1 binding must be named exactly `DB`.

## 4. Google OAuth client

In Google Cloud Console, create/use an OAuth client of type **Web application**.
Add this exact Authorized redirect URI:

```
https://animal-simulator-multiplayer.davistaggemeier82.workers.dev/api/auth/google/callback
```

Add the public game origin to Authorized JavaScript origins if Google Console requests it. Do not put the Client Secret in HTML or in a public Variable.

## 5. Deploy and smoke test

After setting the real D1 database ID, applying the schema, and adding the variables/secrets, deploy the branch through the configured Cloudflare build pipeline.

Test:
- `GET /health` — existing multiplayer health response remains available.
- `POST /api/auth/guest` — creates a visitor session.
- `POST /api/auth/register` and `POST /api/auth/login` — email/password.
- `GET /api/auth/me` — session check.
- `PUT /api/player/save` and `GET /api/player/save` — cloud save.
- Google login through `POST /api/auth/google/start`.

## Current limitations

Password reset is intentionally not activated: it needs an email delivery provider and a verified sending domain. The endpoint returns an explicit configuration error rather than claiming an email was sent. Email registration currently creates an account immediately; email verification is not implemented in this iteration.

The current game HTML has a fixed API URL pointing at this Worker and expects the OAuth callback to return to the configured `APP_ORIGIN`. If the game is hosted at a different origin, set `APP_ORIGIN` to that exact origin.
