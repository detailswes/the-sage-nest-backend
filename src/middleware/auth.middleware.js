const jwt = require('jsonwebtoken');
const prisma = require('../prisma/client');

// Access tokens carry no `purpose`. Single-step tokens signed with the same secret (the 2FA
// otp_token) do, and must never work as a login.
function verifyAccessToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (decoded.purpose) throw new Error('Not an access token');
  return decoded;
}

function authenticate(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

// Blocks unverified users from protected actions (e.g. creating a booking)
async function requireEmailVerified(req, res, next) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { is_verified: true },
    });
    if (!user || !user.is_verified) {
      return res.status(403).json({
        error: 'Please verify your email address before continuing.',
        email_not_verified: true,
      });
    }
    next();
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

// Sets req.user if a valid token is present, but never blocks the request
function authenticateOptional(req, _res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (token) {
    try {
      req.user = verifyAccessToken(token);
    } catch (_) {
      // Invalid/expired token — treat as unauthenticated
    }
  }
  next();
}

module.exports = { authenticate, authenticateOptional, requireAdmin, requireEmailVerified };
