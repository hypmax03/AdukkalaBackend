# ADUKKALA — Backend (`ADUKKALA-Backend`)

Standalone Express + MongoDB (Mongoose) REST API for **ADUKKALA (അടുക്കള)**.

## Architecture & Security

- **Database**: MongoDB with Mongoose models (`Category`, `MenuItem`, `Table`, `Order`, `FoodRating`, `Settings`, `User`)
- **Authentication**: JWT signed tokens stored in `httpOnly`, `sameSite` cookies (`authenticateToken`) + Bearer fallback
- **RBAC Middleware**: `requireRole('admin')`, `requireRole('admin', 'manager')`, `requireRole('admin', 'manager', 'staff')` resolving active users and roles from MongoDB on every protected request
- **Role Capabilities**:
  - **Public / Customer**: View menu, tables, settings, dish ratings, submit dine-in orders (server-calculated totals & 2-min grace editing), submit 1–5 star ratings
  - **Staff**: Order queue (`GET /api/orders`), order status & payment updates
  - **Manager**: Staff permissions + menu items/categories management, table QR toggle, customer review moderation (`GET /api/ratings`, `DELETE /api/ratings/:ratingId`)
  - **Admin**: Full access + staff/manager account provisioning (`/api/users`) and venue settings (`/api/settings`). Public Admin self-registration is blocked.
- **CORS**: Strict origin allowlist controlled via `CLIENT_URL` / `CLIENT_ORIGIN`

## Local Setup

```bash
npm install
cp .env.example .env
npm run seed:admin
npm run dev
```

## Available Scripts

- `npm start` — Start production API server (`node server.js`)
- `npm run dev` — Start development server with `--watch`
- `npm run seed:admin` — Seed/sync the primary Admin account from `.env` (`ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`)

## Razorpay Online Payments (Test Mode)

1. Sign in to the [Razorpay Dashboard](https://dashboard.razorpay.com/) and switch to **Test Mode**.
2. Generate Test API Keys under **Account & Settings → API Keys**.
3. Set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `backend/.env` (never expose `RAZORPAY_KEY_SECRET` in frontend code or commit `.env`).
4. Orders paid online are initialized via `POST /api/orders/:orderId/payment/razorpay` and verified on the server using HMAC-SHA256 (`POST /api/orders/:orderId/payment/verify`) before marking `paymentStatus` as `PAID`. Guest **Pay at Counter** orders save directly with `paymentMethod: PAY_AT_COUNTER` and `paymentStatus: PENDING`.
