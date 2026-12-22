# Tixora Server

Express 5 + MongoDB REST API for **Tixora**, an event discovery and ticketing platform with attendee, organizer, and admin roles, Stripe Checkout payments, seat inventory protection, and role-based dashboards.

## Tech Stack

- Node.js 24, Express 5, CommonJS
- MongoDB Node driver 7
- Zod 4 validation
- Better Auth JWTs verified with `jose-cjs` through the client's remote JWKS endpoint
- Stripe Checkout (test/sandbox mode)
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
│   ├── events.js             # Public catalog, featured events, organizer event CRUD
│   ├── payments.js           # Ticket checkout/verify/cancel, premium upgrade, payment history
│   ├── bookings.js           # Booking history, attendee cancel, organizer completion
│   ├── stats.js              # Public, attendee, and organizer dashboard stats
│   └── admin.js              # Admin stats, users, roles, blocks, events, payments, bookings
├── services/
│   ├── bookingService.js     # Seat hold release, cancellation, completion transitions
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
| `CLIENT_URL` | Yes | Client origin used for CORS, Stripe redirects, and JWKS fetch |
| `STRIPE_SECRET_KEY` | Yes | Stripe **test** secret key (`sk_test_...`) |
| `STRIPE_PREMIUM_PRICE_ID` | No | Optional Stripe Price ID for premium; when blank, a $49 inline one-time price is used |
| `ADMIN_EMAIL` | Yes for seed | Admin login email |
| `ADMIN_PASSWORD` | Yes for seed | Admin password (at least 8 characters) |
| `ADMIN_NAME` | No | Admin display name |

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
- Admin APIs reject non-admin tokens with `403 FORBIDDEN_ROLE`; organizer APIs reject non-organizers; attendee checkout/history APIs reject non-attendees.

Error responses use a consistent shape:

```json
{ "code": "ERROR_CODE", "message": "Human readable message" }
```

Validation errors include `errors: [{ "path": "field", "message": "..." }]`.

## Booking and Payment Rules

- Ticket prices are always computed server-side from the event document; client-supplied amounts are ignored.
- Each checkout atomically reserves seats with a conditional `capacity: { $gte: quantity }` update and `$inc: { capacity: -quantity }`; concurrent requests can never oversell.
- Pending checkout holds expire after 31 minutes. `releaseExpiredHolds` restores seats, cancels unpaid bookings, and marks pending payments cancelled. Cleanup runs at checkout and booking-history requests.
- `POST /api/payments/verify` retrieves the Stripe Checkout Session server-side, validates metadata/amount/currency/owner, and marks the booking and payment paid. Repeating verification is idempotent and never double-charges or double-books.
- Free events (`price: 0`) skip Stripe and are confirmed immediately; the success page loads the booking by `booking_id`.
- Booking lifecycle: `pending -> paid -> completed`, and `pending`/`paid -> cancelled`. Only `pending`/`paid` bookings can be cancelled; only `paid` bookings can be completed. Cancellation restores seats. Completed, cancelled, or unpaid bookings cannot skip transitions.
- Organizers can complete paid bookings for their own events. Attendees can cancel their own `pending`/`paid` bookings. Admins can cancel any `pending`/`paid` booking.
- Organizers without `isPremium` can create up to 3 events; premium organizers are unlimited. Premium costs $49 one-time (or `STRIPE_PREMIUM_PRICE_ID`), is verified server-side, and sets `isPremium: true` on the organizer after payment.
- Paid booking cancellation releases seats for resale. Automatic Stripe refunds are outside this practice scope; payment records remain for audit history.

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
| `POST` | `/api/payments/checkout` | Body `{ eventId, quantity }` (1-10); reserves seats and returns Stripe `url`/`sessionId` (or free booking URL) |
| `POST` | `/api/payments/verify` | Body `{ sessionId }`; server-side verification and idempotent fulfillment |
| `POST` | `/api/payments/cancel` | Body `{ sessionId }`; expires open Stripe session, cancels pending booking, releases seats |
| `GET` | `/api/bookings/mine` | Own booking history (expired holds cleaned first) |
| `GET` | `/api/bookings/:id` | Own booking + payment (used for free-event success page) |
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
| `POST` | `/api/payments/premium/checkout` | Create Stripe Checkout Session for premium upgrade |
| `POST` | `/api/payments/premium/verify` | Body `{ sessionId }`; verifies payment, idempotently sets `isPremium` |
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
- Use Stripe test keys for practice/testing; switch to live keys and a production price if needed.
- The client README contains live links and the required token-storage design note once deployed.
