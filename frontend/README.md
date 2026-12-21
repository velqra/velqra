# AteliMarket

AteliMarket is a React/Vite storefront backed by an Express API and Supabase.

## Stack

- Frontend: React 18, Vite, React Router, Tailwind CSS, Axios
- Backend: Node.js, Express, Supabase PostgreSQL, JWT, bcrypt, Multer
- Payments and verification delivery: PayU, OTPFlow, and Resend (configured with backend environment variables)

## Local development

Use Node.js 18 or 20. Install and run each app in a separate terminal:

```powershell
cd backend
npm ci
npm run dev
```

```powershell
cd frontend
npm ci
npm run dev
```

Copy `backend/.env.example` to `backend/.env` and set `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and a strong `JWT_SECRET`. Set `INITIAL_ADMIN_PASSWORD` to a unique 16-72 byte temporary password to automatically create a missing admin account; the admin must replace it at first login. If it is unset or invalid, the backend still starts but skips automatic admin provisioning. To provision manually, set the password and run `node admin-seed.js`; that helper only creates a missing account. For databases that still use the old bootstrap password, set `LEGACY_ADMIN_PASSWORD` for one startup to rotate it to `INITIAL_ADMIN_PASSWORD`, then remove the legacy variable.

Set `OTPFLOW_KEY` for live OTP delivery and verification. With `SMS_TEST_MODE=true` (non-production only), OTPFlow requests are disabled and a local test code is returned. Set `SMS_TEST_MODE=false` to use OTPFlow for live SMS. Test codes are never returned when `NODE_ENV=production`.

Login and registration open as dedicated pages. Registration requires a valid `@gmail.com` address and verifies ownership of the mobile number using one SMS code. The email address remains part of the account details but does not receive a verification code. Accounts are created after the SMS code is entered; passwords are hashed before pending registration data is stored.
Forgot-password recovery sends a time-limited OTP to the registered mobile number; the verified reset session is also time-limited and can be used once.

Delivered orders have a downloadable PDF delivery receipt in My Orders and Order Tracking. It is generated from the saved order details when requested; this receipt does not include GST/tax calculations.
Checkout stores first- and last-touch UTM campaign fields with each order. Meta Purchase events are sent server-side for COD orders and successful PayU payments only when the customer opts in at checkout. Configure `META_PIXEL_ID` and `META_ACCESS_TOKEN` as backend hosting secrets; never add the access token to frontend environment variables. `META_TEST_EVENT_CODE` is optional and should be removed after testing.
The storefront catalog includes product search and a simple two-option category filter: All or Face Wash. On desktop and mobile, search opens from the header icon, while the category buttons remain directly below the banner.
The storefront interface supports English, Hindi, Punjabi, Telugu, and Bengali. Customers can display prices in INR, USD, EUR, GBP, AED, CAD, AUD, SGD, JPY, or CNY; their language and currency preferences are saved in the browser. Foreign-currency display uses Frankfurter reference exchange rates, cached locally and refreshed every six hours, so rates can be delayed or temporarily unavailable. Unavailable conversions are shown explicitly.
Currency selection is display-only: product and order amounts, checkout totals, payment processing, and downloadable receipts remain in INR. Product names and descriptions remain in the language supplied by the store.

In local development, the frontend uses relative `/api` and `/uploads` paths that Vite proxies to `http://localhost:5000`. In production, it calls `https://velqra-aeap.onrender.com` directly, so the backend host is visible in browser requests. The backend allows requests from `https://velqra.co` and `https://www.velqra.co`; CORS is not a replacement for authentication or authorization. Frontend Supabase variables are only needed for features that use the Supabase client directly; never put the backend service-role key in the frontend.

## Security notes

- Keep Supabase service-role, JWT, OTPFlow, Resend, and PayU salt values only in backend/hosting secrets. Never use a `VITE_` variable for a private credential; browser bundles and requests are inspectable.
- The production frontend calls the public backend origin directly. The backend origin is not a secret; keep Supabase service-role, JWT, and provider credentials only in backend/hosting secrets.
- Keep `META_ACCESS_TOKEN` in backend/hosting secrets. Meta matching identifiers are SHA-256 hashed server-side, and no Meta Purchase event is sent unless the customer opts in.
- The Supabase anon key and PayU merchant key/payment hash are public by design. Protect Supabase data with Row Level Security and keep all price, authorization, and payment verification decisions on the backend.
- PayU callback hashes alone do not mark an order paid: the backend also checks PayU's Verify Payment API for the matching captured transaction and amount. Admin order lists omit online orders until that check succeeds.
- Browser developer tools will always show the current user's own requests and session token. Client-side code cannot hide those from that user; frontend error handlers must not log request objects or authorization headers.
- Backend request limits are process-local. If running multiple backend instances, configure a shared rate-limit store before scaling so OTP and login throttles apply across instances.
- OTP columns in Supabase must support OTPFlow IDs and 64-character SHA-256 hashes used for local test OTPs and password-reset tokens.
- If a private key was ever placed in a frontend environment variable or shared in a build, revoke/rotate it with its provider. Removing it from the source alone does not invalidate the old key.
- The initial admin password is a known bootstrap credential, not a production secret. Change it immediately on first login; the storefront remains unavailable until it is changed.
- Rotate any provider credentials that were previously present in `backend/.env.example`; example files should contain placeholders only.

## Deployment

- Render uses `backend/render.yaml` for the API and Node frontend web service. The frontend service serves the app and falls back to `index.html` for client-side routes such as `/product/:id`; production API and upload requests go directly to the backend origin. Provide the values marked `sync: false` in the Render dashboard, including Supabase, JWT, OTPFlow, Resend, and PayU settings; do not commit credentials.
- For live Shiprocket fulfillment, create an API user in Shiprocket and set `SHIPROCKET_EMAIL`, `SHIPROCKET_PASSWORD`, and the exact `SHIPROCKET_PICKUP_LOCATION` in Render. Set a strong `SHIPROCKET_WEBHOOK_TOKEN` in Render and use the same value as the Shiprocket webhook security token. Configure the webhook URL as `https://velqra-aeap.onrender.com/api/fulfillment-events`; Shiprocket sends the token in `x-api-key`. Apply `20261207000000_add_shiprocket_order_sync.sql` and `20261208000000_add_shiprocket_tracking_webhook.sql` in Supabase before deploying. The webhook records courier status and advances eligible database orders to `Shipped`/`Delivered`.
- For customer status emails, configure `RESEND_API_KEY` and verify `velqra.co` in Resend. Render uses `VELQRA <noreply@velqra.co>` as `EMAIL_FROM`. Shiprocket `Shipped` and `Delivered` webhook transitions trigger emails to the customer's account email, falling back to the delivery email. Customers can receive these at Gmail addresses; Gmail SMTP credentials are not needed.
- Apply `20261209000000_add_return_refund_fee_breakdown.sql` before deploying the return-fee calculation. The server stores the returned-item subtotal, one ₹30 return shipping deduction, the online-only 2% PayU deduction, and the final refund amount; COD returns do not include the PayU fee.
- To test the local frontend against the hosted API, temporarily add `http://localhost:10000` to the backend's `ALLOWED_ORIGINS` setting in Render. Remove it after testing.
- Deploy `frontend` as the Vercel project root. Vercel builds to `dist` and rewrites client-side routes to `index.html`.
- Vercel can still use the same-origin rewrites in `frontend/vercel.json`, but the production frontend currently calls the Render backend origin directly.
- Run `supabase/schema.sql` in the Supabase SQL Editor to create the app's tables, indexes, and policies. It is safe to run on an existing database; existing rows are preserved.
- For an existing deployment, apply `20261121000000_guest_checkout.sql` after `20261118000000_atomic_order_inventory.sql` before deploying guest checkout. Supabase migrations are manual and are not run by Render or Vercel.
