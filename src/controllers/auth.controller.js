const argon2 = require("argon2");
const bcrypt = require("bcrypt"); // kept only for verifying legacy hashes during transition
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const prisma = require("../prisma/client");
const { logAudit } = require("../utils/auditLog");
const { deleteFile } = require("../utils/storage");
const { decryptIban } = require("../utils/encryption");
const { normalizeConsentLanguage, SUPPORTED_CONSENT_LANGUAGES } = require("../utils/language");
const webflowService = require("../services/webflow.service");
const {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendAccountLockedEmail,
  sendEmailChangeVerification,
  sendOtpEmail,
  sendPasswordChangedEmail,
} = require("../utils/email");
const { addOrUpdateBrevoContact } = require("../utils/brevo");
const { upsertMarketingConsent, syncMarketingConsentToBrevo } = require("../utils/marketingConsent");

const OTP_EXPIRY_MS   = 300 * 1000;       // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds between resends
const OTP_MAX_ATTEMPTS = 5;

// SHA-256 digest of a raw token — used to store reset/verification tokens hashed
// at rest so a DB leak cannot be used directly for account takeover.
function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function generateOtpCode() {
  // crypto.randomInt is available from Node 14.10+
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function signOtpToken(userId) {
  return jwt.sign(
    { id: userId, purpose: "otp" },
    process.env.JWT_SECRET,
    { expiresIn: "5m" }
  );
}

function verifyOtpToken(token) {
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.purpose !== "otp") return null;
    return payload;
  } catch {
    return null;
  }
}

const ACCESS_TOKEN_EXPIRES = "15m";
const REFRESH_TOKEN_EXPIRES_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (sliding via rotation)
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// Argon2id — OWASP recommended settings (64 MB memory cost)
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MB in KB
  timeCost: 3,
  parallelism: 1,
};

async function hashPassword(password) {
  return argon2.hash(password, ARGON2_OPTIONS);
}

// Hybrid verify: supports existing bcrypt hashes transparently during transition
async function verifyPassword(hash, password) {
  if (hash.startsWith("$2b$") || hash.startsWith("$2a$")) {
    return bcrypt.compare(password, hash);
  }
  return argon2.verify(hash, password);
}

function generateAccessToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_EXPIRES }
  );
}

function generateRefreshToken() {
  return crypto.randomBytes(64).toString("hex");
}

async function storeRefreshToken(userId, token) {
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRES_MS);
  await prisma.refreshToken.create({
    data: { token, user_id: userId, expires_at: expiresAt },
  });
  // Sweep this user's expired tokens so the table doesn't grow unboundedly
  await prisma.refreshToken.deleteMany({
    where: { user_id: userId, expires_at: { lt: new Date() } },
  });
}

function userPayload(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, language: user.language };
}

// ─── Email format validator ───────────────────────────────────────────────────
// Requires a dot-atom local part and a domain made of valid, non-empty
// dot-separated labels (rejects stray commas/spaces/consecutive dots like
// "user@host,.com").
const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
// Emails are stored and looked up lowercase so "A@x.com" and "a@x.com" are one account.
function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : email;
}
function validateEmailFormat(email) {
  return EMAIL_REGEX.test(email);
}

// ─── European phone validator ─────────────────────────────────────────────────
function validateEuropeanPhone(phone) {
  const normalized = phone.trim().replace(/[\s\-().]/g, '');
  if (normalized.startsWith('+')) {
    return /^\+[34]\d{7,13}$/.test(normalized);
  }
  return /^0?\d{6,14}$/.test(normalized);
}

// ─── Password strength validator ─────────────────────────────────────────────
function validatePasswordStrength(password) {
  if (!password || password.length < 8)      return "Password must be at least 8 characters.";
  if (!/[A-Z]/.test(password))               return "Password must contain at least one uppercase letter.";
  if (!/[a-z]/.test(password))               return "Password must contain at least one lowercase letter.";
  if (!/[0-9]/.test(password))               return "Password must contain at least one number.";
  if (!/[^a-zA-Z0-9]/.test(password))        return "Password must contain at least one special character (e.g. !, @, #, $).";
  return null;
}

// ─── Register ───────────────────────────────────────────────────────────────
async function register(req, res) {
  const {
    email: rawEmail, password, role, name, phone, timezone, termsAccepted, marketingConsent, returnTo, language,
  } = req.body;
  const email = normalizeEmail(rawEmail);

  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  if (!validateEmailFormat(email)) {
    return res.status(400).json({ error: "Please enter a valid email address" });
  }

  // GDPR hard block — server-side enforcement (client-side alone is not sufficient).
  // Privacy Policy is notice-only (no acceptance required); only T&C is a checkbox.
  if (termsAccepted !== true) {
    return res.status(400).json({ error: "You must accept the Terms & Conditions to create an account." });
  }

  const pwError = validatePasswordStrength(password);
  if (pwError) return res.status(400).json({ error: pwError });

  const assignedRole = ["EXPERT", "PARENT"].includes(role) ? role : "EXPERT";

  if (assignedRole === "PARENT") {
    if (!phone || !phone.trim()) {
      return res.status(400).json({ error: "Phone number is required for parent accounts." });
    }
    if (!validateEuropeanPhone(phone)) {
      return res.status(400).json({ error: "Please enter a valid phone number (e.g. +44 7700 900000)." });
    }
  }

  try {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      // Cross-role collision: the caller already owns this email under the
      // other role, so this isn't an enumeration probe — tell them plainly
      // instead of silently no-oping behind a fake "email sent" response.
      if (existing.role !== assignedRole) {
        const existingRoleLabel = existing.role === "PARENT" ? "parent" : "expert";
        return res.status(409).json({
          error: `This email is already registered as a ${existingRoleLabel} account. Please log in, or use a different email to register as a${assignedRole === "EXPERT" ? "n expert" : " parent"}.`,
        });
      }
      // Same-role duplicate: reject up front rather than faking a "verification
      // email sent" screen for an account that is already verified (no email
      // would ever arrive). registrationLimiter bounds enumeration probing.
      if (existing.is_verified) {
        return res.status(409).json({
          error: "An account with this email already exists. Please log in instead.",
          code: "EMAIL_EXISTS_VERIFIED",
        });
      }
      return res.status(409).json({
        error: "An account with this email already exists but isn't verified yet.",
        code: "EMAIL_EXISTS_UNVERIFIED",
      });
    }

    const password_hash = await hashPassword(password);

    // Both EXPERTs and PARENTs require email verification before login
    const verificationCode = crypto.randomBytes(32).toString("hex");
    const verificationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    const user = await prisma.user.create({
      data: {
        email,
        name,
        phone: phone || null,
        timezone: timezone?.trim() || null,
        language: normalizeConsentLanguage(language),
        password_hash,
        role: assignedRole,
        is_verified: false,
        verification_code: hashToken(verificationCode),
        verification_expires_at: verificationExpiresAt,
      },
    });

    if (assignedRole === "EXPERT") {
      const expert = await prisma.expert.create({ data: { user_id: user.id } });
      logAudit(user.id, 'REGISTERED', 'EXPERT', expert.id, 'Account created');
    } else {
      logAudit(user.id, 'REGISTERED', 'PARENT', user.id, 'Account created');
    }

    // Record T&C acceptance (GDPR Art. 6(1)(b) — contract performance) and log which
    // Privacy Policy version was displayed at signup — the PP itself is notice-only and
    // is never "accepted", so `version`/`accepted_at` below capture display, not consent.
    const [currentPp, currentTc] = await Promise.all([
      prisma.legalDocument.findFirst({
        where: { type: "PRIVACY_POLICY" },
        orderBy: { effective_from: "desc" },
      }),
      prisma.legalDocument.findFirst({
        where: { type: "TERMS_CONDITIONS" },
        orderBy: { effective_from: "desc" },
      }),
    ]);
    const consentTimestamp = new Date();
    await prisma.privacyPolicyAcceptance.create({
      data: {
        user_id:        user.id,
        version:        currentPp?.version ?? "1.0",
        language:       normalizeConsentLanguage(language),
        accepted_at:    consentTimestamp,
        tc_version:     currentTc?.version ?? "1.0",
        tc_accepted_at: consentTimestamp,
      },
    });
    await upsertMarketingConsent(prisma, user.id, {
      consent: marketingConsent === true,
      source:  "REGISTRATION",
    });

    sendVerificationEmail({
      to: user.email,
      name: user.name,
      userId: user.id,
      verificationCode,
      returnTo: typeof returnTo === 'string' && returnTo.startsWith('/') ? returnTo : undefined,
      language: user.language,
    }).catch((err) =>
      console.error("Failed to send verification email:", err.message)
    );

    return res.status(201).json({
      verification_email_sent: true,
      email: user.email,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Verify Email ────────────────────────────────────────────────────────────
async function verifyEmail(req, res) {
  const { userId, verificationCode } = req.body;

  if (!userId || !verificationCode) {
    return res.status(400).json({ error: "userId and verificationCode are required" });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: Number(userId) },
    });

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    // ── Email-change verification path ─────────────────────────────────────────
    // When a user has requested an email change we store the new address in
    // pending_email and leave their current email + is_verified untouched.
    // We handle this before the is_verified early-return below.
    if (user.pending_email) {
      if (
        user.verification_expires_at &&
        new Date() > user.verification_expires_at
      ) {
        return res.status(410).json({
          error: "Verification link has expired. Please request a new email change.",
          expired: true,
        });
      }

      if (user.verification_code !== hashToken(verificationCode)) {
        return res.status(400).json({ error: "Invalid verification link." });
      }

      // Swap pending_email → email and invalidate all sessions so the user
      // must re-login with the new address.
      await prisma.user.update({
        where: { id: user.id },
        data: {
          email:                   user.pending_email,
          pending_email:           null,
          verification_code:       null,
          verification_expires_at: null,
        },
      });

      await prisma.refreshToken.deleteMany({ where: { user_id: user.id } });

      return res.json({ email_changed: true });
    }

    // ── First-time registration verification path ──────────────────────────────
    if (user.is_verified) {
      return res.json({ already_verified: true });
    }

    if (
      user.verification_expires_at &&
      new Date() > user.verification_expires_at
    ) {
      return res.status(410).json({
        error: "Verification link has expired. Please register again.",
        expired: true,
      });
    }

    if (user.verification_code !== hashToken(verificationCode)) {
      return res.status(400).json({ error: "Invalid verification link." });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        is_verified: true,
        verification_code: null,
        verification_expires_at: null,
      },
    });

    // Sync verified parent to Brevo for marketing campaign management (fire-and-forget)
    if (user.role === 'PARENT') {
      prisma.marketingConsent.findUnique({
        where: { user_id: user.id },
        select: { consent: true },
      }).then((mc) => addOrUpdateBrevoContact({
        email: user.email,
        name: user.name,
        marketingConsent: mc?.consent ?? false,
      })).catch((err) => console.error('[Brevo] Failed to sync verified parent:', err.message));
    }

    // Issue tokens immediately so the parent can continue their booking
    // without having to sign in again on a separate page.
    const accessToken  = generateAccessToken(user);
    const refreshToken = generateRefreshToken();
    await storeRefreshToken(user.id, refreshToken);

    res.cookie("refreshToken", refreshToken, {
      httpOnly: true,
      secure:   process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge:   REFRESH_TOKEN_EXPIRES_MS,
    });

    return res.json({ verified: true, accessToken, user: userPayload(user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Login ───────────────────────────────────────────────────────────────────
async function login(req, res) {
  const { email: rawEmail, password } = req.body;
  const email = normalizeEmail(rawEmail);

  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  // Generic error used for all credential failures — prevents account enumeration
  const INVALID_CREDENTIALS_ERROR = "Invalid email or password.";

  try {
    const user = await prisma.user.findUnique({
      where: { email },
      include: { expert: { select: { status: true } } },
    });

    // Return the same generic error whether the email exists or not.
    // Run a dummy hash verify so timing is indistinguishable from a real verify.
    if (!user) {
      await argon2.verify(
        '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        password,
      ).catch(() => {});
      return res.status(401).json({ error: INVALID_CREDENTIALS_ERROR });
    }

    // OAuth-only accounts have no password. Run the dummy hash so response
    // timing is indistinguishable from a wrong-password attempt, then return
    // the same generic error — avoids a pre-auth social-login oracle.
    if (!user.password_hash) {
      await argon2.verify(
        '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        password,
      ).catch(() => {});
      return res.status(401).json({ error: INVALID_CREDENTIALS_ERROR });
    }

    // Account lockout check
    if (user.locked_until && new Date() < user.locked_until) {
      const minutesLeft = Math.ceil((user.locked_until - Date.now()) / 60000);
      return res.status(423).json({
        error: `Account locked due to too many failed attempts. Try again in ${minutesLeft} minute${minutesLeft !== 1 ? "s" : ""}.`,
        locked: true,
      });
    }

    const valid = await verifyPassword(user.password_hash, password);

    if (!valid) {
      const attempts = user.login_attempts + 1;

      if (attempts >= MAX_LOGIN_ATTEMPTS) {
        // Lock the account for 15 minutes
        const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
        await prisma.user.update({
          where: { id: user.id },
          data: { login_attempts: attempts, locked_until: lockedUntil },
        });

        // Notify the account owner by email (fire-and-forget)
        sendAccountLockedEmail({
          to: user.email,
          name: user.name,
          unlockAt: lockedUntil,
          language: user.language,
        }).catch((err) =>
          console.error("Failed to send account locked email:", err.message)
        );

        return res.status(423).json({
          error: "Account locked due to too many failed attempts. Try again in 15 minutes.",
          locked: true,
        });
      }

      await prisma.user.update({
        where: { id: user.id },
        data: { login_attempts: attempts },
      });

      return res.status(401).json({ error: INVALID_CREDENTIALS_ERROR });
    }

    // Credentials valid — check email verification (applies to both PARENT and EXPERT)
    if (!user.is_verified) {
      return res.status(403).json({
        error: "Please verify your email address before logging in.",
        email_not_verified: true,
        // email intentionally omitted — client already has it from form.email
      });
    }

    if (user.role === "EXPERT" && user.expert?.status === "SUSPENDED") {
      return res.status(403).json({
        error: "Your account has been suspended. Please contact support.",
        account_suspended: true,
      });
    }

    if (user.role === "PARENT" && user.parent_status === "SUSPENDED") {
      return res.status(403).json({
        error: "Your account has been suspended. Please contact support.",
        account_suspended: true,
      });
    }

    // Reset failed attempts on successful login
    await prisma.user.update({
      where: { id: user.id },
      data: { login_attempts: 0, locked_until: null },
    });

    // Transparent hash upgrade: if stored hash is bcrypt, re-hash with argon2id
    if (user.password_hash.startsWith("$2b$") || user.password_hash.startsWith("$2a$")) {
      const newHash = await hashPassword(password);
      await prisma.user.update({
        where: { id: user.id },
        data: { password_hash: newHash },
      });
    }

    // ── 2FA: if enabled, send OTP and pause login ────────────────────────────
    if (user.two_factor_enabled) {
      const code = generateOtpCode();
      const otp_hash = await argon2.hash(code, ARGON2_OPTIONS);
      const otp_expires_at = new Date(Date.now() + OTP_EXPIRY_MS);

      await prisma.user.update({
        where: { id: user.id },
        data: { otp_hash, otp_expires_at, otp_attempts: 0 },
      });

      sendOtpEmail({ to: user.email, name: user.name, code, purpose: "login", language: user.language }).catch((err) =>
        console.error("[2FA] Failed to send OTP email:", err.message)
      );

      return res.json({
        two_factor_required: true,
        otp_token: signOtpToken(user.id),
      });
    }

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken();
    await storeRefreshToken(user.id, refreshToken);

    res.cookie("refreshToken", refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: REFRESH_TOKEN_EXPIRES_MS,
    });

    if (user.role === 'PARENT') {
      logAudit(user.id, 'LOGIN', 'PARENT', user.id);
    }

    return res.json({
      accessToken,
      user: userPayload(user),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Refresh ─────────────────────────────────────────────────────────────────
async function refresh(req, res) {
  // CSRF defense-in-depth: this endpoint is cookie-authenticated (no Bearer token),
  // so we require a custom header that HTML forms cannot set and that cross-origin
  // fetch() cannot send without a CORS preflight (which our CORS config will reject).
  if (req.headers['x-requested-by'] !== 'sage-nest') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const refreshToken = req.cookies?.refreshToken;

  if (!refreshToken) {
    console.log('[refresh] No refreshToken cookie found');
    return res.status(401).json({ error: "Refresh token required" });
  }

  try {
    const stored = await prisma.refreshToken.findUnique({
      where: { token: refreshToken },
    });

    if (!stored || new Date() > stored.expires_at) {
      if (stored) {
        await prisma.refreshToken.delete({ where: { token: refreshToken } });
      }
      return res.status(401).json({ error: "Invalid or expired refresh token" });
    }

    // Rotate: delete old, issue new
    await prisma.refreshToken.delete({ where: { token: refreshToken } });

    const user = await prisma.user.findUnique({ where: { id: stored.user_id } });
    if (!user) {
      return res.status(401).json({ error: "User not found" });
    }

    const newAccessToken = generateAccessToken(user);
    const newRefreshToken = generateRefreshToken();
    await storeRefreshToken(user.id, newRefreshToken);

    res.cookie("refreshToken", newRefreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: REFRESH_TOKEN_EXPIRES_MS,
    });

    return res.json({
      accessToken: newAccessToken,
      user: userPayload(user),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Logout ──────────────────────────────────────────────────────────────────
async function logout(req, res) {
  const refreshToken = req.cookies?.refreshToken;

  if (refreshToken) {
    try {
      await prisma.refreshToken.delete({ where: { token: refreshToken } });
    } catch {
      // Token may already be gone — that's fine
    }
  }

  res.clearCookie("refreshToken", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  });

  return res.json({ message: "Logged out successfully" });
}

// ─── Resend Verification Email ────────────────────────────────────────────────
async function resendVerification(req, res) {
  const { email: rawEmail, returnTo } = req.body;
  const email = normalizeEmail(rawEmail);
  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  try {
    const user = await prisma.user.findUnique({ where: { email } });

    // Silently succeed if user not found or already verified (prevents enumeration)
    if (!user || user.is_verified) {
      return res.json({ sent: true });
    }

    // Server-side cooldown: block if last email was sent < 60 seconds ago
    if (user.verification_expires_at) {
      const cooldownThreshold = new Date(Date.now() + (24 * 60 - 1) * 60 * 1000);
      if (user.verification_expires_at > cooldownThreshold) {
        return res.status(429).json({ error: "Please wait a moment before requesting another email." });
      }
    }

    const verificationCode = crypto.randomBytes(32).toString("hex");
    const verificationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        verification_code: hashToken(verificationCode),
        verification_expires_at: verificationExpiresAt,
      },
    });

    sendVerificationEmail({
      to: user.email,
      name: user.name,
      userId: user.id,
      verificationCode,
      returnTo: typeof returnTo === 'string' && returnTo.startsWith('/') ? returnTo : undefined,
      language: user.language,
    }).catch((err) =>
      console.error("Failed to resend verification email:", err.message)
    );

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Forgot Password ──────────────────────────────────────────────────────────
async function forgotPassword(req, res) {
  const { email: rawEmail } = req.body;
  const email = normalizeEmail(rawEmail);
  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  try {
    const user = await prisma.user.findUnique({ where: { email } });

    // Reject unknown (or deleted) accounts up front so the client can say so,
    // instead of faking "email sent". passwordResetIpLimiter bounds enumeration probing.
    if (!user || user.account_deleted) {
      return res.status(404).json({
        error: "No account found with this email address.",
        code: "EMAIL_NOT_FOUND",
      });
    }

    // Server-side cooldown: block if a token was issued < 1 minute ago
    if (user.reset_token_expires_at) {
      const cooldownThreshold = new Date(Date.now() + (60 * 60 - 60) * 1000);
      if (user.reset_token_expires_at > cooldownThreshold) {
        return res.status(429).json({ error: "Please wait before requesting another reset email." });
      }
    }

    const resetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.user.update({
      where: { id: user.id },
      data: { reset_token: hashToken(resetToken), reset_token_expires_at: resetTokenExpiresAt },
    });

    sendPasswordResetEmail({
      to: user.email,
      name: user.name,
      resetToken,
      language: user.language,
    }).catch((err) =>
      console.error("Failed to send password reset email:", err.message)
    );

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Reset Password ───────────────────────────────────────────────────────────
async function resetPassword(req, res) {
  const { token, password } = req.body;

  if (!token || !password) {
    return res.status(400).json({ error: "Token and new password are required" });
  }
  const pwError = validatePasswordStrength(password);
  if (pwError) return res.status(400).json({ error: pwError });

  try {
    const user = await prisma.user.findFirst({ where: { reset_token: hashToken(token) } });

    if (!user) {
      return res.status(400).json({ error: "Invalid or expired reset link." });
    }

    if (new Date() > user.reset_token_expires_at) {
      await prisma.user.update({
        where: { id: user.id },
        data: { reset_token: null, reset_token_expires_at: null },
      });
      return res.status(410).json({
        error: "This reset link has expired. Please request a new one.",
        expired: true,
      });
    }

    const password_hash = await hashPassword(password);

    await prisma.user.update({
      where: { id: user.id },
      data: { password_hash, reset_token: null, reset_token_expires_at: null },
    });

    // Invalidate all active sessions for security
    await prisma.refreshToken.deleteMany({ where: { user_id: user.id } });

    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Get Profile ──────────────────────────────────────────────────────────────
async function getProfile(req, res) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true, name: true, email: true, pending_email: true, phone: true, city: true, timezone: true,
        is_verified: true, role: true,
        // address_street/address_country/fiscal_code: not editable from the profile
        // page — only ever set via the Codice Fiscale booking flow. Still returned
        // here so that flow can check whether they're already on file.
        address_street: true, address_country: true, fiscal_code: true,
      },
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    return res.json(user);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Update Profile (name + phone) ────────────────────────────────────────────
async function updateProfile(req, res) {
  const { name, phone, city, timezone, language } = req.body;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: "Name is required." });
  }

  if (req.user.role === "PARENT") {
    if (!phone || !phone.trim()) {
      return res.status(400).json({ error: "Phone number is required." });
    }
    if (!validateEuropeanPhone(phone)) {
      return res.status(400).json({ error: "Please enter a valid phone number (e.g. +44 7700 900000)." });
    }
  }

  if (timezone?.trim()) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: timezone.trim() });
    } catch {
      return res.status(400).json({ error: "Invalid timezone." });
    }
  }

  try {
    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        name:     name.trim(),
        phone:    phone?.trim() || null,
        city:     city?.trim()  || null,
        timezone: timezone?.trim() || null,
        ...(language !== undefined ? { language: normalizeConsentLanguage(language) } : {}),
      },
      select: { id: true, name: true, email: true, phone: true, city: true, timezone: true, language: true, role: true },
    });
    return res.json(updated);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Update Language Preference ───────────────────────────────────────────────
// Lightweight, single-field counterpart to updateProfile — lets the navbar
// language switcher persist a logged-in user's choice (for future emails and
// cross-device consistency) without requiring the rest of the profile form.
async function updateLanguagePreference(req, res) {
  const { language } = req.body;
  if (!SUPPORTED_CONSENT_LANGUAGES.includes(language)) {
    return res.status(400).json({ error: "Unsupported language." });
  }

  try {
    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: { language },
      select: { id: true, language: true },
    });
    return res.json(updated);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Update Email — triggers re-verification ─────────────────────────────────
async function updateEmail(req, res) {
  const { email: rawEmail, password } = req.body;
  const email = normalizeEmail(rawEmail);

  if (!email || !password) {
    return res.status(400).json({ error: "New email and current password are required" });
  }

  if (!validateEmailFormat(email)) {
    return res.status(400).json({ error: "Please enter a valid email address" });
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Confirm identity before sensitive change
    const valid = await verifyPassword(user.password_hash, password);
    if (!valid) return res.status(401).json({ error: "Current password is incorrect" });

    // No-op if email unchanged
    if (email.toLowerCase() === user.email.toLowerCase()) {
      return res.status(400).json({ error: "This is already your current email address" });
    }

    // Check the new address isn't taken
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ error: "Email already in use" });

    // Check the pending address isn't already taken by another account
    const existingPending = await prisma.user.findFirst({ where: { pending_email: email } });
    if (existingPending && existingPending.id !== req.user.id) {
      return res.status(409).json({ error: "Email already in use" });
    }

    const verificationCode = crypto.randomBytes(32).toString("hex");
    const verificationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    // Store the new address as pending — the live email stays unchanged until verified.
    // This prevents lockout if the user mistyped the new address.
    await prisma.user.update({
      where: { id: req.user.id },
      data: {
        pending_email: email,
        verification_code: hashToken(verificationCode),
        verification_expires_at: verificationExpiresAt,
      },
    });

    sendEmailChangeVerification({
      to: email,
      name: user.name,
      userId: user.id,
      verificationCode,
      language: user.language,
    }).catch((err) => console.error("Failed to send email change verification:", err.message));

    return res.json({ email_change_sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Change Password ──────────────────────────────────────────────────────────
async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: "Current and new password are required" });
  }
  const pwError = validatePasswordStrength(newPassword);
  if (pwError) return res.status(400).json({ error: pwError });
  if (currentPassword === newPassword) {
    return res.status(400).json({ error: "New password must be different from your current password" });
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (!user.password_hash) {
      return res.status(400).json({ error: "This account uses social login and has no password to change." });
    }

    const valid = await verifyPassword(user.password_hash, currentPassword);
    if (!valid) return res.status(401).json({ error: "Current password is incorrect" });

    const password_hash = await hashPassword(newPassword);
    await prisma.user.update({ where: { id: req.user.id }, data: { password_hash } });

    // Keep current session, invalidate all others
    const currentRefreshToken = req.cookies?.refreshToken;
    if (currentRefreshToken) {
      await prisma.refreshToken.deleteMany({
        where: { user_id: req.user.id, NOT: { token: currentRefreshToken } },
      });
    } else {
      await prisma.refreshToken.deleteMany({ where: { user_id: req.user.id } });
    }

    sendPasswordChangedEmail({ to: user.email, name: user.name, language: user.language }).catch((err) =>
      console.error("[Email] Password changed notification failed:", err.message)
    );

    return res.json({ success: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Delete Account (GDPR Art. 17) — role-aware ───────────────────────────────
async function deleteAccount(req, res) {
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: "Password confirmation is required" });
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (!user.password_hash) {
      return res.status(400).json({ error: "This account uses social login. Please contact support to delete your account." });
    }
    const valid = await verifyPassword(user.password_hash, password);
    if (!valid) return res.status(401).json({ error: "Password is incorrect" });

    // ── PARENT flow ───────────────────────────────────────────────────────────
    if (user.role === "PARENT") {
      // Block: upcoming bookings
      const upcomingCount = await prisma.booking.count({
        where: {
          parent_id: user.id,
          status: { in: ["CONFIRMED", "PENDING_PAYMENT"] },
          scheduled_at: { gt: new Date() },
        },
      });
      if (upcomingCount > 0) {
        return res.status(409).json({
          error: "You have upcoming bookings. Please cancel them before deleting your account.",
          has_upcoming_bookings: true,
        });
      }

      // Block: pending refunds or open disputes
      const pendingTxCount = await prisma.booking.count({
        where: {
          parent_id: user.id,
          OR: [{ refund_status: "pending" }, { is_disputed: true }],
        },
      });
      if (pendingTxCount > 0) {
        return res.status(409).json({
          error: "You have a pending refund or an open dispute. Please wait for it to be resolved before deleting your account.",
          has_pending_transactions: true,
        });
      }

      const ts = Date.now();

      // Wipe personal data from user record.
      await prisma.user.update({
        where: { id: user.id },
        data: {
          name:                    "Deleted User",
          email:                   `deleted_${user.id}_${ts}@erasure.local`,
          phone:                   null,
          password_hash:           null,
          is_verified:             false,
          verification_code:       null,
          verification_expires_at: null,
          reset_token:             null,
          reset_token_expires_at:  null,
          otp_hash:                null,
          otp_expires_at:          null,
          otp_attempts:            0,
          two_factor_enabled:      false,
          account_deleted:         true,
        },
      });

      // Remove free-text fields from booking records that could identify the parent.
      // Financial fields (amount, stripe IDs, refund status, expert_id) are retained
      // for legal, tax, and DAC7 compliance purposes.
      await prisma.booking.updateMany({
        where: { parent_id: user.id },
        data: {
          cancellation_reason: null,
          dispute_reason:      null,
        },
      });

      await prisma.refreshToken.deleteMany({ where: { user_id: user.id } });
      console.log(`[GDPR] Parent account ${user.id} erased — personal data wiped, booking records anonymised`);
      return res.json({ deleted: true });
    }

    // ── EXPERT flow ───────────────────────────────────────────────────────────
    const expert = await prisma.expert.findUnique({
      where: { user_id: user.id },
      include: {
        qualifications: true,
        certifications: true,
        insurance: true,
        bookings: {
          where: {
            status: { in: ["PENDING_PAYMENT", "CONFIRMED"] },
            scheduled_at: { gt: new Date() },
          },
        },
      },
    });

    if (expert) {
      // Block: upcoming bookings — paid, or a parent is paying right now
      const upcomingBookingCount = await prisma.booking.count({
        where: {
          expert_id: expert.id,
          status: { in: ["CONFIRMED", "PENDING_PAYMENT"] },
          scheduled_at: { gt: new Date() },
        },
      });
      if (upcomingBookingCount > 0) {
        return res.status(409).json({
          error: `You have ${upcomingBookingCount} upcoming confirmed booking${upcomingBookingCount !== 1 ? "s" : ""}. Please cancel ${upcomingBookingCount !== 1 ? "them" : "it"} before deleting your account.`,
          has_upcoming_bookings: true,
          upcoming_booking_count: upcomingBookingCount,
        });
      }

      // Block: pending payout (DAC7 — transfer must clear before account can be deleted)
      const pendingPayoutCount = await prisma.booking.count({
        where: { expert_id: expert.id, transfer_status: "pending" },
      });
      if (pendingPayoutCount > 0) {
        return res.status(409).json({
          error: "You have a pending payout. Please wait for it to clear (typically within 24 hours of a completed session) before deleting your account.",
          has_pending_payout: true,
        });
      }

      // Block: refunds still in flight or open disputes
      const openTxCount = await prisma.booking.count({
        where: { expert_id: expert.id, OR: [{ refund_status: "pending" }, { is_disputed: true }] },
      });
      if (openTxCount > 0) {
        return res.status(409).json({
          error: "You have a pending refund or an open dispute. Please wait for it to be resolved before deleting your account.",
          has_pending_transactions: true,
        });
      }

      // 1. Cancel upcoming bookings and refund where payment was captured
      for (const booking of expert.bookings) {
        try {
          if (booking.status === "CONFIRMED" && booking.stripe_payment_intent_id) {
            let chargeId = booking.stripe_charge_id;
            if (!chargeId) {
              const pi = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
              chargeId = pi.latest_charge;
            }
            if (chargeId) await stripe.refunds.create({ charge: chargeId });
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                status: "REFUNDED",
                cancellation_reason: "Specialist account deleted (GDPR)",
                cancelled_at: new Date(),
                transfer_status: "skipped",
              },
            });
          } else if (booking.status === "PENDING_PAYMENT") {
            if (booking.stripe_payment_intent_id) {
              try { await stripe.paymentIntents.cancel(booking.stripe_payment_intent_id); } catch (_) {}
            }
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                status: "CANCELLED",
                cancellation_reason: "Specialist account deleted (GDPR)",
                cancelled_at: new Date(),
              },
            });
          }
        } catch (refundErr) {
          console.error(`[GDPR] Failed to process booking ${booking.id}:`, refundErr.message);
        }
      }

      // 2. Delete uploaded files (profile image, qualification/cert/insurance docs)
      const filesToDelete = [
        expert.profile_image,
        ...expert.qualifications.map((q) => q.document_url),
        ...expert.certifications.map((c) => c.document_url),
        ...(expert.insurance ? [expert.insurance.document_url] : []),
      ].filter(Boolean);
      for (const fileUrl of filesToDelete) await deleteFile(fileUrl);

      // 3. Delete credential and operational records (not financial — no DAC7 obligation)
      await prisma.qualification.deleteMany({ where: { expert_id: expert.id } });
      await prisma.certification.deleteMany({ where: { expert_id: expert.id } });
      if (expert.insurance) {
        await prisma.insurance.delete({ where: { expert_id: expert.id } });
      }
      // Services are deactivated, never deleted: deleting one cascades to its
      // bookings, which must be retained.
      await prisma.service.updateMany({ where: { expert_id: expert.id }, data: { is_active: false } });
      await prisma.availability.deleteMany({ where: { expert_id: expert.id } });
      await prisma.availabilityBlock.deleteMany({ where: { expert_id: expert.id } });
      await prisma.savedExpert.deleteMany({ where: { expert_id: expert.id } });

      // 4a. Partial-erase BusinessInfo — keep DAC7 fields, wipe operational contact PII
      if (expert.business_info) {
        await prisma.businessInfo.update({
          where: { expert_id: expert.id },
          data: {
            business_email:   null,
            website:          null,
            municipality:     null,
            business_address: null,
            // Retained: legal_name, tin, iban, entity_type, date_of_birth,
            //           address fields, vat_number, company_reg_number (DAC7)
          },
        });
      }

      // 4b. Wipe Expert profile fields — row is KEPT for booking foreign key integrity
      await prisma.expert.update({
        where: { id: expert.id },
        data: {
          bio:                       null,
          profile_image:             null,
          expertise:                 null,
          stripe_account_id:         null,
          stripe_onboarding_complete: false,
          status:                    "SUSPENDED",
          is_published:              false,
          summary:                   null,
          position:                  null,
          session_format:            null,
          address_street:            null,
          address_city:              null,
          address_postcode:          null,
          address_country:           null,
          languages:                 [],
          pending_languages:         [],
          instagram:                 null,
          facebook:                  null,
          linkedin:                  null,
          change_request_note:       null,
          change_requested_at:       null,
        },
      });

      console.log(`[GDPR/DAC7] Expert profile ${expert.id} wiped — BusinessInfo and booking records retained for tax reporting`);

      // Remove from Webflow — fire-and-forget, GDPR deletion must not block on CMS errors
      if (expert.webflow_item_id) {
        webflowService.deleteExpertFromWebflow(expert.id, expert.webflow_item_id)
          .catch(err => console.error("[GDPR] Webflow deletion failed:", err.message));
      }
    }

    // 5. Wipe User credentials and contact data
    //    IMPORTANT: name is intentionally NOT changed — required for DAC7 tax reporting
    await prisma.user.update({
      where: { id: user.id },
      data: {
        email:                   `deleted_${user.id}_${Date.now()}@erasure.local`,
        phone:                   null,
        password_hash:           null,
        is_verified:             false,
        verification_code:       null,
        verification_expires_at: null,
        reset_token:             null,
        reset_token_expires_at:  null,
        otp_hash:                null,
        otp_expires_at:          null,
        otp_attempts:            0,
        two_factor_enabled:      false,
        account_deleted:         true,
        // name is kept — identifiable record required by DAC7
      },
    });
    await prisma.refreshToken.deleteMany({ where: { user_id: user.id } });
    console.log(`[GDPR/DAC7] Expert account ${user.id} erased — credentials wiped, financial identity retained`);
    return res.json({ deleted: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Shared OTP verifier (used by verifyOtp, enable2FA, disable2FA) ──────────
async function checkOtp(user, code) {
  if (!user.otp_hash || !user.otp_expires_at) {
    return { error: "No verification code found. Please request a new one.", status: 400 };
  }
  if (new Date() > user.otp_expires_at) {
    await prisma.user.update({
      where: { id: user.id },
      data: { otp_hash: null, otp_expires_at: null, otp_attempts: 0 },
    });
    return { error: "Verification code has expired. Please request a new one.", expired: true, status: 410 };
  }
  if (user.otp_attempts >= OTP_MAX_ATTEMPTS) {
    await prisma.user.update({
      where: { id: user.id },
      data: { otp_hash: null, otp_expires_at: null, otp_attempts: 0 },
    });
    return { error: "Too many incorrect attempts. Please request a new code.", status: 429 };
  }

  const valid = await argon2.verify(user.otp_hash, code);
  if (!valid) {
    const attempts = user.otp_attempts + 1;
    const tooMany = attempts >= OTP_MAX_ATTEMPTS;
    await prisma.user.update({
      where: { id: user.id },
      data: {
        otp_attempts: attempts,
        ...(tooMany && { otp_hash: null, otp_expires_at: null }),
      },
    });
    return tooMany
      ? { error: "Too many incorrect attempts. Please request a new code.", status: 429 }
      : { error: "Incorrect verification code.", status: 401 };
  }

  // Clear OTP fields on success — single use
  await prisma.user.update({
    where: { id: user.id },
    data: { otp_hash: null, otp_expires_at: null, otp_attempts: 0 },
  });
  return { ok: true };
}

// ─── Verify OTP (login 2FA step) ──────────────────────────────────────────────
async function verifyOtp(req, res) {
  const { otp_token, code } = req.body;
  if (!otp_token || !code) {
    return res.status(400).json({ error: "otp_token and code are required" });
  }

  const payload = verifyOtpToken(otp_token);
  if (!payload) {
    return res.status(401).json({ error: "Invalid or expired session. Please log in again." });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.id },
      include: { expert: { select: { status: true } } },
    });
    if (!user) return res.status(404).json({ error: "User not found" });

    const result = await checkOtp(user, code.trim());
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        ...(result.expired && { expired: true }),
      });
    }

    // Issue full session tokens — same as normal login success
    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken();
    await storeRefreshToken(user.id, refreshToken);

    res.cookie("refreshToken", refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: REFRESH_TOKEN_EXPIRES_MS,
    });

    return res.json({ accessToken, user: userPayload(user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Resend OTP (login 2FA step) ─────────────────────────────────────────────
async function resendOtp(req, res) {
  const { otp_token } = req.body;
  if (!otp_token) {
    return res.status(400).json({ error: "otp_token is required" });
  }

  const payload = verifyOtpToken(otp_token);
  if (!payload) {
    return res.status(401).json({ error: "Invalid or expired session. Please log in again." });
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: payload.id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Cooldown: block if current OTP still has > (OTP_EXPIRY_MS - OTP_RESEND_COOLDOWN_MS) remaining
    if (
      user.otp_expires_at &&
      user.otp_expires_at > new Date(Date.now() + OTP_EXPIRY_MS - OTP_RESEND_COOLDOWN_MS)
    ) {
      return res.status(429).json({ error: "Please wait a moment before requesting a new code." });
    }

    const code = generateOtpCode();
    const otp_hash = await argon2.hash(code, ARGON2_OPTIONS);
    const otp_expires_at = new Date(Date.now() + OTP_EXPIRY_MS);

    await prisma.user.update({
      where: { id: user.id },
      data: { otp_hash, otp_expires_at, otp_attempts: 0 },
    });

    sendOtpEmail({ to: user.email, name: user.name, code, purpose: "login", language: user.language }).catch((err) =>
      console.error("[2FA] Failed to resend OTP email:", err.message)
    );

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Get 2FA status (settings) ────────────────────────────────────────────────
async function get2FAStatus(req, res) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { two_factor_enabled: true },
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    return res.json({ enabled: user.two_factor_enabled });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Send setup OTP (settings — enable/disable flow) ─────────────────────────
async function sendSetupOtp(req, res) {
  const { purpose } = req.body; // 'enable_2fa' | 'disable_2fa'
  const emailPurpose = purpose === "disable_2fa" ? "disable_2fa" : "enable_2fa";

  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Cooldown: same 30s rule
    if (
      user.otp_expires_at &&
      user.otp_expires_at > new Date(Date.now() + OTP_EXPIRY_MS - OTP_RESEND_COOLDOWN_MS)
    ) {
      return res.status(429).json({ error: "Please wait a moment before requesting a new code." });
    }

    const code = generateOtpCode();
    const otp_hash = await argon2.hash(code, ARGON2_OPTIONS);
    const otp_expires_at = new Date(Date.now() + OTP_EXPIRY_MS);

    await prisma.user.update({
      where: { id: user.id },
      data: { otp_hash, otp_expires_at, otp_attempts: 0 },
    });

    sendOtpEmail({ to: user.email, name: user.name, code, purpose: emailPurpose, language: user.language }).catch((err) =>
      console.error("[2FA] Failed to send setup OTP email:", err.message)
    );

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Enable 2FA (settings) ────────────────────────────────────────────────────
async function enable2FA(req, res) {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "Verification code is required" });

  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    const result = await checkOtp(user, code.trim());
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        ...(result.expired && { expired: true }),
      });
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { two_factor_enabled: true },
    });

    return res.json({ enabled: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Disable 2FA (settings) ───────────────────────────────────────────────────
async function disable2FA(req, res) {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "Verification code is required" });

  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    const result = await checkOtp(user, code.trim());
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        ...(result.expired && { expired: true }),
      });
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { two_factor_enabled: false },
    });

    return res.json({ disabled: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Public: current legal document versions ─────────────────────────────────
// Used by the signup and checkout consent blocks (and the public Privacy Policy /
// Terms & Conditions pages) to display the live version, effective date, and the
// live PDF URL (once an admin has published one) without requiring authentication.
async function getLegalVersions(req, res) {
  try {
    const select = { version: true, effective_from: true, file_url_en: true, file_url_it: true };
    const [pp, tc, cp, et, ep, ev] = await Promise.all([
      prisma.legalDocument.findFirst({
        where: { type: "PRIVACY_POLICY" },
        orderBy: { effective_from: "desc" },
        select,
      }),
      prisma.legalDocument.findFirst({
        where: { type: "TERMS_CONDITIONS" },
        orderBy: { effective_from: "desc" },
        select,
      }),
      prisma.legalDocument.findFirst({
        where: { type: "CANCELLATION_POLICY" },
        orderBy: { effective_from: "desc" },
        select,
      }),
      prisma.legalDocument.findFirst({
        where: { type: "EXPERT_TERMS_CONDITIONS" },
        orderBy: { effective_from: "desc" },
        select,
      }),
      prisma.legalDocument.findFirst({
        where: { type: "EXPERT_PRIVACY_NOTICE" },
        orderBy: { effective_from: "desc" },
        select,
      }),
      prisma.legalDocument.findFirst({
        where: { type: "EVENT_TERMS" },
        orderBy: { effective_from: "desc" },
        select,
      }),
    ]);
    return res.json({
      privacy_policy: pp,
      terms_conditions: tc,
      cancellation_policy: cp,
      expert_terms_conditions: et,
      expert_privacy_notice: ep,
      event_terms: ev,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Legal consents history ───────────────────────────────────────────────────
async function getLegalConsents(req, res) {
  try {
    const [ppAcceptances, tcAcceptances, marketing] = await Promise.all([
      prisma.privacyPolicyAcceptance.findMany({
        where: { user_id: req.user.id },
        orderBy: { accepted_at: "desc" },
        select: {
          id: true,
          version: true,
          language: true,
          accepted_at: true,
          tc_version: true,
          tc_accepted_at: true,
        },
      }),
      prisma.tcAcceptance.findMany({
        where: { user_id: req.user.id },
        orderBy: { accepted_at: "desc" },
        select: { id: true, version: true, language: true, accepted_at: true },
      }),
      prisma.marketingConsent.findUnique({ where: { user_id: req.user.id } }),
    ]);

    return res.json({
      terms_registration: ppAcceptances
        .filter((a) => a.tc_version)
        .map((a) => ({ version: a.tc_version, language: a.language, accepted_at: a.tc_accepted_at })),
      terms_per_booking: tcAcceptances.map((a) => ({
        version: a.version,
        language: a.language,
        accepted_at: a.accepted_at,
      })),
      marketing_consent: marketing?.consent ?? false,
      marketing_accepted_at: marketing?.accepted_at ?? null,
      marketing_consent_text: marketing?.consent_text ?? null,
      marketing_withdrawn_at: marketing?.withdrawn_at ?? null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Update marketing consent (withdraw or re-grant) ─────────────────────────
async function updateMarketingConsent(req, res) {
  const { consent } = req.body;
  if (typeof consent !== "boolean") {
    return res.status(400).json({ error: "consent must be a boolean" });
  }

  try {
    // Upsert — a missing record (e.g. a legacy account predating consent
    // tracking) is created on the fly rather than blocking the toggle.
    const updated = await upsertMarketingConsent(prisma, req.user.id, {
      consent,
      source: "SETTINGS",
    });
    syncMarketingConsentToBrevo(req.user.id, consent);

    return res.json({
      marketing_consent: updated.consent,
      marketing_accepted_at: updated.accepted_at,
      marketing_withdrawn_at: updated.withdrawn_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent notification preferences ─────────────────────────────────────────
const PARENT_NOTIF_FIELDS = [
  "notify_booking_confirmation",
  "notify_session_reminder",
  "notify_expert_cancellation",
  "notify_reschedule",
  "notify_platform_updates",
];

async function getParentNotificationPrefs(req, res) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: Object.fromEntries(PARENT_NOTIF_FIELDS.map((f) => [f, true])),
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    return res.json(user);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function updateParentNotificationPrefs(req, res) {
  const data = {};
  for (const field of PARENT_NOTIF_FIELDS) {
    if (typeof req.body[field] === "boolean") data[field] = req.body[field];
  }
  if (Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No valid preference fields provided" });
  }
  try {
    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data,
      select: Object.fromEntries(PARENT_NOTIF_FIELDS.map((f) => [f, true])),
    });
    return res.json(updated);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GDPR Article 20 — Data Export ───────────────────────────────────────────
async function exportMyData(req, res) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        created_at: true,
        is_verified: true,
        two_factor_enabled: true,
        oauth_accounts: {
          select: { provider: true, created_at: true },
        },
        bookings_as_parent: {
          select: {
            id: true,
            scheduled_at: true,
            duration_minutes: true,
            format: true,
            status: true,
            amount: true,
            currency: true,
            created_at: true,
            cancelled_at: true,
            cancellation_reason: true,
            refund_amount: true,
            refunded_at: true,
            service: { select: { title: true } },
            expert: { select: { user: { select: { name: true } } } },
            review: { select: { rating: true, comment: true, created_at: true } },
          },
          orderBy: { scheduled_at: "desc" },
        },
        pp_acceptances: {
          select: {
            version: true,
            language: true,
            accepted_at: true,
            tc_version: true,
            tc_accepted_at: true,
          },
          orderBy: { accepted_at: "desc" },
        },
        marketing_consent: {
          select: { consent: true, accepted_at: true, withdrawn_at: true },
        },
      },
    });

    if (!user) return res.status(404).json({ error: "User not found" });

    const personalInformation = {
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      account_created: user.created_at,
      email_verified: user.is_verified,
      two_factor_enabled: user.two_factor_enabled,
    };

    const loginProviders = user.oauth_accounts.map((a) => ({
      provider: a.provider,
      linked_at: a.created_at,
    }));

    const consentRecords = {
      privacy_policy: user.pp_acceptances.map((a) => ({
        version: a.version,
        language: a.language,
        accepted_at: a.accepted_at,
      })),
      terms_and_conditions: user.pp_acceptances
        .filter((a) => a.tc_version)
        .map((a) => ({ version: a.tc_version, language: a.language, accepted_at: a.tc_accepted_at })),
      marketing_consent: {
        consent: user.marketing_consent?.consent ?? false,
        accepted_at: user.marketing_consent?.accepted_at ?? null,
        withdrawn_at: user.marketing_consent?.withdrawn_at ?? null,
      },
    };

    const filename = `sage-nest-data-export-${new Date().toISOString().split("T")[0]}.json`;
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Type", "application/json");

    // ── Expert branch ──────────────────────────────────────────────────────────
    if (user.role === "EXPERT") {
      const expert = await prisma.expert.findUnique({
        where: { user_id: user.id },
        select: {
          bio: true,
          expertise: true,
          position: true,
          summary: true,
          languages: true,
          timezone: true,
          session_format: true,
          address_street: true,
          address_city: true,
          address_postcode: true,
          address_country: true,
          instagram: true,
          facebook: true,
          linkedin: true,
          advance_booking_days: true,
          buffer_minutes: true,
          min_notice_hours: true,
          business_info: {
            select: {
              entity_type: true,
              legal_name: true,
              date_of_birth: true,
              tin: true,
              vat_number: true,
              company_reg_number: true,
              iban: true,
              business_email: true,
              website: true,
              address_street: true,
              address_city: true,
              address_postal_code: true,
              address_country: true,
            },
          },
          services: {
            select: {
              title: true,
              description: true,
              duration_minutes: true,
              price: true,
              currency: true,
              format: true,
              cluster: true,
              is_active: true,
            },
          },
          qualifications: {
            select: { type: true, custom_name: true, created_at: true },
          },
          certifications: {
            select: { name: true, created_at: true },
          },
          bookings: {
            select: {
              id: true,
              scheduled_at: true,
              duration_minutes: true,
              format: true,
              status: true,
              amount: true,
              currency: true,
              platform_fee: true,
              created_at: true,
              cancelled_at: true,
              cancellation_reason: true,
              completed_at: true,
              service: { select: { title: true } },
              parent: { select: { name: true } },
            },
            orderBy: { scheduled_at: "desc" },
          },
          reviews: {
            select: { rating: true, comment: true, created_at: true },
            orderBy: { created_at: "desc" },
          },
        },
      });

      const bi = expert?.business_info;

      return res.json({
        exported_at: new Date().toISOString(),
        gdpr_basis: "Article 20 — Right to data portability",
        personal_information: personalInformation,
        login_providers: loginProviders,
        expert_profile: expert ? {
          bio: expert.bio,
          expertise: expert.expertise,
          position: expert.position,
          summary: expert.summary,
          languages: expert.languages,
          timezone: expert.timezone,
          session_format: expert.session_format,
          address_street: expert.address_street,
          address_city: expert.address_city,
          address_postcode: expert.address_postcode,
          address_country: expert.address_country,
          social_links: {
            instagram: expert.instagram,
            facebook: expert.facebook,
            linkedin: expert.linkedin,
          },
          booking_settings: {
            advance_booking_days: expert.advance_booking_days,
            buffer_minutes: expert.buffer_minutes,
            min_notice_hours: expert.min_notice_hours,
          },
          profile_created: user.created_at,
        } : null,
        business_information: bi ? {
          entity_type: bi.entity_type,
          legal_name: bi.legal_name,
          date_of_birth: bi.date_of_birth,
          tin: bi.tin,
          vat_number: bi.vat_number,
          company_reg_number: bi.company_reg_number,
          iban: decryptIban(bi.iban),
          business_email: bi.business_email,
          website: bi.website,
          address_street: bi.address_street,
          address_city: bi.address_city,
          address_postal_code: bi.address_postal_code,
          address_country: bi.address_country,
        } : null,
        services: (expert?.services ?? []).map((s) => ({
          title: s.title,
          description: s.description,
          duration_minutes: s.duration_minutes,
          price: s.price,
          currency: s.currency,
          format: s.format,
          cluster: s.cluster,
          is_active: s.is_active,
        })),
        qualifications: (expert?.qualifications ?? []).map((q) => ({
          type: q.type,
          name: q.custom_name,
          added_at: q.created_at,
        })),
        certifications: (expert?.certifications ?? []).map((c) => ({
          name: c.name,
          added_at: c.created_at,
        })),
        session_history: (expert?.bookings ?? []).map((b) => ({
          booking_id: b.id,
          service: b.service.title,
          parent_name: b.parent.name,
          scheduled_at: b.scheduled_at,
          duration_minutes: b.duration_minutes,
          format: b.format,
          status: b.status,
          amount: b.amount,
          currency: b.currency,
          platform_fee: b.platform_fee,
          booked_at: b.created_at,
          cancelled_at: b.cancelled_at,
          cancellation_reason: b.cancellation_reason,
          completed_at: b.completed_at,
        })),
        reviews_received: (expert?.reviews ?? []).map((r) => ({
          rating: r.rating,
          comment: r.comment,
          submitted_at: r.created_at,
        })),
        consent_records: consentRecords,
      });
    }

    // ── Parent branch ──────────────────────────────────────────────────────────
    return res.json({
      exported_at: new Date().toISOString(),
      gdpr_basis: "Article 20 — Right to data portability",
      personal_information: personalInformation,
      login_providers: loginProviders,
      booking_history: user.bookings_as_parent.map((b) => ({
        booking_id: b.id,
        service: b.service.title,
        specialist: b.expert.user.name,
        scheduled_at: b.scheduled_at,
        duration_minutes: b.duration_minutes,
        format: b.format,
        status: b.status,
        amount: b.amount,
        currency: b.currency,
        booked_at: b.created_at,
        cancelled_at: b.cancelled_at,
        cancellation_reason: b.cancellation_reason,
        refund_amount: b.refund_amount,
        refunded_at: b.refunded_at,
        review: b.review
          ? { rating: b.review.rating, comment: b.review.comment, submitted_at: b.review.created_at }
          : null,
      })),
      consent_records: consentRecords,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

module.exports = {
  register,
  login,
  refresh,
  logout,
  verifyEmail,
  resendVerification,
  forgotPassword,
  resetPassword,
  getProfile,
  updateProfile,
  updateLanguagePreference,
  updateEmail,
  changePassword,
  deleteAccount,
  getLegalVersions,
  verifyOtp,
  resendOtp,
  get2FAStatus,
  sendSetupOtp,
  enable2FA,
  disable2FA,
  exportMyData,
  getParentNotificationPrefs,
  updateParentNotificationPrefs,
  getLegalConsents,
  updateMarketingConsent,
};
