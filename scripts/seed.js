const path = require('path');
const dotenv = require('dotenv');
const { MongoClient, ServerApiVersion } = require('mongodb');
const { ensureIndexes } = require('../services/indexes');

dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const validateEnv = () => {
  const missing = ['MONGODB_URI', 'ADMIN_EMAIL', 'ADMIN_PASSWORD'].filter(
    (key) => !process.env[key]
  );
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const email = process.env.ADMIN_EMAIL.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('ADMIN_EMAIL must be a valid email address.');
  }
  if (password.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters long.');
  }

  return {
    uri: process.env.MONGODB_URI,
    dbName: process.env.DB_NAME || 'tixoraDb',
    clientUrl: (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, ''),
    email,
    password,
    name: (process.env.ADMIN_NAME || 'Tixora Admin').trim() || 'Tixora Admin',
  };
};

const ensureAdminUser = async ({ clientUrl, email, password, name }) => {
  let response;
  try {
    response = await fetch(`${clientUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: clientUrl,
      },
      body: JSON.stringify({ email, password, name }),
    });
  } catch (error) {
    throw new Error(
      `Could not reach Better Auth at ${clientUrl}. Start tixora-client (npm run dev) with auth configured, then re-run "npm run seed".`
    );
  }

  let body = null;
  const text = await response.text();
  try {
    body = JSON.parse(text);
  } catch (error) {
    body = null;
  }

  if (!response.ok) {
    throw new Error(
      `Better Auth sign-up failed (${response.status}): ${
        body?.message || body?.error?.message || 'Unknown error'
      }`
    );
  }
};

async function main() {
  const config = validateEnv();
  const client = new MongoClient(config.uri, {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
  });

  try {
    await client.connect();
    const db = client.db(config.dbName);
    const users = db.collection('user');

    await ensureIndexes(db);

    let user = await users.findOne({ email: config.email });
    if (!user) {
      await ensureAdminUser(config);
      user = await users.findOne({ email: config.email });
    }
    if (!user) {
      throw new Error('Admin user was not found in MongoDB after sign-up.');
    }

    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          role: 'admin',
          isBlocked: false,
          emailVerified: true,
          updatedAt: new Date(),
        },
      }
    );

    console.log(`Admin account ready: ${config.email}`);
    console.log(`Database: ${config.dbName}`);
    console.log('Indexes ensured. Run "npm run dev" and sign in with your admin credentials.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('Seed failed:', error.message);
  process.exitCode = 1;
});
