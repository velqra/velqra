# Deployment Upgrade Guide

## Runtime

- Node 24 LTS is the required runtime.
- Render must use Node 24 and `npm ci && npm run build` for frontend; backend uses `npm ci && npm start`.
- Frontend Node requirements are also declared in `frontend/package.json`.

## Pre-deployment

1. Review the diff and run `npm ci`, audits, tests, lint, and builds.
2. Apply migrations only to a disposable/test Supabase database.
3. Review `20261117000000_add_security_hardening.sql`; it is not automatically executed.
4. Configure placeholders in `.env.example` as Render/Vercel environment variables.
5. Verify the public Supabase anon key can only access public products/reviews under RLS.
6. Validate PayU callbacks in PayU sandbox before any live rollout.

## Deferred online stock deduction

- Apply `frontend/supabase/migrations/20261209100000_defer_online_stock_deduction.sql` to the test Supabase database and verify COD, pending/successful/failed PayU, cancellation, and product stock edits.
- Apply the migration to the target Supabase database before deploying the backend; it converts existing pending online reservations into stock holds.
- Keep online stock holds until the order reaches a terminal state, as configured by this flow.

## Admin password

- Admin password changes require the current password, except for the required initial-password setup.

## Shiprocket reset

- Apply `frontend/supabase/migrations/20261226030000_reset_shiprocket_sync.sql` to the test Supabase database before deploying the backend.
- The reset migration removes any previous Shiprocket trigger, function, table, column, and index definitions, then recreates the current Shiprocket schema.
- Configure Shiprocket credentials and package/pickup settings in Render secrets; do not commit secret values.

## Environment setup

- Backend: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `JWT_SECRET`, `FRONTEND_URL`, `BACKEND_URL`.
- Payments: `PAYU_MERCHANT_KEY`, `PAYU_SALT`, `PAYU_BASE_URL`, success/failure callback URLs.
- SMS/email: provider credentials and test-mode variables. For Resend status emails, set `RESEND_API_KEY` and verify `velqra.co` in Resend; Render uses `VELQRA <noreply@velqra.co>` as the sender.
- Render: never set secret values in `render.yaml`.

## Rollback

- Revert or redeploy the previous Git commit.
- Do not roll back SQL unless a migration is proven reversible and owner-approved.
- If migrations were applied, keep additive columns and RPC; disable only application feature flags when available.
