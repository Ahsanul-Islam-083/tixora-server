const { createRemoteJWKSet, jwtVerify } = require('jose-cjs');

const clientUrl = process.env.CLIENT_URL || 'http://localhost:3000';
const jwks = createRemoteJWKSet(new URL('/api/auth/jwks', clientUrl));

const extractBearerToken = (req) => {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice(7).trim() || null;
};

const findDbUser = async (req) => {
  const email = req.user?.email;
  if (!email) return null;
  return req.app.locals.db.collection('user').findOne({ email });
};

const verifyToken = async (req, res, next) => {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({
      code: 'UNAUTHORIZED',
      message: 'Unauthorized access: no Bearer token provided.',
    });
  }

  try {
    const { payload } = await jwtVerify(token, jwks);
    req.user = payload;
    return next();
  } catch (error) {
    return res.status(401).json({
      code: 'UNAUTHORIZED',
      message: 'Unauthorized access: invalid or expired token.',
    });
  }
};

const verifyNotBlocked = async (req, res, next) => {
  try {
    const user = await findDbUser(req);
    if (!user) {
      return res.status(401).json({
        code: 'UNAUTHORIZED',
        message: 'Account no longer exists.',
      });
    }

    if (user.isBlocked) {
      return res.status(403).json({
        code: 'ACCOUNT_BLOCKED',
        message: 'Your account has been blocked by an administrator.',
      });
    }

    req.dbUser = user;
    return next();
  } catch (error) {
    return next(error);
  }
};

const requireRole = (...roles) => async (req, res, next) => {
  try {
    const user = req.dbUser || (await findDbUser(req));
    if (!user) {
      return res.status(401).json({
        code: 'UNAUTHORIZED',
        message: 'Account no longer exists.',
      });
    }

    if (user.isBlocked) {
      return res.status(403).json({
        code: 'ACCOUNT_BLOCKED',
        message: 'Your account has been blocked by an administrator.',
      });
    }

    const currentRole = user.role || 'attendee';
    if (!roles.includes(currentRole)) {
      return res.status(403).json({
        code: 'FORBIDDEN_ROLE',
        message: 'You do not have permission to perform this action.',
      });
    }

    req.dbUser = user;
    return next();
  } catch (error) {
    return next(error);
  }
};

const verifyAdmin = requireRole('admin');
const verifyOrganizer = requireRole('organizer');
const verifyAttendee = requireRole('attendee');

module.exports = {
  verifyToken,
  verifyNotBlocked,
  requireRole,
  verifyAdmin,
  verifyOrganizer,
  verifyAttendee,
};
