# Tixora Server

Express 5 + MongoDB REST API for **Tixora**, an event discovery and ticketing platform with attendee, organizer, and admin roles, Stripe Checkout payments created through the client checkout route, server-verified fulfillment, and role-based dashboards.

## Tech Stack

- Node.js 24, Express 5, CommonJS
- MongoDB Node driver 7
- Zod 4 validation
- Better Auth JWTs verified with `jose-cjs` through the client's remote JWKS endpoint
- Stripe Checkout in test/sandbox mode (session creation in the Next.js client; verification in this API)
- `dotenv`, `cors`

## Project Structure

```text
tixora-server/
├── index.js                  # App bootstrap, middleware wiring, auth/me, error handlers
├── middleware/
│   ├── auth.js               # JWKS JWT verification, blocked-user and role checks
│   └── validate.js           # Zod body/query validation middleware
├── routes/
│   ├── organizations.js      # Organizer-owned organization CRUD + featured orgs
│   ├── events.js             # Catalog, featured events, event CRUD, paid ticket fulfillment
│   ├── payments.js           # Own payment history
│   ├── users.js              # Server-verified organizer premium upgrade
│   ├── bookings.js           # Booking history, attendee cancel, organizer completion
│   ├── stats.js              # Public, attendee, and organizer dashboard stats
│   └── admin.js              # Admin stats, users, roles, blocks, events, payments, bookings
├── services/
│   ├── stripeService.js      # Stripe client, session retrieval, Stripe id/error helpers
│   ├── bookingService.js     # Hold release, cancellation, completion transitions
│   └── indexes.js            # MongoDB indexes (unique + partial unique)
├── utils/
│   └── schemas.js            # Zod schemas for bodies, queries, and validation rules
├── scripts/
│   └── seed.js               # Creates/promotes admin through Better Auth, then ensures indexes
├── .env.example
└── package.json
```

## Environment Variables

Create `tixora-server/.env` from `.env.example`:

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No | API port, default `8080` |
| `MONGODB_URI` | Yes | MongoDB Atlas or local connection URI |
| `DB_NAME` | No | Database name, default `tixoraDb` (must match the client) |
| `CLIENT_URL` | Yes | Client origin used for CORS and JWKS fetch |
| `STRIPE_SECRET_KEY` | Yes | Stripe **test** secret key (`sk_test_...`) used to retrieve and verify Checkout Sessions |
| `ADMIN_EMAIL` | Yes for seed | Admin login email |
| `ADMIN_PASSWORD` | Yes for seed | Admin password (at least 8 characters) |
| `ADMIN_NAME` | No | Admin display name |

The Stripe Price ID is configured in `tixora-client/.env.local` as `STRIPE_PREMIUM_PRICE_ID`; the client's checkout route also needs the same `STRIPE_SECRET_KEY`.

Never commit `.env`; it is gitignored.

## Local Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Configure `.env` (see table above).

3. Start the API:

   ```bash
   npm run dev     # nodemon
   # or
   npm start
   ```

4. Create the admin account:

   The seed script calls the Better Auth sign-up endpoint at `CLIENT_URL/api/auth/sign-up/email`, then promotes that user to `role: "admin"` in MongoDB and ensures indexes. Therefore, **start `tixora-client` first** (with its Better Auth route and shared `MONGODB_URI`/`DB_NAME` configured), then run:

   ```bash
   npm run seed
   ```

   If the email already exists, it is promoted to admin and unblocked. The seed is safe to re-run.

5. Check the API:

   ```bash
   curl http://localhost:8080/api/health
   ```

## Authentication and Authorization

- Better Auth (Next.js client) owns sign-up/sign-in, Google OAuth, sessions, and JWT issuance via the `jwt()` plugin.
- The client obtains a short-lived JWT server-side and sends `Authorization: Bearer <token>` to this API. The browser stores only Better Auth's httpOnly session cookie, not a JWT.
- `verifyToken` verifies the token using the remote JWKS at `${CLIENT_URL}/api/auth/jwks` via `createRemoteJWKSet` + `jwtVerify` from `jose-cjs`.
- `verifyNotBlocked` loads the current user from MongoDB on every request. Blocked users get `403 ACCOUNT_BLOCKED`, even if their token is still cryptographically valid.
- `requireRole(...roles)` re-reads the current role from MongoDB, so admin role changes and blocks take effect immediately without waiting for token expiry.
- Public routes: health, event catalog/search/filter/sort/pagination, featured events/organizations, event details, public stats, and any route without auth middleware.
- Admin APIs reject non-admin tokens with `403 FORBIDDEN_ROLE`; organizer APIs reject non-organizers; attendee ticket fulfillment and attendee-only booking APIs reject non-attendees.

Error responses use a consistent shape:

```json
{ "code": "ERROR_CODE", "message": "Human readable message" }
```

Validation errors include `errors: [{ "path": "field", "message": "..." }]`.

## Stripe Checkout Flow

Tixora uses a client-created Checkout Session flow with server-side verification:

1. `tixora-client/src/lib/stripe.js` exports a server-only Stripe client using `STRIPE_SECRET_KEY`.
2. `tixora-client` `POST /api/checkout_sessions` creates the Stripe Checkout Session:
   - Ticket booking: `mode: "payment"` with `price_data`; the price is computed from the event document, not trusted from the browser.
   - Organizer premium: `mode: "subscription"` with the configured Price ID.
   - Success URLs are `/payment-success?session_id=...` and `/dashboard/organizer/premium-success?session_id=...`; cancel URL is `/cancel?session_id=...`.
3. The success page retrieves the session with Stripe and calls this API with the user's Bearer token and `{ sessionId }`:
   - Ticket booking: `POST /api/events/booking`.
   - Premium upgrade: `PATCH /api/users/upgrade-premium/:email`.
4. This API verifies the session directly with Stripe before recording the payment or changing entitlements.

### Booking and Payment Rules

- Ticket prices are checked server-side against the event document; a paid session is only fulfilled when its total equals the current event price multiplied by the ticket quantity.
- `POST /api/events/booking` retrieves the Checkout Session with `payment_intent` and `line_items`, then verifies:
  - `mode === "payment"`, `metadata.paymentType === "booking"`, and `metadata.email` matches the authenticated attendee.
  - A single line item whose quantity is 1-10 and matches `metadata.quantity`.
  - `payment_status === "paid"`, `currency === "usd"`, and `amount_total` matches the event price times quantity.
  - The event is still approved and upcoming.
- Seat inventory is protected atomically when fulfillment runs: a conditional `capacity: { $gte: quantity }` update with `$inc: { capacity: -quantity }` prevents overselling by concurrent requests.
- Booking fulfillment and payment recording are idempotent by `stripeSessionId`; retries return the existing booking/payment without double-booking. If an insert loses a race, the seat decrement is rolled back.
- If payment succeeded but the event has sold out or is unavailable by fulfillment time, the API returns a `409` explaining that the payment needs support follow-up. Automatic Stripe refunds are outside this practice scope.
- `PATCH /api/users/upgrade-premium/:email` requires an organizer token for their own email and verifies the subscription session: `mode === "subscription"`, `metadata.paymentType === "premium"`, `metadata.email` matches the organizer, `payment_status === "paid"`, currency `usd`, and a positive total. It upserts a paid premium payment record and sets `isPremium: true` idempotently.
- Booking lifecycle: `pending -> paid -> completed`, and `pending`/`paid -> cancelled`. Only `pending`/`paid` bookings can be cancelled; only `paid` bookings can be completed. Cancellation restores seats. Completed, cancelled, or unpaid bookings cannot skip transitions.
- Organizers can complete paid bookings for their own events. Attendees can cancel their own `pending`/`paid` bookings. Admins can cancel any `pending`/`paid` booking.
- Pending unpaid holds that include `holdExpiresAt` are released after 31 minutes by `releaseExpiredHolds` when booking histories are loaded.
- Organizers without `isPremium` can create up to 3 events; premium organizers are unlimited.
- Paid booking cancellation releases seats for resale; payment records remain for audit history.

Stripe test card: `4242 4242 4242 4242` with any future expiry date and any CVC.

## API Reference

All `/api` routes are JSON. Ids are MongoDB ObjectId strings.

### Public

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/` | API name/status |
| `GET` | `/api/health` | Health check |
| `GET` | `/api/events` | Approved event catalog; supports `search`, `category` (comma-separated), `location`, `minPrice`, `maxPrice`, `dateFrom`, `dateTo`, `sort` (`date_asc`, `date_desc`, `price_asc`, `price_desc`, `title_asc`, `newest`), `page`, `limit` (max 24) |
| `GET` | `/api/events/featured?limit=6` | Upcoming approved events |
| `GET` | `/api/events/:id` | Approved event details |
| `GET` | `/api/organizations/featured?limit=6` | Active organizations ranked by approved event count |
| `GET` | `/api/stats/public` | Public counts: events, organizations, attendees, tickets sold |

### Authenticated (any non-blocked role)

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/auth/me` | Current database user, role, block/premium flags |
| `GET` | `/api/payments/mine` | Own payment history (tickets + premium) |

### Attendee (role `attendee`)

| Method | Route | Description |
| --- | --- | --- |
| `POST` | `/api/events/booking` | Body `{ sessionId }`; verifies a paid ticket Checkout Session, atomically reserves seats, records booking/payment idempotently |
| `GET` | `/api/bookings/mine` | Own booking history |
| `GET` | `/api/bookings/:id` | Own booking + payment |
| `PATCH` | `/api/bookings/:id/cancel` | Cancels own `pending`/`paid` booking; optional `{ reason }`; releases seats |
| `GET` | `/api/stats/attendee` | Booking/ticket/spending stats |

### Organizer (role `organizer`)

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/organizations/my` | Own organization profile or `null` |
| `POST` | `/api/organizations` | Create own organization (one per organizer) |
| `PATCH` | `/api/organizations/:id` | Update own organization (ownership enforced) |
| `GET` | `/api/events/mine` | Own events in all moderation states |
| `POST` | `/api/events` | Create event; validated, future date, defaults to `pending`; free-tier limit 3 |
| `PATCH` | `/api/events/:id` | Update own event (ownership enforced); resubmits as `pending` and clears rejection |
| `DELETE` | `/api/events/:id` | Delete own event; blocked if active bookings exist |
| `PATCH` | `/api/users/upgrade-premium/:email` | Body `{ sessionId }`; verifies own paid subscription session and idempotently sets `isPremium` |
| `GET` | `/api/bookings/organizer` | Bookings for own events (attendees list) |
| `PATCH` | `/api/bookings/:id/complete` | Complete own `paid` booking |
| `GET` | `/api/stats/organizer` | Events, moderation, revenue, tickets, unique attendees, free-limit stats |

### Admin (role `admin`)

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/admin/stats` | Platform-wide users, moderation, bookings, revenue, premium totals |
| `GET` | `/api/admin/users` | Paginated users; filters `search`, `role`, `blocked`; sort `newest`, `oldest`, `name_asc`, `email_asc`; `page`, `limit` (max 50) |
| `PATCH` | `/api/admin/users/:id/role` | Body `{ role }` (`attendee`, `organizer`, `admin`); protects own role and last admin |
| `PATCH` | `/api/admin/users/:id/block` | Body `{ blocked: boolean }`; cannot block self; takes effect immediately |
| `GET` | `/api/admin/events` | Paginated events; filters `search`, `status`; sorting; `page`, `limit` |
| `PATCH` | `/api/admin/events/:id/approve` | Approves `pending`/`rejected` event |
| `PATCH` | `/api/admin/events/:id/reject` | Rejects `pending`/`approved` event; optional `{ reason }` (5-500 chars) |
| `GET` | `/api/admin/payments` | Paginated payments; filters `search`, `paymentType`, `paymentStatus`; sorting |
| `GET` | `/api/admin/bookings` | Paginated bookings; filters `search`, `status`; sorting |
| `PATCH` | `/api/admin/bookings/:id/cancel` | Cancel any `pending`/`paid` booking; optional `{ reason }`; releases seats |

Paginated responses include:

```json
{
  "pagination": {
    "page": 1,
    "limit": 10,
    "total": 42,
    "pages": 5,
    "hasNextPage": true,
    "hasPrevPage": false
  }
}
```

## Indexes

`ensureIndexes` runs on startup and during seeding:

- Unique organization per `organizerEmail`
- Booking/payment unique partial indexes on `stripeSessionId` and `transactionId` (only string values)
- Catalog filters (`status`+`date`, `category`+`status`, `location`+`status`)
- Organizer/attendee history indexes and hold-cleanup index
- User role/block/premium indexes

## Scripts

```bash
npm run dev     # start with nodemon
npm start       # start with node
npm run seed    # create/promote admin through Better Auth, ensure indexes
npm test        # node --test (test placeholder)
```

## Deployment Notes

- Deploy the client and API separately (for example Next.js on Vercel and Express on Render/Railway).
- Set `CLIENT_URL` to the deployed client origin and the client's `NEXT_PUBLIC_BASE_URL` to the deployed API URL.
- Use the same MongoDB database name in both apps.
- Configure Google OAuth redirect URI for both local and production client origins.
- Configure `STRIPE_SECRET_KEY` in both apps and `STRIPE_PREMIUM_PRICE_ID` in the client; use Stripe test keys for practice/testing and switch to live keys and a production price if needed.
- The client README contains live links and the required token-storage design note once deployed.
