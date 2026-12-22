const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { MongoClient, ServerApiVersion } = require('mongodb');

dotenv.config();

const { verifyToken, verifyNotBlocked } = require('./middleware/auth');
const organizationsRouter = require('./routes/organizations');
const eventsRouter = require('./routes/events');
const paymentsRouter = require('./routes/payments');
const usersRouter = require('./routes/users');
const bookingsRouter = require('./routes/bookings');
const statsRouter = require('./routes/stats');
const adminRouter = require('./routes/admin');
const { ensureIndexes } = require('./services/indexes');

const app = express();
const port = Number(process.env.PORT) || 8080;
const clientUrl = process.env.CLIENT_URL || 'http://localhost:3000';

app.use(
  cors({
    origin: clientUrl,
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));

app.get('/', (req, res) => {
  res.json({ name: 'Tixora API', status: 'ok' });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'tixora-server' });
});

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const dbName = process.env.DB_NAME || 'tixoraDb';

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function start() {
  await client.connect();
  const db = client.db(dbName);

  app.locals.db = db;
  app.locals.client = client;

  await ensureIndexes(db);

  app.get('/api/auth/me', verifyToken, verifyNotBlocked, (req, res) => {
    const user = req.dbUser;
    res.json({
      user: {
        id: user._id ? user._id.toString() : user.id,
        name: user.name,
        email: user.email,
        image: user.image || null,
        role: user.role || 'attendee',
        isBlocked: Boolean(user.isBlocked),
        isPremium: Boolean(user.isPremium),
        createdAt: user.createdAt,
      },
    });
  });

  app.use('/api/organizations', organizationsRouter);
  app.use('/api/events', eventsRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/bookings', bookingsRouter);
  app.use('/api/stats', statsRouter);
  app.use('/api/admin', adminRouter);

  app.use((req, res) => {
    res.status(404).json({
      code: 'ROUTE_NOT_FOUND',
      message: 'The requested API route was not found.',
    });
  });

  app.use((err, req, res, next) => {
    console.error('Unhandled API error:', err);
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ code: 'INVALID_JSON', message: 'Invalid JSON body.' });
    }
    return res.status(500).json({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected server error occurred.',
    });
  });

  app.listen(port, () => {
    console.log(`Tixora API listening on port ${port}`);
  });
}

start().catch((error) => {
  console.error('Failed to start Tixora API:', error);
  process.exit(1);
});
