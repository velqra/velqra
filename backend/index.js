const express = require('express');
const helmet = require('helmet');
const { createClient } = require('@supabase/supabase-js');
const cors = require('cors');
const dotenv = require('dotenv');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const axios = require('axios');
const multer = require('multer');
const crypto = require('crypto');
const { generateInvoicePdf } = require('./utils/invoice');
const {
  createPayuCommandHash,
  createPayuRefundForm,
  createPayuRequestHash,
  createPayuResponseHash
} = require('./utils/payu');
const { sendOtpFlow, verifyOtpFlow } = require('./utils/otpflow');
const { normalizeInternationalPhone, normalizeIndianPhone } = require('./utils/phone');
const { createShiprocketOrder, getShiprocketErrorMessage } = require('./utils/shiprocket');
const {
  isAdminShiprocketRetryCandidate,
  isAutoShiprocketSyncCandidate
} = require('./utils/fulfillmentSync');
const { calculateReturnRefund } = require('./utils/returnRefund');
const {
  isValidShiprocketWebhookToken,
  normalizeShiprocketWebhook,
  mapShiprocketStatusToOrderStatus,
  canApplyShiprocketOrderStatus
} = require('./utils/shiprocketWebhook');
const { canDriverDeliverOrder, canDriverReceiveReturn } = require('./utils/delivery');
const { getOrderStatusEmailRecipient, sendStatusEmail } = require('./utils/statusEmail');
const { hasPayuPaymentConfirmation, isAdminOrderVisible } = require('./utils/orderVisibility');

dotenv.config();

// =============================================
// PAYU CONFIG
// =============================================
const payuKey = process.env.PAYU_MERCHANT_KEY;
const payuSalt = process.env.PAYU_SALT;
const payuBaseUrl = process.env.PAYU_BASE_URL ||
  (process.env.NODE_ENV === 'production'
    ? 'https://secure.payu.in/_payment'
    : 'https://test.payu.in/_payment');
const backendUrl = (process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/+$/, '');
const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:10000').replace(/\/+$/, '');
const payuCallbackUrl = `${backendUrl}/api/payment/payu/callback`;
const payuSuccessUrl = process.env.PAYU_SUCCESS_URL || payuCallbackUrl;
const payuFailureUrl = process.env.PAYU_FAILURE_URL || payuCallbackUrl;
const payuRefundCallbackUrl = process.env.PAYU_REFUND_CALLBACK_URL ||
  `${backendUrl}/api/payment/payu/refund-callback`;
const metaPixelId = process.env.META_PIXEL_ID || '';
const metaAccessToken = process.env.META_ACCESS_TOKEN || '';
const metaGraphApiVersion = process.env.META_GRAPH_API_VERSION || 'v22.0';
const metaTestEventCode = process.env.META_TEST_EVENT_CODE || '';
const metaCapiConfigured = /^\d+$/.test(metaPixelId) &&
  Boolean(metaAccessToken) && /^v\d+\.\d+$/.test(metaGraphApiVersion);
const parseConfiguredUrl = (name, value) => {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
};
const frontendOrigin = parseConfiguredUrl('FRONTEND_URL', frontendUrl).origin;
if (process.env.NODE_ENV === 'production') {
  const parsedBackendUrl = parseConfiguredUrl('BACKEND_URL', backendUrl);
  const callbackUrls = [
    ['PAYU_SUCCESS_URL', payuSuccessUrl],
    ['PAYU_FAILURE_URL', payuFailureUrl]
  ].map(([name, value]) => [name, parseConfiguredUrl(name, value)]);
  const refundCallbackUrl = parseConfiguredUrl('PAYU_REFUND_CALLBACK_URL', payuRefundCallbackUrl);
  const paymentUrl = parseConfiguredUrl('PAYU_BASE_URL', payuBaseUrl);
  const errors = [];

  if (parseConfiguredUrl('FRONTEND_URL', frontendUrl).protocol !== 'https:') {
    errors.push('FRONTEND_URL must use HTTPS');
  }
  if (parsedBackendUrl.protocol !== 'https:') {
    errors.push('BACKEND_URL must use HTTPS');
  }
  for (const [name, url] of callbackUrls) {
    if (url.protocol !== 'https:') errors.push(`${name} must use HTTPS`);
    if (url.pathname !== '/api/payment/payu/callback' || url.search || url.hash) {
      errors.push(`${name} must be /api/payment/payu/callback without query or fragment`);
    }
    if (refundCallbackUrl.protocol !== 'https:' ||
        refundCallbackUrl.pathname !== '/api/payment/payu/refund-callback' ||
        refundCallbackUrl.search || refundCallbackUrl.hash) {
      errors.push('PAYU_REFUND_CALLBACK_URL must be the HTTPS refund callback endpoint without query or fragment');
    }
  }
  if (paymentUrl.protocol !== 'https:' ||
      !['secure.payu.in', 'test.payu.in'].includes(paymentUrl.hostname) ||
      paymentUrl.pathname !== '/_payment' || paymentUrl.search || paymentUrl.hash) {
    errors.push('PAYU_BASE_URL must be the trusted HTTPS PayU payment endpoint');
  }
  if (errors.length) {
    throw new Error(`Invalid production URL configuration: ${errors.join('; ')}`);
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.NODE_ENV === 'production' ? 1 : false);

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
      connectSrc: ["'self'", 'https://*.supabase.co', 'https://secure.payu.in', 'https://test.payu.in'],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'", 'https://secure.payu.in', 'https://test.payu.in']
    }
  },
  hsts: process.env.NODE_ENV === 'production'
    ? { maxAge: 31536000, includeSubDomains: true }
    : false
}));

app.use((req, res, next) => {
  const requestId = String(req.headers['x-request-id'] || crypto.randomUUID()).slice(0, 128);
  req.requestId = requestId;
  res.set('X-Request-ID', requestId);
  const startedAt = Date.now();
  res.on('finish', () => {
    if (req.path.startsWith('/api')) {
      console.log(JSON.stringify({
        event: 'http_request',
        requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - startedAt
      }));
    }
  });
  next();
});

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  });
  if (process.env.NODE_ENV === 'production') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

const createRateLimiter = ({ windowMs, max, keyGenerator = req => req.ip || req.socket.remoteAddress }) => {
  const requests = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of requests) {
      if (bucket.resetAt <= now) requests.delete(key);
    }
  }, Math.min(windowMs, 60_000));
  cleanup.unref();

  return (req, res, next) => {
    const now = Date.now();
    const key = String(keyGenerator(req));
    let bucket = requests.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      requests.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.set('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).json({ success: false, message: 'Too many requests. Please try again later.' });
    }
    next();
  };
};

const apiRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 600 });
const authRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30 });
const otpRequestRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
const otpVerifyRateLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });
const payuStatusRefreshRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 12,
  keyGenerator: req => `payu-status:${req.userId}:${req.params.id}`
});
const getOtpRateLimitIdentity = req => {
  const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(-10);
  const identity = phone || String(req.body?.email || req.userId || req.body?.orderId || '')
    .trim().toLowerCase().slice(0, 254);
  return `otp-target:${identity || req.ip}`;
};
const otpTargetRequestRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 3,
  keyGenerator: getOtpRateLimitIdentity
});
const otpTargetVerifyRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: getOtpRateLimitIdentity
});
const savedAddressLookupRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: req => `saved-address:${req.userId}`
});
const postalCodeLookupRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: req => `postal-code:${req.ip}`
});
const guestCheckoutRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const guestOrderRateLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 60 });
const noStore = (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  next();
};

// =============================================
// ENV
// =============================================
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;
const port = process.env.PORT || 5000;
const jwtSecret = process.env.JWT_SECRET || '';
const initialAdminPassword = process.env.INITIAL_ADMIN_PASSWORD || '';
const initialAdminPasswordBytes = Buffer.byteLength(initialAdminPassword, 'utf8');
const hasValidInitialAdminPassword = initialAdminPasswordBytes >= 16 &&
  initialAdminPasswordBytes <= 72;
const legacyAdminPassword = process.env.LEGACY_ADMIN_PASSWORD || '';

const otpFlowApiKey = process.env.OTPFLOW_KEY || '';
const smsTestMode = process.env.NODE_ENV !== 'production' &&
  (process.env.SMS_TEST_MODE || 'true').toLowerCase() === 'true';

console.log('🚀 Starting VELQRA Backend...');
console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
console.log(`🔗 Supabase: ${supabaseUrl ? '✅' : '❌'}`);
console.log(`📱 OTPFlow: ${otpFlowApiKey ? '✅' : '❌'}`);
console.log(`🧪 SMS Test Mode: ${smsTestMode ? 'ON' : 'OFF'}`);
if (smsTestMode) {
  console.log('ℹ️ SMS test mode: OTPFlow requests are disabled; OTPs are available locally.');
}
console.log('✉️ Registration email OTP: disabled (mobile OTP only)');
console.log(`💳 PayU: ${payuKey ? '✅' : '❌'}`);
console.log(`📊 Meta Conversions API: ${metaCapiConfigured ? 'configured' : 'not configured'}`);

if (!supabaseUrl || !supabaseSecretKey) {
  console.error('❌ Supabase credentials missing');
  process.exit(1);
}
if (Buffer.byteLength(jwtSecret, 'utf8') < 32) {
  console.error('❌ JWT_SECRET must contain at least 32 characters');
  process.exit(1);
}
if (!hasValidInitialAdminPassword) {
  console.warn('⚠️ Automatic admin bootstrap is disabled: INITIAL_ADMIN_PASSWORD must contain 16-72 bytes.');
}
if (hasValidInitialAdminPassword && legacyAdminPassword &&
    (Buffer.byteLength(legacyAdminPassword, 'utf8') > 72 ||
    legacyAdminPassword === initialAdminPassword)) {
  console.error('❌ LEGACY_ADMIN_PASSWORD is invalid');
  process.exit(1);
}

// =============================================
// SUPABASE
// =============================================
const supabase = createClient(supabaseUrl, supabaseSecretKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  realtime: { params: { eventsPerSecond: 10 }, transport: { WebSocket } }
});
console.log('✅ Supabase initialized');

const ensureBootstrapAdmin = async () => {
  if (!hasValidInitialAdminPassword) {
    console.warn('⚠️ Admin bootstrap skipped. Provision an admin manually before using admin features.');
    return;
  }

  const { data: admin, error: lookupError } = await supabase
    .from('admins')
    .select('id, password')
    .eq('email', 'admin')
    .maybeSingle();

  if (lookupError) throw lookupError;
  if (admin) {
    if (legacyAdminPassword && await bcrypt.compare(legacyAdminPassword, admin.password)) {
      const { error: migrationError } = await supabase
        .from('admins')
        .update({ password: await bcrypt.hash(initialAdminPassword, 12) })
        .eq('id', admin.id);
      if (migrationError) throw migrationError;
      console.log('Legacy bootstrap admin credential rotated; password change is required.');
    }
    return;
  }

  const { error: insertError } = await supabase
    .from('admins')
    .insert({
      email: 'admin',
      password: await bcrypt.hash(initialAdminPassword, 12)
    });

  if (insertError && insertError.code !== '23505') throw insertError;
  if (insertError) {
    const { data: existingAdmin, error: retryError } = await supabase
      .from('admins')
      .select('id')
      .eq('email', 'admin')
      .maybeSingle();
    if (retryError || !existingAdmin) throw retryError || insertError;
    return;
  }

  console.log('✅ Initial admin account created; password change is required before storefront access.');
};

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');
const isValidGmailAddress = (value) => {
  const normalizedEmail = String(value || '').trim().toLowerCase();
  const [localPart, domain, ...extraParts] = normalizedEmail.split('@');
  if (!localPart || domain !== 'gmail.com' || extraParts.length > 0 ||
      localPart.length > 64 || normalizedEmail.length > 254) return false;

  const [username, alias, ...extraAliases] = localPart.split('+');
  const isValidPart = (part, maxLength) => Boolean(part) &&
    part.length <= maxLength &&
    /^[a-z0-9.]+$/.test(part) &&
    !part.startsWith('.') &&
    !part.endsWith('.') &&
    !part.includes('..');

  return extraAliases.length === 0 &&
    isValidPart(username, 30) &&
    (alias === undefined || isValidPart(alias, 64));
};
const matchesOtp = (expectedHash, suppliedOtp) => {
  if (!/^[a-f0-9]{64}$/i.test(String(expectedHash || ''))) return false;
  const expected = Buffer.from(expectedHash, 'hex');
  const supplied = Buffer.from(hashOtp(suppliedOtp), 'hex');
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
};
const requestMobileOtp = async (phone, purpose, testOtp) => {
  const normalizedPhone = normalizeIndianPhone(phone);
  if (!normalizedPhone) return { sent: false, reason: 'invalid_number' };
  if (smsTestMode) {
    return {
      sent: false,
      reason: 'test_mode_skip',
      otp: testOtp,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    };
  }
  return sendOtpFlow({
    apiKey: otpFlowApiKey,
    number: normalizedPhone,
    purpose,
    ttl: 10,
    otpLength: 6
  });
};
const verifyStoredOtp = async (storedOtp, suppliedOtp) => {
  if (/^[a-f0-9]{64}$/i.test(String(storedOtp || ''))) {
    return { verified: matchesOtp(storedOtp, suppliedOtp) };
  }
  return verifyOtpFlow({
    apiKey: otpFlowApiKey,
    otpId: storedOtp,
    otp: suppliedOtp
  });
};
const matchesHash = (expectedHash, suppliedHash) => {
  if (!/^[a-f0-9]{128}$/i.test(String(expectedHash || '')) ||
      !/^[a-f0-9]{128}$/i.test(String(suppliedHash || ''))) return false;
  const expected = Buffer.from(expectedHash, 'hex');
  const supplied = Buffer.from(suppliedHash, 'hex');
  return crypto.timingSafeEqual(expected, supplied);
};

// =============================================
// CORS
// =============================================
const allowedOrigins = [
  'https://velqra.co',
  'https://www.velqra.co',
  frontendOrigin,
  'https://atelimarket-frontend-xzjb.onrender.com'
].concat((process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(origin => {
    if (!origin) return false;
    try {
      const parsed = new URL(origin);
      return process.env.NODE_ENV !== 'production' ||
        parsed.protocol === 'https:' ||
        parsed.origin === 'http://localhost:10000';
    } catch {
      return false;
    }
  }));
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push(
    'http://localhost:5173', 'http://localhost:3000',
    'http://localhost:5000', 'http://localhost:10000'
  );
}

app.use(cors((req, cb) => {
  const origin = req.header('Origin');
  const isPayuCallback = [
    '/api/payment/payu/callback',
    '/api/payment/payu/refund-callback'
  ].includes(req.path);
  const payuOrigins = ['https://test.payu.in', 'https://secure.payu.in'];
  if (!origin) return cb(null, { origin: false });
  if (allowedOrigins.includes(origin) ||
      (isPayuCallback && payuOrigins.includes(origin))) {
    return cb(null, {
      origin: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Idempotency-Key',
        'X-Guest-Order-Token'
      ]
    });
  }
  const error = new Error('Not allowed by CORS');
  error.status = 403;
  cb(error);
}));

app.use('/api', apiRateLimit, noStore);
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// =============================================
// STATIC + VIDEO UPLOAD
// =============================================
const uploadsDir = path.join(__dirname, 'uploads');
const reviewsDir = path.join(uploadsDir, 'reviews');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
if (!fs.existsSync(reviewsDir)) fs.mkdirSync(reviewsDir, { recursive: true });

app.use('/uploads', express.static(uploadsDir, {
  setHeaders: (res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=31536000');
  }
}));

const allowedVideoTypes = new Map([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/quicktime', '.mov'],
  ['video/ogg', '.ogv']
]);
const videoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, reviewsDir),
  filename: (req, file, cb) => cb(null, `review_${crypto.randomUUID()}${allowedVideoTypes.get(file.mimetype)}`)
});
const uploadVideo = multer({
  storage: videoStorage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (allowedVideoTypes.has(file.mimetype)) return cb(null, true);
    const error = new Error('Only supported video files are allowed');
    error.status = 400;
    cb(error);
  }
});
const allowedImageTypes = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp']
]);
const uploadReviewImage = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, reviewsDir),
    filename: (req, file, cb) => cb(null, `review_${crypto.randomUUID()}${allowedImageTypes.get(file.mimetype)}`)
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (allowedImageTypes.has(file.mimetype)) return cb(null, true);
    const error = new Error('Only JPG, PNG, and WebP review photos are allowed');
    error.status = 400;
    cb(error);
  }
});
const productVideoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (allowedVideoTypes.has(file.mimetype)) return cb(null, true);
    const error = new Error('Only MP4, WebM, MOV, and OGG videos are allowed');
    error.status = 400;
    cb(error);
  }
});
const productImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (allowedImageTypes.has(file.mimetype)) return cb(null, true);
    const error = new Error('Only JPG, PNG, and WebP product images are allowed');
    error.status = 400;
    cb(error);
  }
});

console.log(`📁 Uploads: ${uploadsDir}`);

// =============================================
// MIDDLEWARE
// =============================================
const requireAdmin = async (req, res, next) => {
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return res.status(401).json({ success: false, message: 'Authentication required' });

  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret);
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid admin session' });
  }

  if (!decoded.userId || decoded.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Admin access required' });
  }

  try {
    const { data: admin, error } = await supabase
      .from('admins')
      .select('id, email, role, password')
      .eq('id', decoded.userId)
      .maybeSingle();

    if (error) throw error;
    if (!admin || (admin.role && admin.role !== 'admin')) {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }

    const passwordChangeRequired = hasValidInitialAdminPassword &&
      await bcrypt.compare(initialAdminPassword, admin.password);
    const isPasswordSetupRequest = req.method === 'PUT' && req.path === '/api/admin/password';
    if (passwordChangeRequired && !isPasswordSetupRequest) {
      return res.status(403).json({ success: false, message: 'Change the initial admin password first' });
    }

    req.adminUser = admin;
    return next();
  } catch (error) {
    return next(error);
  }
};

app.get('/api/admin/setup-status', async (req, res) => {
  try {
    const { data: admin, error } = await supabase
      .from('admins')
      .select('password')
      .eq('email', 'admin')
      .maybeSingle();

    if (error) throw error;
    if (!admin) {
      const message = hasValidInitialAdminPassword
        ? 'Admin account is missing. Restart the backend to recreate the bootstrap account.'
        : 'Admin account is missing. Configure a 16-72 byte INITIAL_ADMIN_PASSWORD and run admin-seed.js to provision it.';
      return res.status(503).json({
        success: false,
        code: 'ADMIN_ACCOUNT_MISSING',
        message
      });
    }

    const passwordChangeRequired = hasValidInitialAdminPassword &&
      await bcrypt.compare(initialAdminPassword, admin.password);
    res.json({ success: true, ready: !passwordChangeRequired });
  } catch (error) {
    console.error('Admin setup status error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not check admin setup status' });
  }
});

app.put('/api/admin/password', requireAdmin, async (req, res) => {
  try {
    const admin = req.adminUser;
    if (!admin) return res.status(403).json({ success: false, message: 'Admin access required' });

    const { currentPassword, newPassword } = req.body || {};
    if (typeof newPassword !== 'string' || Buffer.byteLength(newPassword, 'utf8') < 12 ||
        Buffer.byteLength(newPassword, 'utf8') > 72) {
      return res.status(400).json({ success: false, message: 'New password must be 12-72 bytes long' });
    }

    const initialPasswordChangeRequired = hasValidInitialAdminPassword &&
      await bcrypt.compare(initialAdminPassword, admin.password);
    if (!initialPasswordChangeRequired &&
        (typeof currentPassword !== 'string' ||
         Buffer.byteLength(currentPassword, 'utf8') > 72 ||
         !await bcrypt.compare(currentPassword, admin.password))) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect' });
    }

    if (await bcrypt.compare(newPassword, admin.password)) {
      return res.status(400).json({ success: false, message: 'Choose a password different from your current password' });
    }

    const { error: updateError } = await supabase
      .from('admins')
      .update({ password: await bcrypt.hash(newPassword, 12), updated_at: new Date().toISOString() })
      .eq('id', admin.id);

    if (updateError) throw updateError;
    res.json({ success: true, message: 'Admin password updated' });
  } catch (error) {
    console.error('Admin password update error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not update admin password' });
  }
});

app.get('/api/admin/phone', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('admins')
      .select('phone')
      .eq('id', req.adminUser.id)
      .single();

    if (error) throw error;
    res.json({ success: true, phone: data.phone || '' });
  } catch (error) {
    console.error('Admin phone fetch error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not load the admin mobile number' });
  }
});

app.put('/api/admin/phone', requireAdmin, async (req, res) => {
  try {
    const phone = typeof req.body?.phone === 'string'
      ? req.body.phone.replace(/\D/g, '')
      : '';
    if (!/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 10-digit mobile number' });
    }

    const { data, error } = await supabase
      .from('admins')
      .update({ phone, updated_at: new Date().toISOString() })
      .eq('id', req.adminUser.id)
      .select('phone')
      .single();

    if (error) throw error;
    res.json({ success: true, phone: data.phone });
  } catch (error) {
    console.error('Admin phone update error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not update the admin mobile number' });
  }
});

app.get('/api/admin/delivery-persons', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('users')
      .select('id, name, email, phone, created_at')
      .eq('role', 'delivery')
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ success: true, deliveryPersons: data || [] });
  } catch (error) {
    console.error('Delivery-person list error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not load delivery accounts' });
  }
});

app.post('/api/admin/delivery-persons', requireAdmin, async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const phone = normalizeIndianPhone(req.body?.phone);
    const password = req.body?.password;

    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, message: 'Enter a name of up to 100 characters' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }
    if (!/^[6-9]\d{9}$/.test(phone || '')) {
      return res.status(400).json({ success: false, message: 'Enter a valid 10-digit mobile number' });
    }
    if (typeof password !== 'string' || Buffer.byteLength(password, 'utf8') < 12 ||
        Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, message: 'Initial password must be 12-72 bytes long' });
    }

    const { data, error } = await supabase.from('users').insert({
      name,
      email,
      phone,
      password: await bcrypt.hash(password, 12),
      role: 'delivery',
      is_verified: true
    }).select('id, name, email, phone, role, created_at').single();

    if (error?.code === '23505') {
      return res.status(409).json({ success: false, message: 'An account already uses this email or mobile number' });
    }
    if (error) throw error;
    res.status(201).json({ success: true, deliveryPerson: data });
  } catch (error) {
    console.error('Delivery-person creation error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not create the delivery account' });
  }
});

const requireAuth = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Authentication required' });
    const decoded = jwt.verify(token, jwtSecret);
    if (!decoded.userId) return res.status(401).json({ success: false, message: 'Invalid session' });
    req.userId = decoded.userId;
    next();
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid session' });
  }
};
const requireDeliveryPerson = async (req, res, next) => {
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('id, name, role, is_verified')
      .eq('id', req.userId)
      .maybeSingle();
    if (error) throw error;
    if (!user || user.role !== 'delivery' || !user.is_verified) {
      return res.status(403).json({ success: false, message: 'Delivery-person access required' });
    }
    req.deliveryPerson = user;
    return next();
  } catch (error) {
    return next(error);
  }
};
const optionalAuth = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) {
    req.userId = null;
    return next();
  }
  try {
    const decoded = jwt.verify(token, jwtSecret);
    if (!decoded.userId) return res.status(401).json({ success: false, message: 'Invalid session' });
    req.userId = decoded.userId;
    return next();
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid session' });
  }
};
const hasGuestOrderAccess = (req, order) => {
  if (!order || order.user_id) return false;
  const token = req.get('X-Guest-Order-Token') || req.body?.guestOrderToken;
  if (!token) return false;
  try {
    const decoded = jwt.verify(token, jwtSecret);
    return decoded.purpose === 'guest-order-access' && decoded.orderId === order.id;
  } catch {
    return false;
  }
};

// =============================================
// HELPERS
// =============================================
const formatUser = (user) => {
  if (!user) return null;
  return {
    id: user.id, name: user.name || 'User', email: user.email,
    phone: user.phone || '', role: user.role || 'user',
    isVerified: user.is_verified || false, createdAt: user.created_at || user.createdAt
  };
};

const formatProduct = (product) => {
  if (!product) return null;
  return {
    _id: product.id, id: product.id,
    name: product.name || 'Product', price: product.price || 0,
    originalPrice: product.original_price || 0,
    discountPercent: product.discount_percent || 0,
    category: product.category || 'Uncategorized', stock: product.stock ?? 10,
    description: product.description || '',
    image: product.image || '', imageUrl: product.image_url || '',
    images: product.images || [], brand: product.brand || '',
    weight: product.weight || null, dimensions: product.dimensions || null,
    color: product.color || '', size: product.size || '',
    material: product.material || '', warranty: product.warranty || '',
    tags: product.tags || [], icon: product.icon || '📦',
    rating: product.rating || 0, reviewsCount: product.reviews_count || 0,
    popularity: product.popularity || 0,
    promoCode: product.promo_code || '', promoDiscount: Number(product.promo_discount || 0),
    isActive: product.is_active !== false,
    createdAt: product.created_at, updatedAt: product.updated_at,
    mainImage: product.image || product.image_url || (product.images && product.images.length > 0 ? product.images[0] : ''),
    videoUrl: product.video_url || null, videoType: product.video_type || 'youtube',
    attributes: product.attributes || {}
  };
};

const formatCartItem = (item) => ({
  productId: item.product_id, name: item.name, price: item.price,
  originalPrice: item.original_price || 0, discountPercent: item.discount_percent || 0,
  qty: item.qty, image: item.image || '', imageUrl: item.image_url || '',
  stock: item.stock || 0, category: item.category || '',
  selectedAttributes: item.selected_attributes || {},
  promoApplied: item.promo_applied === true,
  promoCode: item.promo_code || ''
});

const normalizeCartAttributes = (attributes = {}) => Object.fromEntries(
  Object.entries(attributes).sort(([a], [b]) => a.localeCompare(b))
);

const getCartLineKey = (item) => JSON.stringify([
  String(item.product_id || item.productId || item._id || ''),
  normalizeCartAttributes(item.selected_attributes || item.selectedAttributes || {}),
  String(item.promo_code || item.promoCode || '').trim().toUpperCase()
]);

const formatCart = (cart) => {
  if (!cart) return { items: [], totalItems: 0, totalPrice: 0, totalSavings: 0, updatedAt: new Date().toISOString() };
  const items = cart.items?.map(formatCartItem) || [];
  const totalItems = items.reduce((s, i) => s + i.qty, 0);
  const totalPrice = items.reduce((s, i) => s + (i.price * i.qty), 0);
  const totalSavings = items.reduce((s, i) => s + ((i.originalPrice - i.price) * i.qty), 0);
  return { items, totalItems, totalPrice, totalSavings, updatedAt: cart.updated_at || new Date().toISOString() };
};

const formatOrder = (order, includeAttribution = false) => {
  if (!order) return null;
  const formattedOrder = {
    _id: order.id, id: order.id, userId: order.user_id,
    userName: order.user_name || 'Guest', userEmail: order.user_email || '',
    items: order.items || [], total: order.total,
    paymentMethod: order.payment_method || 'cod',
    referenceId: order.reference_id || null, delivery: order.delivery || {},
    status: order.status || 'Pending', statusHistory: order.status_history || [],
    shiprocketStatus: order.shiprocket_status || 'not_created',
    shiprocketOrderId: order.shiprocket_order_id || null,
    shiprocketShipmentId: order.shiprocket_shipment_id || null,
    shiprocketTrackingStatus: order.shiprocket_tracking_status || null,
    shiprocketAwb: order.shiprocket_awb || null,
    shiprocketCourier: order.shiprocket_courier || null,
    deliveryPersonId: order.delivery_person_id || null,
    createdAt: order.created_at, updatedAt: order.updated_at
  };
  if (includeAttribution) {
    const firstTouch = sanitizeAttributionTouch(order.attribution?.firstTouch);
    const lastTouch = sanitizeAttributionTouch(order.attribution?.lastTouch);
    formattedOrder.attribution = {
      ...(firstTouch ? { firstTouch } : {}),
      ...(lastTouch ? { lastTouch } : {})
    };
  }
  return formattedOrder;
};

const isOnlinePaymentVerified = (order) => {
  if ((order.payment_method || 'cod') !== 'online') return true;
  return hasPayuPaymentConfirmation(order);
};

const isShiprocketEligibleOrder = (order) => Boolean(order) &&
  !['Cancelled', 'Payment Failed'].includes(order.status) &&
  isOnlinePaymentVerified(order);

const syncOrderToShiprocket = async (order, { retry = false } = {}) => {
  if (!isShiprocketEligibleOrder(order)) return { status: 'not_eligible' };

  const currentStatus = order.shiprocket_status || 'not_created';
  if (currentStatus === 'created' || currentStatus === 'processing') {
    return {
      status: currentStatus,
      orderId: order.shiprocket_order_id || null,
      shipmentId: order.shiprocket_shipment_id || null
    };
  }
  if (!retry && currentStatus !== 'not_created') return { status: currentStatus };

  const hasShiprocketEmail = Boolean(String(process.env.SHIPROCKET_EMAIL || '').trim());
  const hasShiprocketPassword = Boolean(String(process.env.SHIPROCKET_PASSWORD || ''));
  if (!hasShiprocketEmail && !hasShiprocketPassword) {
    const { error } = await supabase.from('orders').update({
      shiprocket_status: 'not_configured',
      shiprocket_error: 'Shiprocket credentials are not configured',
      updated_at: new Date().toISOString()
    }).eq('id', order.id);
    if (error) console.error('Could not save Shiprocket configuration status:', error.message);
    return { status: 'not_configured' };
  }

  let claim = supabase.from('orders').update({
    shiprocket_status: 'processing',
    shiprocket_error: null,
    updated_at: new Date().toISOString()
  }).eq('id', order.id);
  claim = retry
    ? claim.or('shiprocket_status.is.null,shiprocket_status.in.(not_created,not_configured,failed)')
    : claim.or('shiprocket_status.is.null,shiprocket_status.eq.not_created');

  const { data: claimedOrder, error: claimError } = await claim.select('id').maybeSingle();
  if (claimError) {
    console.error('Could not claim order for Shiprocket sync:', claimError.message);
    return { status: 'failed' };
  }
  if (!claimedOrder) {
    const { data: latestOrder, error: lookupError } = await supabase.from('orders')
      .select('shiprocket_status, shiprocket_order_id, shiprocket_shipment_id')
      .eq('id', order.id).maybeSingle();
    if (lookupError) console.error('Could not read Shiprocket sync status:', lookupError.message);
    return {
      status: latestOrder?.shiprocket_status || currentStatus,
      orderId: latestOrder?.shiprocket_order_id || null,
      shipmentId: latestOrder?.shiprocket_shipment_id || null
    };
  }

  try {
    const result = await createShiprocketOrder(order);
    if (result.status === 'not_configured') {
      const { error } = await supabase.from('orders').update({
        shiprocket_status: 'not_configured',
        shiprocket_error: 'Shiprocket credentials are not configured',
        updated_at: new Date().toISOString()
      }).eq('id', order.id);
      if (error) console.error('Could not save Shiprocket configuration status:', error.message);
      return result;
    }

    const { error } = await supabase.from('orders').update({
      shiprocket_status: 'created',
      shiprocket_order_id: result.orderId,
      shiprocket_shipment_id: result.shipmentId,
      shiprocket_error: null,
      updated_at: new Date().toISOString()
    }).eq('id', order.id);
    if (error) {
      console.error('Shiprocket accepted the order but its IDs could not be saved:', error.message);
      return { status: 'processing', orderId: result.orderId, shipmentId: result.shipmentId };
    }
    return result;
  } catch (error) {
    const errorMessage = getShiprocketErrorMessage(error);
    const { error: saveError } = await supabase.from('orders').update({
      shiprocket_status: 'failed',
      shiprocket_error: errorMessage,
      updated_at: new Date().toISOString()
    }).eq('id', order.id);
    if (saveError) console.error('Could not save Shiprocket failure status:', saveError.message);
    console.error(`Shiprocket order sync failed for ${order.id}: ${errorMessage}`);
    return { status: 'failed', error: errorMessage };
  }
};

const sanitizeAttributionTouch = (touch) => {
  if (!touch || typeof touch !== 'object' || Array.isArray(touch)) return null;
  const allowedFields = ['source', 'medium', 'campaign', 'term', 'content', 'campaignId'];
  const sanitized = {};
  for (const field of allowedFields) {
    if (typeof touch[field] !== 'string') continue;
    const value = touch[field].replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 256);
    if (value) sanitized[field] = value;
  }
  if (typeof touch.landingPath === 'string') {
    const landingPath = touch.landingPath.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 512);
    if (landingPath.startsWith('/') && !landingPath.startsWith('//')) {
      sanitized.landingPath = landingPath;
    }
  }
  if (typeof touch.capturedAt === 'string' && Number.isFinite(Date.parse(touch.capturedAt))) {
    sanitized.capturedAt = new Date(touch.capturedAt).toISOString();
  }
  return Object.keys(sanitized).length ? sanitized : null;
};

const sanitizeOrderAttribution = (attribution) => {
  if (!attribution || typeof attribution !== 'object' || Array.isArray(attribution)) return {};
  const sanitized = {};
  const firstTouch = sanitizeAttributionTouch(attribution.firstTouch);
  const lastTouch = sanitizeAttributionTouch(attribution.lastTouch);
  if (firstTouch) sanitized.firstTouch = firstTouch;
  if (lastTouch) sanitized.lastTouch = lastTouch;

  const fbp = String(attribution.fbp || '').trim().slice(0, 256);
  const fbc = String(attribution.fbc || '').trim().slice(0, 512);
  if (/^fb\.\d+\.\d+\.\d+$/.test(fbp)) sanitized.fbp = fbp;
  if (/^fb\.\d+\.\d+\.[A-Za-z0-9._-]{1,256}$/.test(fbc)) sanitized.fbc = fbc;
  return sanitized;
};

const hashMetaValue = value => crypto.createHash('sha256').update(value).digest('hex');
const sendMetaPurchaseEvent = async (order) => {
  if (!metaCapiConfigured || !order?.marketing_consent) return;
  try {
    const delivery = order.delivery || {};
    const email = String(order.user_email || delivery.email || '').trim().toLowerCase();
    const phoneDigits = String(delivery.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const userData = {};
    if (email) userData.em = [hashMetaValue(email)];
    if (/^[6-9]\d{9}$/.test(phoneDigits)) userData.ph = [hashMetaValue(`91${phoneDigits}`)];
    if (order.user_id) userData.external_id = [hashMetaValue(String(order.user_id))];

    const attribution = sanitizeOrderAttribution(order.attribution);
    if (attribution.fbp) userData.fbp = attribution.fbp;
    if (attribution.fbc) userData.fbc = attribution.fbc;

    const eventUrl = new URL(frontendUrl);
    const touch = attribution.lastTouch || attribution.firstTouch || {};
    eventUrl.pathname = touch.landingPath || '/';
    const utmParameters = {
      source: 'utm_source',
      medium: 'utm_medium',
      campaign: 'utm_campaign',
      term: 'utm_term',
      content: 'utm_content',
      campaignId: 'utm_id'
    };
    for (const [field, parameter] of Object.entries(utmParameters)) {
      if (touch[field]) eventUrl.searchParams.set(parameter, touch[field]);
    }

    const items = Array.isArray(order.items) ? order.items : [];
    const event = {
      event_name: 'Purchase',
      event_time: Math.floor(Date.now() / 1000),
      event_id: String(order.id),
      action_source: 'website',
      event_source_url: eventUrl.toString(),
      user_data: userData,
      custom_data: {
        currency: 'INR',
        value: Number(order.total),
        order_id: String(order.id),
        content_type: 'product',
        content_ids: items.map(item => String(item.product_id)).filter(Boolean),
        contents: items.map(item => ({
          id: String(item.product_id),
          quantity: Number(item.qty),
          item_price: Number(item.price)
        }))
      }
    };
    const payload = { data: [event] };
    if (metaTestEventCode) payload.test_event_code = metaTestEventCode;
    const response = await axios.post(
      `https://graph.facebook.com/${metaGraphApiVersion}/${metaPixelId}/events`,
      payload,
      {
        timeout: 5000,
        headers: { Authorization: `Bearer ${metaAccessToken}` }
      }
    );
    if (!response.data || response.data.events_received !== 1) {
      console.error('Meta Conversions API did not accept the Purchase event');
    }
  } catch (error) {
    console.error('Meta Purchase event delivery failed:', {
      status: error.response?.status,
      code: error.code
    });
  }
};

const calculateDeliveryCharge = () => 0;

// =============================================
// RETURN HELPERS
// =============================================
const formatBankDetails = (b) => {
  if (!b) return null;
  return {
    accountHolderName: b.account_holder_name,
    accountNumber: b.account_number,
    ifscCode: b.ifsc_code,
    bankName: b.bank_name,
    upiId: b.upi_id || null,
    updatedAt: b.updated_at
  };
};

const formatReturnRequest = (r) => {
  if (!r) return null;
  return {
    id: r.id,
    orderId: r.order_id,
    userId: r.user_id,
    transactionId: r.payment_transaction_id || null,
    items: r.items || [],
    reason: r.reason,
    description: r.description || '',
    bankDetails: r.bank_details_snapshot || null,
    refundAmount: Number(r.refund_amount) || 0,
    refundSubtotal: Number(r.refund_subtotal) || 0,
    returnShippingFee: Number(r.return_shipping_fee) || 0,
    paymentProcessingFee: Number(r.payment_processing_fee) || 0,
    status: r.status,
    refundRequestId: r.refund_request_id || null,
    refundProviderStatus: r.refund_provider_status || null,
    refundProviderMessage: r.refund_provider_message || '',
    refundCompletedAt: r.refund_completed_at || null,
    adminNote: r.admin_note || '',
    statusHistory: r.status_history || [],
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
};

const dispatchStatusEmail = async (kind, status, order) => {
  const delivery = order?.delivery || {};
  try {
    const result = await sendStatusEmail({
      kind,
      status,
      orderId: order?.id,
      recipient: getOrderStatusEmailRecipient(order),
      recipientName: order?.user_name || delivery.fullName || ''
    });
    if (!result.sent) {
      console.warn(`Status email skipped (${result.reason}): ${kind} ${status} for order ${order?.id || 'unknown'}`);
    } else {
      console.log(`Status email sent: ${kind} ${status} for order ${order?.id || 'unknown'}`);
    }
    return result;
  } catch (error) {
    console.error(`Status email failed: ${kind} ${status} for order ${order?.id || 'unknown'}:`, error.message);
    return { sent: false, reason: 'delivery_failed' };
  }
};

const dispatchReturnStatusByOrderId = async (orderId, status) => {
  try {
    const { data: order, error } = await supabase.from('orders')
      .select('id, user_name, user_email, delivery')
      .eq('id', orderId)
      .maybeSingle();
    if (error) throw error;
    if (!order) throw new Error('Order not found for return status email');
    dispatchStatusEmail('return', status, order);
  } catch (error) {
    console.error(`Could not prepare return status email for order ${orderId}:`, error.message);
  }
};

const RETURN_REASONS = [
  'Damaged product',
  'Wrong item received',
  'Product not as described',
  'Quality issue',
  'Size/fit issue',
  'Changed my mind',
  'Other'
];

// =============================================
// AUTH ROUTES
// =============================================
app.use('/api/auth', authRateLimit, noStore);

app.post('/api/auth/register', otpRequestRateLimit, otpTargetRequestRateLimit, async (req, res) => {
  try {
    const { name, phone, password, confirmPassword } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();
    const cleanName = String(name || '').trim();
    const normalizedPhone = String(phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');

    if (!cleanName || !phone || !email ||
      typeof password !== 'string' || typeof confirmPassword !== 'string') {
      return res.status(400).json({ success: false, message: 'All fields required' });
    }
    if (cleanName.length > 100 || !isValidGmailAddress(email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid Gmail address ending in @gmail.com' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ success: false, message: 'Passwords do not match' });
    }
    if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, message: 'Password must be 8-72 characters long' });
    }
    if (!/^[6-9]\d{9}$/.test(normalizedPhone)) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit phone required' });
    }
    if (!otpFlowApiKey && !smsTestMode) {
      return res.status(503).json({ success: false, message: 'Mobile verification is temporarily unavailable' });
    }

    const { data: existingPhoneUser, error: phoneLookupError } = await supabase
      .from('users').select('id').eq('phone', normalizedPhone).maybeSingle();
    if (phoneLookupError) throw phoneLookupError;
    if (existingPhoneUser) {
      return res.status(400).json({ success: false, message: 'Phone number already registered' });
    }
    const { data: existingEmailUser, error: emailLookupError } = await supabase
      .from('users').select('id').ilike('email', email).maybeSingle();
    if (emailLookupError) throw emailLookupError;
    if (existingEmailUser) {
      return res.status(400).json({ success: false, message: 'Email address already registered' });
    }

    const { data: pendingRegistration, error: pendingLookupError } = await supabase
      .from('registration_otps').select('created_at').eq('email', normalizedPhone).maybeSingle();
    if (pendingLookupError) throw pendingLookupError;
    if (pendingRegistration && Date.now() - new Date(pendingRegistration.created_at).getTime() < 60_000) {
      return res.status(429).json({ success: false, message: 'Please wait before requesting another verification code' });
    }

    const smsOtp = smsTestMode ? String(crypto.randomInt(100000, 1000000)) : '';
    const smsResult = await requestMobileOtp(normalizedPhone, 'registration', smsOtp);
    if (!smsResult.sent && smsResult.reason !== 'test_mode_skip') {
      return res.status(502).json({ success: false, message: 'Could not send mobile verification code. Please try again later.' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const { error: otpError } = await supabase.from('registration_otps').upsert({
      email: normalizedPhone,
      otp: smsResult.reason === 'test_mode_skip' ? hashOtp(smsOtp) : smsResult.otpId,
      expires_at: smsResult.expiresAt,
      created_at: new Date().toISOString(),
      data: {
        name: cleanName,
        email,
        phone: normalizedPhone,
        passwordHash,
        attempts: 0,
        lastSentAt: new Date().toISOString()
      }
    }, { onConflict: 'email' });

    if (otpError) return res.status(500).json({ success: false, message: 'Failed to generate OTP' });

    const response = {
      success: true,
      message: 'Verification code sent to your mobile number.',
      phone: normalizedPhone.slice(-4).padStart(normalizedPhone.length, '*'),
      expiresAt: smsResult.expiresAt
    };
    if (smsResult.reason === 'test_mode_skip') response.smsOtp = smsOtp;
    if (smsResult.reason === 'test_mode_skip') {
      response.devNote = 'Verification codes are shown only in non-production test mode.';
    }
    res.json(response);
  } catch (error) {
    console.error('Register error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/verify-registration', otpVerifyRateLimit, otpTargetVerifyRateLimit, async (req, res) => {
  try {
    const { phone, smsOtp } = req.body;
    const normalizedPhone = String(phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(normalizedPhone) ||
        !/^\d{6}$/.test(String(smsOtp || ''))) {
      return res.status(400).json({ success: false, message: 'Phone and 6-digit SMS verification code are required' });
    }

    const { data: otpData, error: otpError } = await supabase
      .from('registration_otps').select('*').eq('email', normalizedPhone).maybeSingle();

    if (otpError) throw otpError;
    if (!otpData) {
      return res.status(400).json({ success: false, message: 'No OTP found. Request new.' });
    }
    if (new Date() > new Date(otpData.expires_at)) {
      await supabase.from('registration_otps').delete().eq('email', normalizedPhone);
      return res.status(400).json({ success: false, message: 'OTP expired' });
    }
    const pendingData = otpData.data || {};
    const otpVerification = await verifyStoredOtp(otpData.otp, smsOtp);
    if (otpVerification.unavailable) {
      return res.status(502).json({ success: false, message: 'Mobile verification is temporarily unavailable' });
    }
    if (otpVerification.rateLimited) {
      return res.status(429).json({ success: false, message: 'Too many verification attempts. Request a new code.' });
    }
    if (!otpVerification.verified) {
      const attempts = Number(pendingData.attempts || 0) + 1;
      if (attempts >= 5) {
        await supabase.from('registration_otps').delete().eq('email', normalizedPhone);
        return res.status(429).json({ success: false, message: 'Too many incorrect codes. Restart registration.' });
      }
      const { error: attemptsError } = await supabase.from('registration_otps')
        .update({ data: { ...pendingData, attempts } }).eq('email', normalizedPhone);
      if (attemptsError) throw attemptsError;
      return res.status(400).json({ success: false, message: 'Invalid mobile verification code' });
    }

    const { name, email, phone: phoneFromData, passwordHash } = pendingData;
    if (!name || !email || !phoneFromData || !passwordHash) {
      return res.status(400).json({ success: false, message: 'Registration data missing' });
    }

    const { data: user, error: userError } = await supabase.from('users').insert({
      name,
      email,
      phone: normalizedPhone,
      password: passwordHash,
      role: 'user',
      is_verified: true
    }).select().single();

    if (userError) {
      console.error('User insert error:', userError);
      if (userError.code === '23505') {
        await supabase.from('registration_otps').delete().eq('email', normalizedPhone);
        return res.status(409).json({ success: false, message: 'Email or phone number already registered' });
      }
      return res.status(500).json({ success: false, message: 'Failed to create account' });
    }

    await supabase.from('registration_otps').delete().eq('email', normalizedPhone);

    const token = jwt.sign(
      { userId: user.id, email: user.email, role: user.role || 'user' },
      jwtSecret, { expiresIn: '7d' }
    );

    res.status(201).json({
      success: true, message: 'Registration complete!',
      token, user: formatUser(user)
    });
  } catch (error) {
    console.error('Verify reg error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/resend-registration-otp', otpRequestRateLimit, otpTargetRequestRateLimit, async (req, res) => {
  try {
    const { phone } = req.body;
    const normalizedPhone = String(phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(normalizedPhone)) return res.status(400).json({ success: false, message: 'Valid phone required' });

    const { data: otpData, error } = await supabase
      .from('registration_otps').select('*').eq('email', normalizedPhone).maybeSingle();

    if (error) throw error;
    if (!otpData) {
      return res.status(400).json({ success: false, message: 'No registration. Start again.' });
    }
    const pendingData = otpData.data || {};
    if (!pendingData.email || !pendingData.passwordHash) {
      return res.status(400).json({ success: false, message: 'Registration must be restarted with an email address' });
    }
    const lastSentAt = new Date(pendingData.lastSentAt || otpData.created_at).getTime();
    if (Date.now() - lastSentAt < 60_000) {
      return res.status(429).json({ success: false, message: 'Please wait before requesting another verification code' });
    }

    const smsOtp = smsTestMode ? String(crypto.randomInt(100000, 1000000)) : '';
    const smsResult = await requestMobileOtp(pendingData.phone || normalizedPhone, 'registration', smsOtp);
    if (!smsResult.sent && smsResult.reason !== 'test_mode_skip') {
      return res.status(502).json({ success: false, message: 'Could not resend mobile verification code. Please try again later.' });
    }

    const { error: updateError } = await supabase.from('registration_otps').update({
      otp: smsResult.reason === 'test_mode_skip' ? hashOtp(smsOtp) : smsResult.otpId,
      expires_at: smsResult.expiresAt,
      updated_at: new Date().toISOString(),
      data: {
        ...pendingData,
        attempts: 0,
        lastSentAt: new Date().toISOString()
      }
    }).eq('email', normalizedPhone);
    if (updateError) throw updateError;

    const response = {
      success: true,
      message: 'Mobile verification code resent',
      expiresAt: smsResult.expiresAt
    };
    if (smsResult.reason === 'test_mode_skip') response.smsOtp = smsOtp;
    if (smsResult.reason === 'test_mode_skip') {
      response.devNote = 'Verification codes are shown only in non-production test mode.';
    }
    res.json(response);
  } catch (error) {
    console.error('Resend error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/login', otpVerifyRateLimit, otpTargetVerifyRateLimit, async (req, res) => {
  try {
    const { password } = req.body;
    const loginIdentifier = req.body.username ?? req.body.email;
    if (typeof loginIdentifier !== 'string' || typeof password !== 'string' ||
        !loginIdentifier.trim() || !password || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, message: 'Valid username/email/phone and password required' });
    }

    const identifier = loginIdentifier.trim();
    const normalizedEmail = identifier.toLowerCase();
    const normalizedPhone = identifier.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '').slice(-10);
    const isEmail = identifier.includes('@');

    let admin = null;
    if (normalizedEmail === 'admin') {
      const { data, error } = await supabase
        .from('admins')
        .select('*')
        .eq('email', 'admin')
        .maybeSingle();
      if (error) throw error;
      admin = data;
    }

    if (admin) {
      const valid = await bcrypt.compare(password, admin.password);
      if (!valid) return res.status(401).json({ success: false, message: 'Invalid credentials' });
      const token = jwt.sign(
        { userId: admin.id, email: admin.email, role: admin.role || 'admin' },
        jwtSecret, { expiresIn: '7d' }
      );
      return res.json({
        success: true, token,
        mustChangePassword: hasValidInitialAdminPassword &&
          await bcrypt.compare(initialAdminPassword, admin.password),
        user: { id: admin.id, email: 'admin', name: 'Admin', phone: admin.phone || '', role: 'admin' }
      });
    }

    const userQuery = isEmail
      ? supabase.from('users').select('*').ilike('email', normalizedEmail).single()
      : supabase.from('users').select('*').ilike('phone', `%${normalizedPhone}%`).single();
    const { data: user } = await userQuery;

    if (!user || user.role === 'admin') return res.status(401).json({ success: false, message: 'Invalid credentials' });
    if (!user.is_verified) return res.status(401).json({ success: false, message: 'Invalid credentials' });

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ success: false, message: 'Invalid credentials' });

    const token = jwt.sign(
      { userId: user.id, email: user.email, role: user.role || 'user' },
      jwtSecret, { expiresIn: '7d' }
    );
    res.json({ success: true, token, user: formatUser(user) });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/auth/verify', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'No token' });
    const decoded = jwt.verify(token, jwtSecret);
    if (decoded.role === 'admin') {
      const { data: admin, error } = await supabase.from('admins')
        .select('id, email, phone, created_at')
        .eq('id', decoded.userId).maybeSingle();
      if (error) {
        console.error('Admin verification error:', error.code || 'database error');
        return res.status(500).json({ success: false, message: 'Could not verify admin session' });
      }
      if (!admin) return res.status(401).json({ success: false, message: 'Admin not found' });
      return res.json({
        success: true,
        user: {
          id: admin.id,
          email: admin.email,
          name: 'Admin',
          phone: admin.phone || '',
          role: 'admin',
          createdAt: admin.created_at
        }
      });
    }

    const { data: user } = await supabase.from('users')
      .select('id, name, email, phone, role, is_verified, created_at')
      .eq('id', decoded.userId).single();
    if (!user) return res.status(401).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: formatUser(user) });
  } catch {
    res.status(401).json({ success: false, message: 'Invalid token' });
  }
});

// FORGOT PASSWORD — SMS only
app.post('/api/auth/forgot-password', otpRequestRateLimit, otpTargetRequestRateLimit, async (req, res) => {
  try {
    const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid registered 10-digit mobile number' });
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, email, name, phone, role')
      .eq('phone', phone)
      .eq('is_verified', true)
      .maybeSingle();
    if (userError) throw userError;

    if (!user || user.role === 'admin') {
      return res.json({ success: true, message: 'If an account exists, a verification code will be sent.' });
    }

    const otp = smsTestMode ? String(crypto.randomInt(100000, 1000000)) : '';
    const smsResult = await requestMobileOtp(phone, 'password-reset', otp);
    if (!smsResult.sent && smsResult.reason !== 'test_mode_skip') {
      console.error(`Password-reset OTP delivery failed: ${smsResult.reason}`);
      return res.status(502).json({ success: false, message: 'Could not send verification code. Please try again later.' });
    }

    const { error: insertError } = await supabase.from('password_resets').upsert({
      email: user.email,
      otp: smsResult.reason === 'test_mode_skip' ? hashOtp(otp) : smsResult.otpId,
      expires_at: smsResult.expiresAt,
      created_at: new Date().toISOString()
    }, { onConflict: 'email' });
    if (insertError) throw insertError;

    const response = { success: true, message: 'If an account exists, a verification code will be sent.' };
    if (smsResult.reason === 'test_mode_skip' && smsTestMode) {
      response.otp = otp;
      response.devNote = 'SMS skipped (test mode). OTP shown for testing.';
    }
    response.phone = phone.slice(-4).padStart(phone.length, '*');
    res.json(response);
  } catch (error) {
    console.error('Forgot error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/verify-otp', otpVerifyRateLimit, otpTargetVerifyRateLimit, async (req, res) => {
  try {
    const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const otp = String(req.body.otp || '').trim();
    if (!/^[6-9]\d{9}$/.test(phone) || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'Registered mobile number and 6-digit OTP required' });
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, email, phone, role')
      .eq('phone', phone)
      .eq('is_verified', true)
      .maybeSingle();
    if (userError) throw userError;
    if (!user || user.role === 'admin') {
      return res.status(400).json({ success: false, message: 'No active verification code found. Request a new one.' });
    }

    const { data: resetData, error } = await supabase
      .from('password_resets')
      .select('*')
      .ilike('email', user.email)
      .maybeSingle();

    if (error) throw error;
    if (!resetData) return res.status(400).json({ success: false, message: 'No active verification code found. Request a new one.' });
    if (new Date() > new Date(resetData.expires_at)) {
      const { error: deleteError } = await supabase.from('password_resets').delete().ilike('email', user.email);
      if (deleteError) throw deleteError;
      return res.status(400).json({ success: false, message: 'Verification code expired. Request a new one.' });
    }
    const otpVerification = await verifyStoredOtp(resetData.otp, otp);
    if (otpVerification.unavailable) {
      return res.status(502).json({ success: false, message: 'Mobile verification is temporarily unavailable' });
    }
    if (otpVerification.rateLimited) {
      return res.status(429).json({ success: false, message: 'Too many verification attempts. Request a new code.' });
    }
    if (!otpVerification.verified) {
      return res.status(400).json({ success: false, message: 'Invalid verification code' });
    }

    const resetToken = jwt.sign(
      { userId: user.id, phone, purpose: 'reset-password' },
      jwtSecret, { expiresIn: '10m' }
    );
    const { error: updateError } = await supabase
      .from('password_resets')
      .update({
        otp: hashOtp(resetToken),
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
      })
      .ilike('email', user.email);
    if (updateError) throw updateError;

    res.json({ success: true, message: 'Verification code accepted', resetToken });
  } catch (error) {
    console.error('Verify OTP error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/auth/reset-password', otpVerifyRateLimit, otpTargetVerifyRateLimit, async (req, res) => {
  try {
    const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const { newPassword, resetToken } = req.body;

    if (!/^[6-9]\d{9}$/.test(phone) || !newPassword || !resetToken) {
      return res.status(400).json({ success: false, message: 'All fields required' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 ||
        Buffer.byteLength(newPassword, 'utf8') > 72) {
      return res.status(400).json({ success: false, message: 'Password must be 8-72 characters long' });
    }

    let decoded;
    try {
      decoded = jwt.verify(resetToken, jwtSecret);
      if (decoded.phone !== phone || !decoded.userId || decoded.purpose !== 'reset-password') {
        return res.status(401).json({ success: false, message: 'Invalid token' });
      }
    } catch {
      return res.status(401).json({ success: false, message: 'Token expired' });
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, email, phone, role')
      .eq('id', decoded.userId)
      .eq('phone', phone)
      .eq('is_verified', true)
      .maybeSingle();
    if (userError) throw userError;
    if (!user || user.role === 'admin') return res.status(401).json({ success: false, message: 'Invalid or expired reset session' });

    const { data: resetData, error: resetLookupError } = await supabase
      .from('password_resets')
      .select('otp, expires_at')
      .ilike('email', user.email)
      .maybeSingle();
    if (resetLookupError) throw resetLookupError;
    if (!resetData || new Date() > new Date(resetData.expires_at) ||
        !matchesOtp(resetData.otp, resetToken)) {
      return res.status(401).json({ success: false, message: 'Invalid or expired reset session. Request a new code.' });
    }

    const { data: consumedReset, error: consumeError } = await supabase
      .from('password_resets')
      .delete()
      .ilike('email', user.email)
      .eq('otp', hashOtp(resetToken))
      .gt('expires_at', new Date().toISOString())
      .select('email')
      .maybeSingle();
    if (consumeError) throw consumeError;
    if (!consumedReset) {
      return res.status(401).json({ success: false, message: 'Invalid or expired reset session. Request a new code.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    const { data: updatedUser, error: updateError } = await supabase
      .from('users')
      .update({ password: hashedPassword, updated_at: new Date().toISOString() })
      .eq('id', user.id)
      .eq('phone', phone)
      .select('id')
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updatedUser) return res.status(401).json({ success: false, message: 'Invalid or expired reset session' });

    res.json({ success: true, message: 'Password reset!' });
  } catch (error) {
    console.error('Reset error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// =============================================
// PRODUCTS
// =============================================
app.get('/api/sitemap.xml', async (req, res) => {
  const staticPages = [
    { path: '/', changefreq: 'daily', priority: '1.0' },
    { path: '/about', changefreq: 'monthly', priority: '0.7' },
    { path: '/contact-policy', changefreq: 'monthly', priority: '0.8' },
    { path: '/privacy-policy', changefreq: 'yearly', priority: '0.4' },
    { path: '/terms-policy', changefreq: 'yearly', priority: '0.4' },
    { path: '/return-refund-policy', changefreq: 'monthly', priority: '0.5' },
    { path: '/shipping-policy', changefreq: 'monthly', priority: '0.5' }
  ];
  const products = [];
  const pageSize = 1000;
  const maxProductCount = 50000 - staticPages.length;

  try {
    for (let offset = 0; offset < maxProductCount; offset += pageSize) {
      const lastIndex = Math.min(offset + pageSize - 1, maxProductCount - 1);
      const { data, error } = await supabase
        .from('products')
        .select('id, updated_at, created_at')
        .eq('is_active', true)
        .order('id', { ascending: true })
        .range(offset, lastIndex);
      if (error) throw error;

      products.push(...(data || []));
      if (!data || data.length < lastIndex - offset + 1) break;
    }

    const xmlEscape = value => String(value).replace(/[&<>"']/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&apos;'
    })[character]);
    const pageUrls = staticPages.map(page =>
      `<url><loc>${xmlEscape(`https://velqra.co${page.path}`)}</loc>` +
      `<changefreq>${page.changefreq}</changefreq><priority>${page.priority}</priority></url>`
    ).join('');
    const productUrls = products.map(product => {
      const productUrl = `https://velqra.co/product/${encodeURIComponent(product.id)}`;
      const updatedAt = product.updated_at || product.created_at;
      const timestamp = updatedAt ? new Date(updatedAt) : null;
      const lastModified = timestamp && Number.isFinite(timestamp.getTime())
        ? `<lastmod>${timestamp.toISOString()}</lastmod>`
        : '';
      return `<url><loc>${xmlEscape(productUrl)}</loc>${lastModified}</url>`;
    }).join('');

    res
      .status(200)
      .type('application/xml')
      .set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
      .send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pageUrls}${productUrls}</urlset>`);
  } catch (error) {
    console.error('Sitemap error:', error);
    res.status(503).type('text/plain').send('Sitemap is temporarily unavailable');
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const { category, search, sort } = req.query;
    let query = supabase.from('products').select('*').eq('is_active', true).limit(200);

    if (category && category !== 'All') query = query.eq('category', category);
    if (search) {
      query = query.or(`name.ilike.%${search}%,category.ilike.%${search}%,description.ilike.%${search}%`);
    }
    if (sort === 'price-low') query = query.order('price', { ascending: true });
    else if (sort === 'price-high') query = query.order('price', { ascending: false });
    else if (sort === 'name') query = query.order('name', { ascending: true });
    else if (sort === 'discount') query = query.order('discount_percent', { ascending: false });
    else query = query.order('created_at', { ascending: false });

    const { data: products, error } = await query;
    if (error) return res.status(500).json({ success: false, message: 'Error fetching' });

    res.json({ success: true, products: products.map(formatProduct) });
  } catch (error) {
    console.error('Products error:', error);
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const { data: product, error } = await supabase.from('products').select('*').eq('id', req.params.id).eq('is_active', true).maybeSingle();
    if (error || !product) return res.status(404).json({ success: false, message: 'Not found' });
    res.json({ success: true, product: formatProduct(product) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.post('/api/admin/products/upload-video', requireAdmin, productVideoUpload.single('video'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'Select a video to upload' });
  }

  try {
    const bucket = 'product-videos';
    const { error: bucketError } = await supabase.storage.getBucket(bucket);
    if (bucketError) {
      const { error: createBucketError } = await supabase.storage.createBucket(bucket, {
        public: true,
        fileSizeLimit: '52428800',
        allowedMimeTypes: [...allowedVideoTypes.keys()]
      });
      if (createBucketError) {
        const { error: verifyBucketError } = await supabase.storage.getBucket(bucket);
        if (verifyBucketError) throw createBucketError;
      }
    }

    const filePath = `${crypto.randomUUID()}${allowedVideoTypes.get(req.file.mimetype)}`;
    const { error: uploadError } = await supabase.storage.from(bucket).upload(filePath, req.file.buffer, {
      cacheControl: '31536000',
      contentType: req.file.mimetype,
      upsert: false
    });
    if (uploadError) throw uploadError;

    const { data } = supabase.storage.from(bucket).getPublicUrl(filePath);
    return res.status(201).json({ success: true, videoUrl: data.publicUrl });
  } catch (error) {
    console.error('Product video upload failed:', error);
    return res.status(500).json({ success: false, message: 'Video upload failed. Please try again.' });
  }
});

app.post('/api/admin/products/upload-image', requireAdmin, productImageUpload.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'Select a product image to upload' });
  }

  try {
    const bucket = 'product-images';
    const { error: bucketError } = await supabase.storage.getBucket(bucket);
    if (bucketError) {
      const { error: createBucketError } = await supabase.storage.createBucket(bucket, {
        public: true,
        fileSizeLimit: '5242880',
        allowedMimeTypes: [...allowedImageTypes.keys()]
      });
      if (createBucketError) {
        const { error: verifyBucketError } = await supabase.storage.getBucket(bucket);
        if (verifyBucketError) throw createBucketError;
      }
    }

    const filePath = `${crypto.randomUUID()}${allowedImageTypes.get(req.file.mimetype)}`;
    const { error: uploadError } = await supabase.storage.from(bucket).upload(filePath, req.file.buffer, {
      cacheControl: '31536000',
      contentType: req.file.mimetype,
      upsert: false
    });
    if (uploadError) throw uploadError;

    const { data } = supabase.storage.from(bucket).getPublicUrl(filePath);
    return res.status(201).json({ success: true, imageUrl: data.publicUrl });
  } catch (error) {
    console.error('Product image upload failed:', error);
    return res.status(500).json({ success: false, message: 'Product image upload failed. Please try again.' });
  }
});

app.post('/api/products/add', requireAdmin, async (req, res) => {
  try {
    const {
      name, originalPrice, discountPercent, category, stock, description, icon,
      imageUrl, images, brand, weight, color, size, material, warranty, tags,
      promoCode, promoDiscount, videoUrl, videoType, attributes
    } = req.body;

    if (!name || !originalPrice || (!imageUrl && !videoUrl)) {
      return res.status(400).json({ success: false, message: 'Name, price, and an image or video are required' });
    }

    const normalizedImageUrl = typeof imageUrl === 'string' ? imageUrl.trim() : '';
    const parsedOriginalPrice = Number(originalPrice);
    const discount = discountPercent === undefined ? 0 : Number(discountPercent);
    const parsedStock = stock === undefined || stock === null || stock === '' ? 10 : Number(stock);
    if (!Number.isFinite(parsedOriginalPrice) || parsedOriginalPrice <= 0 ||
      !Number.isFinite(discount) || discount < 0 || discount > 100 ||
      !Number.isSafeInteger(parsedStock) || parsedStock < 0) {
      return res.status(400).json({
        success: false,
        message: 'Price, discount, or stock value is invalid'
      });
    }

    const normalizedPromoCode = promoCode ? String(promoCode).trim().toUpperCase() : '';
    const normalizedPromoDiscount = parseFloat(promoDiscount) || 0;
    if ((normalizedPromoCode && (normalizedPromoDiscount <= 0 || normalizedPromoDiscount > 100)) ||
      (!normalizedPromoCode && normalizedPromoDiscount > 0)) {
      return res.status(400).json({
        success: false,
        message: 'Promo code and discount must both be provided, with discount between 1 and 100.'
      });
    }

    let finalPrice = parsedOriginalPrice;
    if (discount > 0) finalPrice -= finalPrice * (discount / 100);

    let parsedImages = [];
    if (images) {
      try { parsedImages = typeof images === 'string' ? JSON.parse(images) : images; }
      catch { parsedImages = images.split(',').map(i => i.trim()); }
    }
    if (normalizedImageUrl && parsedImages.length === 0) parsedImages = [normalizedImageUrl];

    let parsedTags = [];
    if (tags) {
      try { parsedTags = typeof tags === 'string' ? JSON.parse(tags) : tags; }
      catch { parsedTags = tags.split(',').map(t => t.trim()); }
    }

    const productData = {
      name: name.trim(), original_price: parsedOriginalPrice,
      price: Math.round(finalPrice), discount_percent: discount,
      category: category || 'Face Wash', stock: parsedStock,
      description: description || '', icon: icon || '📦',
      image: normalizedImageUrl, image_url: normalizedImageUrl, images: parsedImages,
      brand: brand || '', weight: weight || null, color: color || '',
      size: size || '', material: material || '', warranty: warranty || '',
      tags: parsedTags, promo_code: normalizedPromoCode,
      promo_discount: normalizedPromoDiscount, is_active: true,
      rating: 0, reviews_count: 0, popularity: 0,
      video_url: videoUrl || null, video_type: videoType || 'youtube',
      attributes: attributes || {}
    };

    const { data: product, error } = await supabase.from('products').insert(productData).select().single();
    if (error) {
      console.error('Add product insert failed:', error);
      const schemaIsOutdated = error.code === 'PGRST204' || error.code === '42703' ||
        /schema cache|column .* does not exist/i.test(error.message || '');
      return res.status(500).json({
        success: false,
        message: schemaIsOutdated
          ? 'Product database schema is outdated. Run the latest Supabase schema and retry.'
          : 'Failed to add product'
      });
    }

    res.status(201).json({ success: true, message: 'Product added', product: formatProduct(product) });
  } catch (error) {
    console.error('Add product error:', error);
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.put('/api/products/update/:id', requireAdmin, async (req, res) => {
  try {
    const updates = req.body;
    const { data: current } = await supabase.from('products').select('*').eq('id', req.params.id).single();
    if (!current) return res.status(404).json({ success: false, message: 'Not found' });

    const updateData = {};
    if (updates.name) updateData.name = updates.name.trim();
    if (updates.originalPrice) {
      updateData.original_price = parseFloat(updates.originalPrice);
      const disc = updates.discountPercent !== undefined ? parseFloat(updates.discountPercent) : current.discount_percent;
      updateData.price = Math.round(updateData.original_price - (updateData.original_price * (disc / 100)));
    }
    if (updates.discountPercent !== undefined) {
      updateData.discount_percent = parseFloat(updates.discountPercent);
      const orig = updateData.original_price || current.original_price;
      updateData.price = Math.round(orig - (orig * (updateData.discount_percent / 100)));
    }
    if (updates.category) updateData.category = updates.category.trim();
    if (updates.stock !== undefined) {
      const stock = updates.stock === null || updates.stock === ''
        ? NaN
        : Number(updates.stock);
      if (!Number.isSafeInteger(stock) || stock < 0) {
        return res.status(400).json({
          success: false,
          message: 'Stock must be a non-negative whole number'
        });
      }
      updateData.stock = stock;
    }
    if (updates.description !== undefined) updateData.description = updates.description;
    if (updates.icon) updateData.icon = updates.icon;
    if (updates.imageUrl !== undefined) {
      updateData.image = updates.imageUrl.trim();
      updateData.image_url = updates.imageUrl.trim();
    }
    if (updates.images !== undefined) {
      try { updateData.images = typeof updates.images === 'string' ? JSON.parse(updates.images) : updates.images; }
      catch { updateData.images = updates.images.split(',').map(i => i.trim()); }
    }
    if (updates.brand !== undefined) updateData.brand = updates.brand.trim();
    if (updates.tags !== undefined) {
      try { updateData.tags = typeof updates.tags === 'string' ? JSON.parse(updates.tags) : updates.tags; }
      catch { updateData.tags = updates.tags.split(',').map(t => t.trim()); }
    }
    if (updates.videoUrl !== undefined) updateData.video_url = updates.videoUrl || null;
    if (updates.videoType !== undefined) updateData.video_type = updates.videoType || 'youtube';
    if (updates.promoCode !== undefined) updateData.promo_code = String(updates.promoCode).trim().toUpperCase();
    if (updates.promoDiscount !== undefined) updateData.promo_discount = Math.min(100, Math.max(0, parseFloat(updates.promoDiscount) || 0));
    if (updates.attributes !== undefined) updateData.attributes = updates.attributes;

    const { data: product, error } = await supabase.from('products').update(updateData).eq('id', req.params.id).select().single();
    if (error) {
      console.error('Product update failed:', error);
      if (error.code === '23514' &&
          error.message?.includes('Stock cannot be lower than quantities held')) {
        return res.status(409).json({
          success: false,
          message: 'Stock cannot be lower than quantities held for pending online orders'
        });
      }
      const schemaIsOutdated = error.code === 'PGRST204' || error.code === '42703' ||
        /schema cache|column .* does not exist/i.test(error.message || '');
      return res.status(500).json({
        success: false,
        message: schemaIsOutdated
          ? 'Product database schema is outdated. Run the latest Supabase schema and retry.'
          : 'Error updating'
      });
    }

    res.json({ success: true, message: 'Updated', product: formatProduct(product) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.delete('/api/products/delete/:id', requireAdmin, async (req, res) => {
  try {
    const { error } = await supabase.from('products').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ success: false, message: 'Error deleting' });
    res.json({ success: true, message: 'Deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

// =============================================
// PRODUCT REVIEWS
// =============================================
const findDeliveredOrderForReview = async (userId, productId) => {
  const { data: orders, error } = await supabase.from('orders')
    .select('id, status, status_history, items')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) throw error;

  return (orders || []).find(order => {
    const wasDelivered = order.status === 'Delivered' ||
      (Array.isArray(order.status_history) &&
        order.status_history.some(entry => entry?.status === 'Delivered'));
    const containsProduct = Array.isArray(order.items) &&
      order.items.some(item => String(
        item.product_id || item.productId || item._id || item.id || ''
      ) === String(productId));
    return wasDelivered && containsProduct;
  }) || null;
};

const discardReviewImage = (file) => {
  if (file?.path) {
    fs.unlink(file.path, error => {
      if (error && error.code !== 'ENOENT') console.error('Review photo cleanup failed:', error);
    });
  }
};
const isMissingReviewPhotoSchema = (error) =>
  ['PGRST204', '42703'].includes(error?.code) &&
  /image_url|image_path/i.test(error?.message || '');
const reviewPhotoMigrationMessage =
  'Review photo database migration is missing. Apply 20261115000000_add_product_review_photos.sql in Supabase.';
const productReviewPageCache = new Map();
const PRODUCT_REVIEW_CACHE_TTL_MS = 30000;

const invalidateProductReviewCache = (productId) => {
  const keyPrefix = `${productId}:`;
  for (const key of productReviewPageCache.keys()) {
    if (key.startsWith(keyPrefix)) productReviewPageCache.delete(key);
  }
};

app.get('/api/products/:id/reviews/eligibility', requireAuth, async (req, res) => {
  try {
    const { data: product, error: productError } = await supabase.from('products')
      .select('id').eq('id', req.params.id).maybeSingle();
    if (productError) throw productError;
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });

    const [{ data: existingReview, error: reviewError }, deliveredOrder] = await Promise.all([
      supabase.from('product_reviews')
        .select('id').eq('product_id', req.params.id).eq('user_id', req.userId).limit(1).maybeSingle(),
      findDeliveredOrderForReview(req.userId, req.params.id)
    ]);
    if (reviewError) throw reviewError;

    res.json({
      success: true,
      canReview: Boolean(deliveredOrder && !existingReview),
      alreadyReviewed: Boolean(existingReview)
    });
  } catch (error) {
    console.error('Review eligibility check failed:', error);
    res.status(500).json({ success: false, message: 'Could not verify review eligibility' });
  }
});

app.post('/api/products/:id/reviews', requireAuth, uploadReviewImage.single('image'), async (req, res) => {
  let reviewSaved = false;
  try {
    const productId = req.params.id;
    const userId = req.userId;
    const { rating, reviewText } = req.body;
    const parsedRating = Number(rating);
    const cleanReviewText = typeof reviewText === 'string' ? reviewText.trim() : '';

    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      discardReviewImage(req.file);
      return res.status(400).json({ success: false, message: 'Rating 1-5 required' });
    }
    if (cleanReviewText.length > 2000) {
      discardReviewImage(req.file);
      return res.status(400).json({ success: false, message: 'Review must be 2000 characters or fewer' });
    }

    const { data: product } = await supabase.from('products').select('id').eq('id', productId).single();
    if (!product) {
      discardReviewImage(req.file);
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const { data: user } = await supabase.from('users').select('name, email').eq('id', userId).single();
    if (!user) {
      discardReviewImage(req.file);
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const { data: existingReview, error: existingReviewError } = await supabase.from('product_reviews')
      .select('id').eq('product_id', productId).eq('user_id', userId).limit(1).maybeSingle();
    if (existingReviewError) throw existingReviewError;
    if (existingReview) {
      discardReviewImage(req.file);
      return res.status(409).json({ success: false, message: 'You have already reviewed this product' });
    }

    const deliveredOrder = await findDeliveredOrderForReview(userId, productId);
    if (!deliveredOrder) {
      discardReviewImage(req.file);
      return res.status(403).json({ success: false, message: 'You can review this product after it is delivered' });
    }

    const imagePath = req.file ? `/uploads/reviews/${req.file.filename}` : null;
    const { data: review, error: reviewError } = await supabase.from('product_reviews').insert({
      product_id: productId, user_id: userId,
      user_name: user.name || 'User', user_email: user.email,
      order_id: deliveredOrder.id, rating: parsedRating,
      review_text: cleanReviewText,
      image_url: imagePath, image_path: imagePath,
      is_verified_purchase: true, created_at: new Date().toISOString()
    }).select('id, product_id, user_id, user_name, rating, review_text, image_url, is_verified_purchase, created_at').single();

    if (reviewError) {
      discardReviewImage(req.file);
      console.error('Review insert error:', reviewError);
      return res.status(500).json({
        success: false,
        message: isMissingReviewPhotoSchema(reviewError)
          ? reviewPhotoMigrationMessage
          : 'Failed to save review'
      });
    }
    reviewSaved = true;
    invalidateProductReviewCache(productId);

    const { data: agg, error: aggregateError } = await supabase.from('product_reviews')
      .select('rating').eq('product_id', productId);
    if (aggregateError) {
      console.error('Review aggregate refresh failed:', aggregateError);
      return res.status(201).json({
        success: true, message: 'Review saved; product rating could not be refreshed',
        review, rating: null, reviewsCount: null
      });
    }

    const avgRating = agg.length
      ? Math.round((agg.reduce((sum, item) => sum + Number(item.rating), 0) / agg.length) * 10) / 10
      : 0;
    const { error: productUpdateError } = await supabase.from('products').update({
      rating: avgRating,
      reviews_count: agg.length
    }).eq('id', productId);
    if (productUpdateError) {
      console.error('Product review summary update failed:', productUpdateError);
      return res.status(201).json({
        success: true, message: 'Review saved; product rating could not be refreshed',
        review, rating: null, reviewsCount: null
      });
    }

    res.status(201).json({
      success: true, message: 'Review added', review,
      rating: avgRating, reviewsCount: agg.length
    });
  } catch (error) {
    if (!reviewSaved) discardReviewImage(req.file);
    console.error('Review error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/products/:id/reviews', async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit);
    const requestedOffset = Number(req.query.offset);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 20)
      : 10;
    const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
      ? Math.min(requestedOffset, 1000000)
      : 0;
    const cacheKey = `${req.params.id}:${limit}:${offset}`;
    const cachedPage = productReviewPageCache.get(cacheKey);
    if (cachedPage && cachedPage.expiresAt > Date.now()) {
      return res.json(cachedPage.body);
    }
    if (cachedPage) productReviewPageCache.delete(cacheKey);

    const { data: page, error } = await supabase.from('product_reviews')
      .select('id, product_id, user_name, rating, review_text, image_url, is_verified_purchase, created_at')
      .eq('product_id', req.params.id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + limit);

    if (error) {
      console.error('Reviews fetch failed:', error);
      return res.status(500).json({
        success: false,
        message: isMissingReviewPhotoSchema(error)
          ? reviewPhotoMigrationMessage
          : 'Could not load reviews'
      });
    }
    const hasMore = (page || []).length > limit;
    const reviews = (page || []).slice(0, limit);

    const body = {
      success: true,
      reviews: (reviews || []).map(review => ({ ...review, imageUrl: review.image_url || null })),
      limit,
      offset,
      hasMore
    };
    if (productReviewPageCache.size >= 500) {
      const oldestKey = productReviewPageCache.keys().next().value;
      if (oldestKey) productReviewPageCache.delete(oldestKey);
    }
    productReviewPageCache.set(cacheKey, {
      body,
      expiresAt: Date.now() + PRODUCT_REVIEW_CACHE_TTL_MS
    });
    res.json(body);
  } catch (error) {
    console.error('Reviews fetch failed:', error);
    res.status(500).json({ success: false, message: 'Error' });
  }
});

// =============================================
// BANK DETAILS (Refund ke liye — COD returns)
// =============================================
app.get('/api/bank-details', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('bank_details')
      .select('*')
      .eq('user_id', req.userId)
      .maybeSingle();

    if (error) return res.status(500).json({ success: false, message: 'Error fetching bank details' });
    res.json({ success: true, bankDetails: formatBankDetails(data) });
  } catch (error) {
    console.error('Get bank details error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/bank-details', requireAuth, async (req, res) => {
  try {
    const { accountHolderName, accountNumber, ifscCode, bankName, upiId } = req.body;

    if (!accountHolderName || !accountNumber || !ifscCode || !bankName) {
      return res.status(400).json({
        success: false,
        message: 'Account holder name, account number, IFSC, and bank name are required'
      });
    }

    if (!/^[A-Za-z\s.]{3,}$/.test(String(accountHolderName).trim())) {
      return res.status(400).json({ success: false, message: 'Invalid account holder name' });
    }
    if (!/^\d{9,18}$/.test(String(accountNumber).replace(/\s/g, ''))) {
      return res.status(400).json({ success: false, message: 'Account number must be 9-18 digits' });
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(String(ifscCode).trim().toUpperCase())) {
      return res.status(400).json({ success: false, message: 'Invalid IFSC code (e.g., SBIN0001234)' });
    }
    if (upiId && !/^[\w.\-]{2,}@[A-Za-z]{2,}$/.test(String(upiId).trim())) {
      return res.status(400).json({ success: false, message: 'Invalid UPI ID' });
    }

    const payload = {
      user_id: req.userId,
      account_holder_name: String(accountHolderName).trim(),
      account_number: String(accountNumber).replace(/\s/g, ''),
      ifsc_code: String(ifscCode).trim().toUpperCase(),
      bank_name: String(bankName).trim(),
      upi_id: upiId ? String(upiId).trim() : null,
      updated_at: new Date().toISOString()
    };

    const { data, error } = await supabase
      .from('bank_details')
      .upsert(payload, { onConflict: 'user_id' })
      .select()
      .single();

    if (error) {
      console.error('Bank details upsert error:', error);
      return res.status(500).json({ success: false, message: 'Failed to save bank details' });
    }

    res.json({
      success: true,
      message: 'Bank details saved successfully',
      bankDetails: formatBankDetails(data)
    });
  } catch (error) {
    console.error('Save bank details error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// =============================================
// CART
// =============================================
app.get('/api/cart', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    let { data: cart, error } = await supabase.from('carts').select('*').eq('user_id', decoded.userId).single();
    if (error && error.code === 'PGRST116') {
      const { data: newCart } = await supabase.from('carts').insert({
        user_id: decoded.userId, items: [], total_items: 0, total_price: 0, total_savings: 0
      }).select().single();
      cart = newCart;
    } else if (error) return res.status(500).json({ success: false, message: 'Error' });
    res.json({ success: true, cart: formatCart(cart) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.post('/api/cart/add', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    const userId = decoded.userId;
    const { data: cartUser, error: cartUserError } = await supabase
      .from('users')
      .select('id')
      .eq('id', userId)
      .maybeSingle();
    if (cartUserError) throw cartUserError;
    if (!cartUser) {
      return res.status(403).json({
        success: false,
        message: 'Please sign in with a customer account to use the cart'
      });
    }

    const { productId, selectedAttributes = {}, promoCode: requestedPromoCode = '' } = req.body;
    const quantity = Number(req.body.qty ?? 1);
    if (!productId || !Number.isSafeInteger(quantity) || quantity < 1) {
      return res.status(400).json({ success: false, message: 'Valid product ID and quantity required' });
    }
    if (!selectedAttributes || typeof selectedAttributes !== 'object' || Array.isArray(selectedAttributes)) {
      return res.status(400).json({ success: false, message: 'Invalid product options' });
    }

    const { data: product, error: productError } = await supabase
      .from('products')
      .select('*')
      .eq('id', productId)
      .maybeSingle();
    if (productError) throw productError;
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    if (product.stock <= 0) return res.status(400).json({ success: false, message: 'Out of stock' });
    const promoCode = String(requestedPromoCode || '').trim().toUpperCase();
    if (promoCode && (promoCode !== String(product.promo_code || '').trim().toUpperCase() ||
      Number(product.promo_discount) <= 0)) {
      return res.status(400).json({ success: false, message: 'Promotion is no longer valid' });
    }
    const availableAttributes = product.attributes && typeof product.attributes === 'object'
      ? product.attributes : {};
    for (const [key, values] of Object.entries(availableAttributes)) {
      if (Array.isArray(values) && values.length > 0 &&
        (!values.includes(selectedAttributes[key]))) {
        return res.status(400).json({ success: false, message: `Select a valid ${key} option` });
      }
    }
    for (const [key, value] of Object.entries(selectedAttributes)) {
      if (!Array.isArray(availableAttributes[key]) || !availableAttributes[key].includes(value)) {
        return res.status(400).json({ success: false, message: 'Invalid product options' });
      }
    }
    const normalizedAttributes = normalizeCartAttributes(selectedAttributes);

    const { data: cart, error: cartError } = await supabase
      .from('carts')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (cartError) throw cartError;
    let items = cart?.items || [];

    const newItem = {
      product_id: product.id, name: product.name,
      price: promoCode
        ? Math.round(Number(product.price) * (1 - Number(product.promo_discount) / 100))
        : Number(product.price),
      original_price: product.original_price, discount_percent: product.discount_percent || 0,
      qty: quantity, image: product.image || '', image_url: product.image_url || '',
      stock: product.stock, category: product.category,
      selected_attributes: normalizedAttributes,
      promo_applied: Boolean(promoCode),
      promo_code: promoCode
    };
    const existingIdx = items.findIndex(item => getCartLineKey(item) === getCartLineKey(newItem));
    const totalProductQty = items
      .filter(item => String(item.product_id || item.productId || item._id) === String(product.id))
      .reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
    if (totalProductQty + quantity > Number(product.stock)) {
      return res.status(400).json({ success: false, message: 'Not enough stock' });
    }

    if (existingIdx > -1) {
      items[existingIdx] = { ...newItem, qty: (Number(items[existingIdx].qty) || 0) + quantity };
    } else {
      items.push(newItem);
    }

    const totalItems = items.reduce((s, i) => s + i.qty, 0);
    const totalPrice = items.reduce((s, i) => s + (i.price * i.qty), 0);
    const totalSavings = items.reduce((s, i) => s + ((i.original_price - i.price) * i.qty), 0);

    const cartData = {
      user_id: userId, items, total_items: totalItems, total_price: totalPrice,
      total_savings: totalSavings, updated_at: new Date().toISOString()
    };
    const { data: updated, error: saveError } = cart
      ? await supabase.from('carts').update(cartData).eq('user_id', userId).select().single()
      : await supabase.from('carts').insert(cartData).select().single();
    if (saveError) throw saveError;

    res.json({ success: true, message: 'Added to cart', cart: formatCart(updated) });
  } catch (error) {
    console.error('Add to cart failed:', {
      code: error.code,
      message: error.message
    });
    const status = error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError'
      ? 401
      : error.code === '23503'
        ? 409
        : 500;
    res.status(status).json({
      success: false,
      message: status === 401
        ? 'Session expired. Please log in again.'
        : error.code === '23503'
          ? 'Cart user relationship is not configured correctly. Apply the latest Supabase migration.'
          : 'Could not add product to cart'
    });
  }
});

app.put('/api/cart/update/:productId', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    const { productId } = req.params;
    const { qty, selectedAttributes = {}, promoCode: requestedPromoCode = '' } = req.body;
    if (!Number.isSafeInteger(Number(qty)) || Number(qty) < 0) {
      return res.status(400).json({ success: false, message: 'Valid qty required' });
    }
    const quantity = Number(qty);
    if (!selectedAttributes || typeof selectedAttributes !== 'object' || Array.isArray(selectedAttributes)) {
      return res.status(400).json({ success: false, message: 'Invalid product options' });
    }
    const promoCode = String(requestedPromoCode || '').trim().toUpperCase();

    const { data: cart } = await supabase.from('carts').select('*').eq('user_id', decoded.userId).single();
    if (!cart) return res.status(404).json({ success: false, message: 'Cart not found' });

    let items = cart.items || [];
    const normalizedAttributes = normalizeCartAttributes(selectedAttributes);
    const idx = items.findIndex(item => getCartLineKey({
      ...item,
      selected_attributes: normalizeCartAttributes(item.selected_attributes || {})
    }) === getCartLineKey({
      product_id: productId,
      selected_attributes: normalizedAttributes,
      promo_code: promoCode
    }));
    if (idx === -1) return res.status(404).json({ success: false, message: 'Item not found' });

    if (quantity === 0) items.splice(idx, 1);
    else {
      const { data: product, error: productError } = await supabase.from('products').select('stock').eq('id', productId).single();
      if (productError) throw productError;
      if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
      const otherProductQty = items
        .filter((item, index) => index !== idx &&
          String(item.product_id || item.productId || item._id) === String(productId))
        .reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
      if (quantity > (Number(items[idx].qty) || 0) &&
        otherProductQty + quantity > Number(product.stock)) {
        return res.status(400).json({ success: false, message: 'Not enough stock' });
      }
      items[idx].qty = quantity;
    }

    const totalItems = items.reduce((s, i) => s + i.qty, 0);
    const totalPrice = items.reduce((s, i) => s + (i.price * i.qty), 0);
    const totalSavings = items.reduce((s, i) => s + ((i.original_price - i.price) * i.qty), 0);

    const { data: updated, error: updateError } = await supabase.from('carts').update({
      items, total_items: totalItems, total_price: totalPrice,
      total_savings: totalSavings, updated_at: new Date().toISOString()
    }).eq('user_id', decoded.userId).select().single();
    if (updateError) throw updateError;

    res.json({ success: true, cart: formatCart(updated) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.delete('/api/cart/remove/:productId', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    const { productId } = req.params;
    const { selectedAttributes = {}, promoCode: requestedPromoCode = '' } = req.body;
    if (!selectedAttributes || typeof selectedAttributes !== 'object' || Array.isArray(selectedAttributes)) {
      return res.status(400).json({ success: false, message: 'Invalid product options' });
    }
    const promoCode = String(requestedPromoCode || '').trim().toUpperCase();

    const { data: cart } = await supabase.from('carts').select('*').eq('user_id', decoded.userId).single();
    if (!cart) return res.status(404).json({ success: false, message: 'Cart not found' });

    let items = (cart.items || []).filter(item =>
      !(item.product_id === productId &&
        JSON.stringify(item.selected_attributes || {}) === JSON.stringify(selectedAttributes) &&
        String(item.promo_code || '').toUpperCase() === promoCode)
    );

    const totalItems = items.reduce((s, i) => s + i.qty, 0);
    const totalPrice = items.reduce((s, i) => s + (i.price * i.qty), 0);
    const totalSavings = items.reduce((s, i) => s + ((i.original_price - i.price) * i.qty), 0);

    const { data: updated } = await supabase.from('carts').update({
      items, total_items: totalItems, total_price: totalPrice,
      total_savings: totalSavings, updated_at: new Date().toISOString()
    }).eq('user_id', decoded.userId).select().single();

    res.json({ success: true, cart: formatCart(updated) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.delete('/api/cart/clear', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    await supabase.from('carts').update({
      items: [], total_items: 0, total_price: 0, total_savings: 0,
      updated_at: new Date().toISOString()
    }).eq('user_id', decoded.userId);
    res.json({ success: true, message: 'Cart cleared' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.post('/api/cart/sync', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    const { items } = req.body;
    if (!items || !Array.isArray(items)) return res.status(400).json({ success: false, message: 'Invalid items' });

    const processedItems = [];
    const requestedQuantities = new Map();
    for (const item of items) {
      const { data: product, error: productError } = await supabase.from('products').select('*').eq('id', item._id).single();
      if (productError && productError.code !== 'PGRST116') throw productError;
      if (!product) continue;
      const requestedQty = Number(item.qty);
      if (!Number.isSafeInteger(requestedQty) || requestedQty < 1) {
        return res.status(400).json({ success: false, message: 'Invalid cart quantity' });
      }
      const alreadyAdded = requestedQuantities.get(String(product.id)) || 0;
      const qty = Math.min(requestedQty, Math.max(0, Number(product.stock) - alreadyAdded));
      if (qty <= 0) continue;
      if (!item.selectedAttributes || typeof item.selectedAttributes !== 'object' || Array.isArray(item.selectedAttributes)) {
        return res.status(400).json({ success: false, message: 'Invalid product options' });
      }
      const selectedAttributes = normalizeCartAttributes(item.selectedAttributes);
      const availableAttributes = product.attributes && typeof product.attributes === 'object'
        ? product.attributes : {};
      for (const [key, values] of Object.entries(availableAttributes)) {
        if (Array.isArray(values) && values.length > 0 && !values.includes(selectedAttributes[key])) {
          return res.status(400).json({ success: false, message: `Select a valid ${key} option` });
        }
      }
      for (const [key, value] of Object.entries(selectedAttributes)) {
        if (!Array.isArray(availableAttributes[key]) || !availableAttributes[key].includes(value)) {
          return res.status(400).json({ success: false, message: 'Invalid product options' });
        }
      }
      const promoCode = String(item.promoCode || '').trim().toUpperCase();
      if (promoCode && (promoCode !== String(product.promo_code || '').trim().toUpperCase() ||
        Number(product.promo_discount) <= 0)) {
        return res.status(400).json({ success: false, message: 'Promotion is no longer valid' });
      }
      processedItems.push({
        product_id: product.id, name: product.name,
        price: promoCode
          ? Math.round(Number(product.price) * (1 - Number(product.promo_discount) / 100))
          : Number(product.price),
        original_price: product.original_price, discount_percent: product.discount_percent || 0,
        qty, image: product.image || '', image_url: product.image_url || '',
        stock: product.stock, category: product.category,
        selected_attributes: selectedAttributes,
        promo_applied: Boolean(promoCode),
        promo_code: promoCode
      });
      requestedQuantities.set(String(product.id), alreadyAdded + qty);
    }

    const totalItems = processedItems.reduce((s, i) => s + i.qty, 0);
    const totalPrice = processedItems.reduce((s, i) => s + (i.price * i.qty), 0);
    const totalSavings = processedItems.reduce((s, i) => s + ((i.original_price - i.price) * i.qty), 0);

    const { data: cart } = await supabase.from('carts').upsert({
      user_id: decoded.userId, items: processedItems,
      total_items: totalItems, total_price: totalPrice,
      total_savings: totalSavings, updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' }).select().single();

    res.json({ success: true, message: 'Cart synced', cart: formatCart(cart) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

// =============================================
// POSTAL CODE AND SAVED ADDRESS LOOKUPS
// =============================================
app.get('/api/location/pincode/:pincode', postalCodeLookupRateLimit, noStore, async (req, res) => {
  const pincode = String(req.params.pincode || '').trim();
  if (!/^\d{6}$/.test(pincode)) {
    return res.status(400).json({ success: false, message: 'Enter a valid 6-digit Indian PIN code' });
  }

  try {
    const response = await axios.get(
      `https://api.postalpincode.in/pincode/${encodeURIComponent(pincode)}`,
      { timeout: 5000 }
    );
    const result = Array.isArray(response.data) ? response.data[0] : null;
    const postOffice = result?.Status === 'Success' && Array.isArray(result.PostOffice)
      ? result.PostOffice.find(office => office.DeliveryStatus === 'Delivery') || result.PostOffice[0]
      : null;
    if (!postOffice) {
      return res.status(404).json({ success: false, message: 'PIN code was not found' });
    }

    res.json({
      success: true,
      location: {
        city: [postOffice.Block, postOffice.District, postOffice.Name]
          .find(value => typeof value === 'string' && value.trim() && !/^n\/?a$/i.test(value.trim())) || '',
        district: postOffice.District || '',
        state: postOffice.State || '',
        country: 'India',
        countryCode: 'IN'
      }
    });
  } catch (error) {
    console.error('PIN code lookup failed:', error.message);
    res.status(502).json({ success: false, message: 'PIN code lookup is temporarily unavailable' });
  }
});

// ORDER OTP — SMS only
// =============================================
app.post('/api/orders/saved-address', requireAuth, savedAddressLookupRateLimit, noStore, async (req, res) => {
  try {
    const phone = normalizeInternationalPhone(req.body?.phone);
    const pincode = String(req.body?.pincode || '').trim();
    const countryCode = String(req.body?.countryCode || '').trim().toUpperCase();
    if (!phone || !/^[A-Za-z0-9][A-Za-z0-9 -]{1,10}[A-Za-z0-9]$/.test(pincode) ||
        !/^[A-Z]{2}$/.test(countryCode)) {
      return res.status(400).json({ success: false, message: 'A valid phone, postal code, and country are required' });
    }

    const { data, error } = await supabase.from('orders')
      .select('delivery')
      .eq('user_id', req.userId)
      .eq('delivery->>phone', phone)
      .eq('delivery->>pincode', pincode)
      .eq('delivery->>countryCode', countryCode)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;

    const delivery = data?.delivery;
    res.json({
      success: true,
      delivery: delivery ? {
        fullName: delivery.fullName || '',
        address: delivery.address || '',
        landmark: delivery.landmark || '',
        city: delivery.city || '',
        district: delivery.district || '',
        state: delivery.state || ''
      } : null
    });
  } catch (error) {
    console.error('Saved address lookup failed:', error);
    res.status(500).json({ success: false, message: 'Could not look up a saved address' });
  }
});

app.post('/api/orders/send-otp', optionalAuth, otpRequestRateLimit, otpTargetRequestRateLimit, noStore, async (req, res) => {
  try {
    const userId = req.userId;
    const indianPhone = normalizeIndianPhone(req.body?.phone);
    if (!indianPhone) {
      return res.status(400).json({ success: false, message: 'A valid Indian mobile number is required for COD verification' });
    }
    const phone = `+91${indianPhone}`;
    let user = null;
    if (userId) {
      const { data, error: userError } = await supabase.from('users')
        .select('id, email, name').eq('id', userId).maybeSingle();
      if (userError) throw userError;
      if (!data) return res.status(404).json({ success: false, message: 'User not found' });
      user = data;
    } else {
      const { error: cleanupError } = await supabase.from('guest_order_otps')
        .delete().lt('expires_at', new Date().toISOString());
      if (cleanupError) throw cleanupError;
    }
    const otp = smsTestMode ? String(crypto.randomInt(100000, 1000000)) : '';
    const smsResult = await requestMobileOtp(indianPhone, 'order-confirmation', otp);
    if (!smsResult.sent && smsResult.reason !== 'test_mode_skip') {
      return res.status(502).json({ success: false, message: 'Could not send order verification code. Please try again later.' });
    }

    const otpData = {
      phone,
      otp: smsResult.reason === 'test_mode_skip' ? hashOtp(otp) : smsResult.otpId,
      expires_at: smsResult.expiresAt,
      created_at: new Date().toISOString()
    };
    const challengeId = userId ? '' : crypto.randomUUID();
    const { error: insertError } = userId
      ? await supabase.from('order_otps').upsert({
          ...otpData,
          user_id: userId,
          email: user.email || ''
        }, { onConflict: 'user_id' })
      : await supabase.from('guest_order_otps').insert({
          ...otpData,
          id: challengeId
        });
    if (insertError) return res.status(500).json({ success: false, message: 'Failed to generate' });

    const response = {
      success: true, message: 'OTP sent to your mobile',
      phone, expiresAt: smsResult.expiresAt
    };
    if (!userId) response.challengeId = challengeId;
    if (smsTestMode) {
      response.otp = otp;
      response.devNote = 'SMS skipped (test mode). OTP shown for testing.';
    }
    res.json(response);
  } catch (error) {
    console.error('Order OTP error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/orders/verify-otp', optionalAuth, otpVerifyRateLimit, otpTargetVerifyRateLimit, noStore, async (req, res) => {
  try {
    const userId = req.userId;
    const { otp, challengeId } = req.body;
    if (!/^\d{6}$/.test(String(otp || ''))) {
      return res.status(400).json({ success: false, message: 'A 6-digit OTP is required' });
    }
    const guestPhone = normalizeIndianPhone(req.body?.phone);
    if (!userId && (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(challengeId || '')) ||
        !guestPhone)) {
      return res.status(400).json({ success: false, message: 'Request a valid guest order OTP first' });
    }
    let otpQuery = userId
      ? supabase.from('order_otps').select('*').eq('user_id', userId)
      : supabase.from('guest_order_otps').select('*')
        .eq('id', String(challengeId || ''))
        .eq('phone', `+91${guestPhone}`);
    const { data: otpData, error } = await otpQuery.maybeSingle();

    if (error || !otpData) return res.status(400).json({ success: false, message: 'No OTP. Request new.' });
    if (new Date() > new Date(otpData.expires_at)) {
      if (userId) {
        await supabase.from('order_otps').delete().eq('user_id', userId);
      } else {
        await supabase.from('guest_order_otps').delete().eq('id', otpData.id);
      }
      return res.status(400).json({ success: false, message: 'OTP expired' });
    }
    const otpVerification = await verifyStoredOtp(otpData.otp, String(otp).trim());
    if (otpVerification.unavailable) {
      return res.status(502).json({ success: false, message: 'Mobile verification is temporarily unavailable' });
    }
    if (otpVerification.rateLimited) {
      return res.status(429).json({ success: false, message: 'Too many verification attempts. Request a new code.' });
    }
    if (!otpVerification.verified) {
      return res.status(400).json({ success: false, message: 'Invalid OTP' });
    }

    const { data: consumedOtp, error: consumeError } = userId
      ? await supabase.from('order_otps').delete().eq('user_id', userId)
        .eq('otp', otpData.otp).select('user_id').maybeSingle()
      : await supabase.from('guest_order_otps').delete().eq('id', otpData.id)
        .eq('otp', otpData.otp).select('id').maybeSingle();
    if (consumeError) throw consumeError;
    if (!consumedOtp) {
      return res.status(409).json({ success: false, message: 'OTP already used. Request a new one.' });
    }

    const indianPhone = normalizeIndianPhone(otpData.phone);
    if (!indianPhone) {
      return res.status(400).json({ success: false, message: 'Invalid OTP phone number. Request a new code.' });
    }
    const confirmationPhone = `+91${indianPhone}`;
    const confirmationTokenId = crypto.randomUUID();
    const confirmationExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const { error: confirmationTokenError } = await supabase
      .from('order_confirmation_tokens').insert({
        id: confirmationTokenId,
        user_id: userId,
        phone: confirmationPhone,
        expires_at: confirmationExpiresAt
      });
    if (confirmationTokenError) throw confirmationTokenError;

    const orderConfirmToken = jwt.sign(
      userId
        ? { userId, purpose: 'order-confirmation', jti: confirmationTokenId, phone: confirmationPhone }
        : { purpose: 'guest-order-confirmation', jti: confirmationTokenId, phone: confirmationPhone },
      jwtSecret, { expiresIn: '10m' }
    );

    res.json({
      success: true,
      message: 'OTP verified',
      orderConfirmToken,
      phone: confirmationPhone
    });
  } catch (error) {
    console.error('Order verify error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// =============================================
// PAYU PAYMENT ROUTES
// =============================================

/**
 * POST /api/payment/payu/initiate
 * Auth: User session or guest order token
 * Body: { orderId }
 * Returns: { success, paymentUrl, params }
 */
app.post('/api/payment/payu/initiate', optionalAuth, noStore, async (req, res) => {
  try {
    if (!payuKey || !payuSalt) {
      return res.status(500).json({ success: false, message: 'PayU not configured on server' });
    }

    const { orderId } = req.body;

    if (!orderId) {
      return res.status(400).json({ success: false, message: 'Missing required fields' });
    }

    // Order verify — user ka hai ya nahi
    const { data: order, error: orderErr } = await supabase
      .from('orders').select('*').eq('id', orderId).single();

    if (orderErr || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    const authorized = Boolean(req.userId && order.user_id === req.userId) ||
      hasGuestOrderAccess(req, order);
    if (!authorized) {
      return res.status(403).json({ success: false, message: 'Not your order' });
    }
    if (order.payment_method !== 'online') {
      return res.status(400).json({ success: false, message: 'Order is not online payment' });
    }
    if (!['Payment Verification Pending', 'Payment Failed'].includes(order.status)) {
      return res.status(400).json({ success: false, message: 'This order cannot start a payment' });
    }

    const txnid = `TXN${Date.now()}${crypto.randomBytes(8).toString('hex')}`;
    const amountStr = Number(order.total).toFixed(2);
    const delivery = order.delivery || {};
    const productinfo = (order.items || []).map(item => item.name).join(', ').slice(0, 100) || 'AteliMarket Order';
    const firstname = String(delivery.fullName || order.user_name || 'Customer').slice(0, 60);
    const emailStr = String(order.user_email || delivery.email || '').trim().slice(0, 60);
    const phoneStr = String(delivery.phone || '').replace(/\D/g, '');
    if (!Number.isFinite(Number(order.total)) || Number(order.total) <= 0 ||
      !emailStr || !/^\d{7,15}$/.test(phoneStr)) {
      return res.status(400).json({ success: false, message: 'Order contact or total is invalid' });
    }

    const hash = createPayuRequestHash({
      key: payuKey,
      txnid,
      amount: amountStr,
      productinfo,
      firstname,
      email: emailStr,
      salt: payuSalt
    });

    const history = Array.isArray(order.status_history) ? [...order.status_history] : [];
    history.push({
      status: 'PayU Initiated',
      timestamp: new Date().toISOString(),
      updatedBy: 'System',
      details: `PayU txnid: ${txnid}`
    });
    const { error: updateError } = await supabase.rpc('initiate_order_payment', {
      p_order_id: orderId,
      p_user_id: order.user_id,
      p_reference_id: txnid,
      p_status_history: history
    });
    if (updateError?.message?.includes('Insufficient stock')) {
      return res.status(409).json({ success: false, message: 'This order no longer has enough stock to start payment' });
    }
    if (updateError?.message?.includes('Payment already in progress')) {
      return res.status(409).json({ success: false, message: 'A payment is already in progress for this order' });
    }
    if (updateError) throw updateError;

    res.json({
      success: true,
      paymentUrl: payuBaseUrl,
      txnid,
      params: {
        key: payuKey,
        txnid,
        amount: amountStr,
        productinfo,
        firstname,
        email: emailStr,
        phone: phoneStr,
        surl: payuSuccessUrl,
        furl: payuFailureUrl,
        hash,
        service_provider: 'payu_paisa'
      }
    });
  } catch (err) {
    console.error('PayU initiate error:', err);
    res.status(500).json({ success: false, message: 'Payment initiation failed' });
  }
});

const getPayuPostServiceUrl = () => {
  const paymentUrl = parseConfiguredUrl('PAYU_BASE_URL', payuBaseUrl);
  if (paymentUrl.hostname === 'test.payu.in') {
    return 'https://test.payu.in/merchant/postservice.php?form=2';
  }
  if (paymentUrl.hostname === 'secure.payu.in') {
    return 'https://info.payu.in/merchant/postservice.php?form=2';
  }
  throw new Error('PAYU_BASE_URL must use a supported PayU host');
};

const postPayuCommand = async (command, var1, fields = {}) => {
  if (!payuKey || !payuSalt) throw new Error('PayU is not configured');
  const form = new URLSearchParams({
    key: payuKey,
    command,
    var1: String(var1),
    ...fields,
    hash: createPayuCommandHash({ key: payuKey, command, var1: String(var1), salt: payuSalt })
  });
  const { data } = await axios.post(getPayuPostServiceUrl(), form.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 15000
  });
  return data;
};

const verifyPayuTransaction = async (txnid) => {
  if (!payuKey || !payuSalt) throw new Error('PayU is not configured');

  const command = 'verify_payment';
  const data = await postPayuCommand(command, txnid);
  const transaction = data?.transaction_details?.[txnid];
  const transactionStatus = String(transaction?.status || '').toLowerCase();
  const unmappedStatus = String(transaction?.unmappedstatus || '').toLowerCase();
  const transactionId = String(transaction?.txnid || '');
  const amount = Number(transaction?.amt ?? transaction?.transaction_amount);

  return {
    captured: Number(data?.status) === 1 &&
      transactionId === txnid &&
      transactionStatus === 'success' &&
      unmappedStatus === 'captured' &&
      Number.isFinite(amount),
    amount,
    mihpayid: String(transaction?.mihpayid || '')
  };
};

const getPayuRefundStatus = async (requestId) => {
  const data = await postPayuCommand('check_action_status_txnid', requestId);
  const requestDetails = data?.transaction_details?.[requestId];
  const refund = requestDetails?.[requestId] || requestDetails;
  if (Number(data?.status) !== 1 || !refund || typeof refund !== 'object') {
    throw new Error('PayU did not return refund status details');
  }
  return refund;
};

const getPayuRefundByToken = async (transactionId, token) => {
  const data = await postPayuCommand('getAllRefundsFromTxnIds', transactionId);
  const refundGroups = data?.['Refund Details'] || data?.refund_details || {};
  const flattenRefunds = value => {
    if (Array.isArray(value)) return value.flatMap(flattenRefunds);
    if (!value || typeof value !== 'object') return [];
    if ('RefundToken' in value || 'token' in value) return [value];
    return Object.values(value).flatMap(flattenRefunds);
  };
  const refunds = flattenRefunds(refundGroups);
  return refunds.find(refund =>
    String(refund.RefundToken || refund.token || '') === token
  ) || null;
};

const normalizePayuRefundDetails = (refund, requestId) => ({
  requestId: String(refund.request_id || refund.requestId || refund.RequestID || requestId || ''),
  token: String(refund.token || refund.RefundToken || ''),
  mihpayid: String(refund.mihpayid || refund.PayuID || refund.payu_id || '').trim(),
  merchantTransactionId: String(
    refund.merchantTxnId || refund.txnid || refund.TxnID || refund.transaction_id || ''
  ).trim(),
  amount: Number(refund.amt ?? refund.amount ?? refund.Amount),
  status: String(refund.status || refund.refund_status || refund.Status || '').trim().toLowerCase(),
  message: String(refund.msg || refund.message || refund.remark || '').slice(0, 500)
});

const appendOrderReturnStatus = async (orderId, status, details) => {
  const { data: order, error } = await supabase
    .from('orders')
    .select('status_history')
    .eq('id', orderId)
    .maybeSingle();
  if (error) throw error;
  if (!order) throw new Error('Order for return request was not found');

  const history = Array.isArray(order.status_history) ? [...order.status_history] : [];
  const orderStatus = `Return ${status}`;
  if (!history.some(entry => entry.status === orderStatus)) {
    history.push({
      status: orderStatus,
      timestamp: new Date().toISOString(),
      updatedBy: 'PayU',
      details: details || ''
    });
  }

  const { error: updateError } = await supabase
    .from('orders')
    .update({
      status: orderStatus,
      status_history: history,
      updated_at: new Date().toISOString()
    })
    .eq('id', orderId);
  if (updateError) throw updateError;
};

const finalizePayuReturnRefund = async (returnRequest, refund) => {
  if (refund.status !== 'success') {
    throw new Error('PayU has not confirmed the refund as successful');
  }

  const wasAlreadyRefunded = returnRequest.status === 'Refunded';
  let updatedReturn = returnRequest;
  if (returnRequest.status !== 'Refunded') {
    const now = new Date().toISOString();
    const history = Array.isArray(returnRequest.status_history)
      ? [...returnRequest.status_history]
      : [];
    history.push({
      status: 'Refunded',
      timestamp: now,
      updatedBy: 'PayU',
      note: `PayU confirmed refund request ${refund.requestId}`
    });

    const { data, error } = await supabase
      .from('return_requests')
      .update({
        status: 'Refunded',
        refund_request_id: refund.requestId,
        refund_provider_status: 'success',
        refund_provider_message: refund.message || 'Refund completed by PayU',
        refund_completed_at: now,
        status_history: history,
        updated_at: now
      })
      .eq('id', returnRequest.id)
      .eq('refund_request_token', returnRequest.refund_request_token)
      .in('status', ['Refund Processing', 'Refund Initiated'])
      .select()
      .maybeSingle();
    if (error) throw error;

    if (data) {
      updatedReturn = data;
    } else {
      const { data: current, error: currentError } = await supabase
        .from('return_requests')
        .select('*')
        .eq('id', returnRequest.id)
        .maybeSingle();
      if (currentError) throw currentError;
      if (!current || current.status !== 'Refunded') {
        throw new Error('Return status changed before PayU refund confirmation was saved');
      }
      updatedReturn = current;
    }
  }

  await appendOrderReturnStatus(
    updatedReturn.order_id,
    'Refunded',
    `PayU refund request ${refund.requestId} completed`
  );
  if (!wasAlreadyRefunded && updatedReturn.status === 'Refunded') {
    void dispatchReturnStatusByOrderId(updatedReturn.order_id, 'Refunded');
  }
  return updatedReturn;
};

const savePayuRefundProgress = async (returnRequest, refund) => {
  const now = new Date().toISOString();
  const status = refund.status || 'unknown';
  const history = Array.isArray(returnRequest.status_history)
    ? [...returnRequest.status_history]
    : [];
  history.push({
    status: 'PayU Refund Status',
    timestamp: now,
    updatedBy: 'PayU',
    note: refund.message || status,
    requestId: refund.requestId || null
  });

  const { data, error } = await supabase
    .from('return_requests')
    .update({
      status: 'Refund Initiated',
      refund_request_id: refund.requestId || returnRequest.refund_request_id || null,
      refund_mihpayid: refund.mihpayid || returnRequest.refund_mihpayid || null,
      refund_provider_status: status,
      refund_provider_message: refund.message || null,
      status_history: history,
      updated_at: now
    })
    .eq('id', returnRequest.id)
    .eq('refund_request_token', returnRequest.refund_request_token)
    .in('status', ['Refund Processing', 'Refund Initiated'])
    .select()
    .maybeSingle();
  if (error) throw error;
  if (data) return data;

  const { data: current, error: currentError } = await supabase
    .from('return_requests')
    .select('*')
    .eq('id', returnRequest.id)
    .maybeSingle();
  if (currentError) throw currentError;
  if (!current) throw new Error('Return request was not found after PayU update');
  return current;
};

const validatePayuRefundDetails = (returnRequest, refund) => {
  const normalized = normalizePayuRefundDetails(refund, returnRequest.refund_request_id);
  return normalized.requestId &&
    normalized.requestId === String(returnRequest.refund_request_id || normalized.requestId) &&
    normalized.token === returnRequest.refund_request_token &&
    normalized.mihpayid === returnRequest.refund_mihpayid &&
    (!normalized.merchantTransactionId ||
      normalized.merchantTransactionId === returnRequest.payment_transaction_id) &&
    Number.isFinite(normalized.amount) &&
    normalized.amount.toFixed(2) === Number(returnRequest.refund_amount).toFixed(2)
    ? normalized
    : null;
};

const refreshPayuReturnRefund = async (returnRequest) => {
  let requestId = String(returnRequest.refund_request_id || '');
  if (!requestId) {
    const byToken = await getPayuRefundByToken(
      returnRequest.payment_transaction_id,
      returnRequest.refund_request_token
    );
    if (!byToken) return null;
    const matched = normalizePayuRefundDetails(byToken);
    if (!matched.requestId) throw new Error('PayU refund lookup returned no request ID');

    const { data, error } = await supabase
      .from('return_requests')
      .update({
        refund_request_id: matched.requestId,
        refund_provider_status: matched.status || 'queued',
        refund_provider_message: matched.message || null,
        updated_at: new Date().toISOString()
      })
      .eq('id', returnRequest.id)
      .eq('refund_request_token', returnRequest.refund_request_token)
      .in('status', ['Refund Processing', 'Refund Initiated'])
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error('Return request changed during PayU refund lookup');
    Object.assign(returnRequest, data);
    requestId = matched.requestId;
  }

  const providerRefund = await getPayuRefundStatus(requestId);
  const refund = validatePayuRefundDetails(returnRequest, providerRefund);
  if (!refund) throw new Error('PayU refund details did not match this return request');
  if (refund.status === 'success') {
    return finalizePayuReturnRefund(returnRequest, refund);
  }
  return savePayuRefundProgress(returnRequest, refund);
};

const markPayuOrderVerified = async (order, transaction) => {
  const { data: confirmation, error } = await supabase.rpc('confirm_order_payment', {
    p_order_id: order.id,
    p_reference_id: order.reference_id,
    p_mihpayid: String(transaction.mihpayid || 'N/A').slice(0, 100)
  });
  if (error) throw error;
  const updatedOrder = confirmation?.order;
  if (!updatedOrder) throw new Error('PayU confirmation returned no order');
  if (confirmation.updated) {
    void sendMetaPurchaseEvent(updatedOrder);
    dispatchStatusEmail('order', 'Confirmed', updatedOrder);
  }
  const shiprocketStatus = updatedOrder.shiprocket_status || 'not_created';
  if (['not_created', 'not_configured'].includes(shiprocketStatus)) {
    const shippingSync = await syncOrderToShiprocket(updatedOrder, {
      retry: shiprocketStatus === 'not_configured'
    });
    updatedOrder.shiprocket_status = shippingSync.status;
    updatedOrder.shiprocket_order_id = shippingSync.orderId || null;
    updatedOrder.shiprocket_shipment_id = shippingSync.shipmentId || null;
  }
  return { order: updatedOrder };
};

const verifyAndUpdatePayuOrder = async (order) => {
  if (isOnlinePaymentVerified(order)) {
    const shiprocketStatus = order.shiprocket_status || 'not_created';
    if (['not_created', 'not_configured'].includes(shiprocketStatus)) {
      const shippingSync = await syncOrderToShiprocket(order, {
        retry: shiprocketStatus === 'not_configured'
      });
      order = {
        ...order,
        shiprocket_status: shippingSync.status,
        shiprocket_order_id: shippingSync.orderId || null,
        shiprocket_shipment_id: shippingSync.shipmentId || null
      };
    }
    return { verified: true, order };
  }

  const verification = await verifyPayuTransaction(order.reference_id);
  if (!verification.captured ||
      verification.amount.toFixed(2) !== Number(order.total).toFixed(2)) {
    return { verified: false, order };
  }

  const confirmation = await markPayuOrderVerified(order, verification);
  const confirmedOrder = confirmation.order || order;
  return {
    verified: isOnlinePaymentVerified(confirmedOrder),
    order: confirmedOrder
  };
};

const FULFILLMENT_RECONCILIATION_INTERVAL_MS = 5 * 60 * 1000;
const PAYU_AUTO_VERIFY_BATCH_SIZE = 20;
const FULFILLMENT_SYNC_PAGE_SIZE = 500;
const SHIPROCKET_AUTO_SYNC_BATCH_SIZE = 50;
const FULFILLMENT_SYNC_CONCURRENCY = 3;
let fulfillmentReconciliationRunning = false;

const touchPendingPayuOrder = async (order) => {
  const { error } = await supabase.from('orders')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', order.id)
    .eq('status', 'Payment Verification Pending');
  if (error) {
    console.error(`Could not update PayU verification cursor for ${order.id}:`, error.message);
  }
};

const reconcilePendingPayuOrders = async () => {
  if (!payuKey || !payuSalt) return;

  const { data: pendingOrders, error } = await supabase.from('orders')
    .select('*')
    .eq('payment_method', 'online')
    .eq('status', 'Payment Verification Pending')
    .order('updated_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(PAYU_AUTO_VERIFY_BATCH_SIZE);
  if (error) throw error;

  const ordersToCheck = pendingOrders || [];
  let nextIndex = 0;
  const workerCount = Math.min(FULFILLMENT_SYNC_CONCURRENCY, ordersToCheck.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < ordersToCheck.length) {
      const order = ordersToCheck[nextIndex++];
      try {
        await verifyAndUpdatePayuOrder(order);
      } catch (verificationError) {
        console.error(`Background PayU verification failed for ${order.id}:`, verificationError.message);
      }
      await touchPendingPayuOrder(order);
    }
  }));
};

const getPendingShiprocketOrders = async () => {
  const orders = [];
  let offset = 0;
  let totalOrders = null;
  while (orders.length < SHIPROCKET_AUTO_SYNC_BATCH_SIZE &&
      (totalOrders === null || offset < totalOrders)) {
    const { data, count, error } = await supabase.from('orders')
      .select(
        'id, user_name, user_email, items, total, payment_method, reference_id, delivery, status, status_history, shiprocket_status, shiprocket_order_id, shiprocket_shipment_id',
        { count: 'exact' }
      )
      .in('status', ['Pending', 'Payment Verified', 'Confirmed'])
      .or('shiprocket_status.is.null,shiprocket_status.in.(not_created,not_configured)')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + FULFILLMENT_SYNC_PAGE_SIZE - 1);
    if (error) throw error;
    if (totalOrders === null) totalOrders = count || 0;
    if (!data?.length) break;
    orders.push(...data.filter(order =>
      isAutoShiprocketSyncCandidate(order, isOnlinePaymentVerified(order))
    ));
    if (orders.length >= SHIPROCKET_AUTO_SYNC_BATCH_SIZE) break;
    offset += data.length;
  }

  return orders.slice(0, SHIPROCKET_AUTO_SYNC_BATCH_SIZE);
};

const reconcilePendingShiprocketOrders = async () => {
  if (!String(process.env.SHIPROCKET_EMAIL || '').trim() ||
      !String(process.env.SHIPROCKET_PASSWORD || '')) return;

  const eligibleOrders = await getPendingShiprocketOrders();
  let nextIndex = 0;
  const workerCount = Math.min(FULFILLMENT_SYNC_CONCURRENCY, eligibleOrders.length);
  const results = new Array(eligibleOrders.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < eligibleOrders.length) {
      const index = nextIndex++;
      const order = eligibleOrders[index];
      try {
        results[index] = await syncOrderToShiprocket(order, { retry: true });
      } catch (error) {
        console.error(`Background Shiprocket sync failed for ${order.id}:`, error.message);
        results[index] = { status: 'failed' };
      }
    }
  }));

  const createdCount = results.filter(result => result?.status === 'created').length;
  const failedCount = results.filter(result => result?.status === 'failed').length;
  if (eligibleOrders.length) {
    console.log(
      `Background Shiprocket sync checked ${eligibleOrders.length} orders; created ${createdCount}, failed ${failedCount}`
    );
  }
};

const reconcileFulfillmentOrders = async () => {
  if (fulfillmentReconciliationRunning) return;
  fulfillmentReconciliationRunning = true;
  try {
    try {
      await reconcilePendingPayuOrders();
    } catch (error) {
      console.error('Background PayU reconciliation failed:', error.message);
    }
    try {
      await reconcilePendingShiprocketOrders();
    } catch (error) {
      console.error('Background Shiprocket reconciliation failed:', error.message);
    }
  } finally {
    fulfillmentReconciliationRunning = false;
  }
};

const payuReturnUrl = (order, params) => {
  const query = new URLSearchParams(params);
  if (order && !order.user_id) query.set('guestOrder', order.id);
  return `${frontendUrl}/orders?${query.toString()}`;
};

/**
 * GET/POST /api/payment/payu/callback
 * PayU response is verified before redirecting back to the storefront.
 * Reverse hash and server-side transaction verification → order status update
 */
const handlePayuCallback = async (req, res) => {
  let callbackTxnId = '';
  let callbackOrder = null;
  try {
    const callbackData = req.method === 'GET' ? req.query : req.body;
    const {
      status, txnid, mihpayid, amount, productinfo,
      firstname, email, hash, key: callbackKey, additionalCharges,
      udf1 = '', udf2 = '', udf3 = '', udf4 = '', udf5 = '',
    } = callbackData;
    callbackTxnId = String(txnid || '');

    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(txnid || '')) || !hash) {
      return res.redirect(payuReturnUrl(null, { payment: 'failure', reason: 'missing_fields' }));
    }

    const { data: order, error: orderLookupError } = await supabase.from('orders')
      .select('*').eq('reference_id', String(txnid)).maybeSingle();
    if (orderLookupError) throw orderLookupError;
    if (!order || order.payment_method !== 'online') {
      return res.redirect(payuReturnUrl(null, { payment: 'failure', reason: 'txn_not_found' }));
    }
    callbackOrder = order;

    const calculatedHash = createPayuResponseHash({
      additionalCharges,
      status,
      txnid,
      key: payuKey,
      amount,
      productinfo,
      firstname,
      email,
      udf1,
      udf2,
      udf3,
      udf4,
      udf5
    }, payuSalt);

    if (callbackKey !== payuKey || !matchesHash(calculatedHash, hash) ||
        !Number.isFinite(Number(amount)) || Number(amount).toFixed(2) !== Number(order.total).toFixed(2)) {
      console.error('PayU callback validation failed');
      return res.redirect(payuReturnUrl(order, { payment: 'failure', reason: 'hash_mismatch' }));
    }

    if (isOnlinePaymentVerified(order)) {
      if ((order.shiprocket_status || 'not_created') === 'not_created') {
        await syncOrderToShiprocket(order);
      }
      return res.redirect(payuReturnUrl(order, { payment: 'success', txnid }));
    }
    if (order.status === 'Payment Failed') {
      return res.redirect(payuReturnUrl(order, { payment: 'failure', txnid }));
    }
    if (order.status !== 'Payment Verification Pending') {
      return res.redirect(payuReturnUrl(order, { payment: 'failure', reason: 'invalid_order_state' }));
    }

    if (status === 'success') {
      const verification = await verifyPayuTransaction(String(txnid));
      if (!verification.captured ||
          verification.amount.toFixed(2) !== Number(order.total).toFixed(2) ||
          (mihpayid && verification.mihpayid && String(mihpayid) !== verification.mihpayid)) {
        console.warn('PayU callback received before transaction was confirmed as captured');
        return res.redirect(payuReturnUrl(order, { payment: 'pending', txnid }));
      }

      const confirmation = await markPayuOrderVerified(order, verification);
      if (!confirmation.order || !isOnlinePaymentVerified(confirmation.order)) {
        return res.redirect(payuReturnUrl(order, { payment: 'pending', txnid }));
      }
    } else {
      if (status !== 'failure') {
        return res.redirect(payuReturnUrl(order, { payment: 'failure', reason: 'invalid_status' }));
      }
      const history = Array.isArray(order.status_history) ? [...order.status_history] : [];
      history.push({
        status: 'Payment Failed',
        timestamp: new Date().toISOString(),
        updatedBy: 'PayU',
        details: 'Payment failed at gateway'
      });
      const { data: updatedOrder, error: releaseError } = await supabase.rpc('release_order_stock', {
        p_order_id: order.id,
        p_target_status: 'Payment Failed',
        p_status_history: history
      });
      if (releaseError) throw releaseError;
      if (!updatedOrder) throw new Error('Payment failure update returned no order');
      dispatchStatusEmail('order', 'Payment Failed', updatedOrder);
      if (isOnlinePaymentVerified(updatedOrder)) {
        return res.redirect(payuReturnUrl(order, { payment: 'success', txnid }));
      }
    }

    if (status === 'success') {
      return res.redirect(payuReturnUrl(order, { payment: 'success', txnid }));
    }
    return res.redirect(payuReturnUrl(order, { payment: 'failure', txnid }));

  } catch (err) {
    console.error('PayU callback processing failed:', err.message);
    const pendingParams = new URLSearchParams({
      payment: 'pending',
      reason: 'verification_unavailable'
    });
    if (/^[A-Za-z0-9_-]{1,64}$/.test(callbackTxnId)) {
      pendingParams.set('txnid', callbackTxnId);
    }
    if (callbackOrder && !callbackOrder.user_id) {
      pendingParams.set('guestOrder', callbackOrder.id);
    }
    res.redirect(`${frontendUrl}/orders?${pendingParams.toString()}`);
  }
};
app.post('/api/payment/payu/callback', handlePayuCallback);
app.get('/api/payment/payu/callback', handlePayuCallback);

// =============================================
// ORDER ROUTES
// =============================================
app.post('/api/orders', optionalAuth, guestCheckoutRateLimit, async (req, res) => {
  try {
    console.log('📦 Creating order...');

    const {
      items, total, paymentMethod, delivery, orderConfirmToken,
      attribution, marketingConsent
    } = req.body;
    const userId = req.userId || null;
    if (!['cod', 'online'].includes(paymentMethod)) {
      return res.status(400).json({ success: false, message: 'Invalid payment method' });
    }

    let confirmationTokenId = null;
    let idempotencyKey = req.get('Idempotency-Key');
    if (paymentMethod === 'cod') {
      if (!orderConfirmToken) {
        return res.status(400).json({
          success: false,
          message: 'Order confirmation OTP verification required. Please verify OTP first.'
        });
      }
      try {
        const decodedToken = jwt.verify(orderConfirmToken, jwtSecret);
        const expectedPurpose = userId ? 'order-confirmation' : 'guest-order-confirmation';
        const tokenPhone = normalizeIndianPhone(decodedToken.phone);
        const deliveryPhone = normalizeIndianPhone(delivery?.phone);
        if (decodedToken.purpose !== expectedPurpose ||
            (userId && decodedToken.userId !== userId) ||
            (!userId && decodedToken.userId) ||
            !deliveryPhone || tokenPhone !== deliveryPhone ||
            typeof decodedToken.jti !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decodedToken.jti)) {
          return res.status(401).json({ success: false, message: 'Invalid confirmation token' });
        }
        confirmationTokenId = decodedToken.jti;
        idempotencyKey = confirmationTokenId;
      } catch {
        return res.status(401).json({ success: false, message: 'Confirmation token expired' });
      }
    } else if (typeof idempotencyKey !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
      return res.status(400).json({ success: false, message: 'A valid Idempotency-Key is required' });
    }
    if (paymentMethod === 'cod') {
      const primaryPhone = normalizeIndianPhone(delivery?.phone);
      const alternatePhone = normalizeIndianPhone(delivery?.alternatePhone);
      if (delivery?.countryCode !== 'IN') {
        return res.status(400).json({ success: false, message: 'Cash on Delivery is available only in India' });
      }
      if (!alternatePhone) {
        return res.status(400).json({ success: false, message: 'Alternate phone required for COD' });
      }
      if (!primaryPhone) {
        return res.status(400).json({ success: false, message: 'Primary phone required' });
      }
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Cart empty' });
    }
    if (!Number.isFinite(Number(total)) || Number(total) <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid total' });
    }
    if (!delivery || typeof delivery !== 'object') {
      return res.status(400).json({ success: false, message: 'Delivery required' });
    }

    const requiredFields = ['fullName', 'phone', 'address', 'city', 'state', 'pincode', 'country', 'countryCode'];
    const missingFields = requiredFields.filter(f => !String(delivery[f] || '').trim());
    if (missingFields.length > 0) {
      return res.status(400).json({ success: false, message: `Missing: ${missingFields.join(', ')}` });
    }

    if (!/^[A-Z]{2}$/.test(String(delivery.countryCode || '')) ||
        String(delivery.country).trim().length > 100) {
      return res.status(400).json({ success: false, message: 'Invalid delivery country' });
    }
    const normalizedDeliveryPhone = normalizeInternationalPhone(delivery.phone);
    if (!normalizedDeliveryPhone) {
      return res.status(400).json({ success: false, message: 'A valid international phone number is required' });
    }
    let user = null;
    if (userId) {
      const { data, error: userError } = await supabase.from('users')
        .select('id, name, email, phone').eq('id', userId).maybeSingle();
      if (userError) throw userError;
      if (!data) return res.status(401).json({ success: false, message: 'Account not found' });
      user = data;
    }
    if (paymentMethod === 'online' &&
        !String(user?.email || delivery.email || '').trim()) {
      return res.status(400).json({ success: false, message: 'Email is required for online payment' });
    }

    const orderItems = [];
    const requestedQuantities = new Map();
    for (const item of items) {
      const productId = String(item?._id || item?.productId || '');
      const qty = Number(item?.qty);
      if (!productId || !Number.isSafeInteger(qty) || qty < 1) {
        return res.status(400).json({ success: false, message: 'Invalid product or quantity' });
      }

      const { data: product, error: productError } = await supabase.from('products')
        .select('id, name, price, original_price, discount_percent, stock, image, image_url, category, promo_code, promo_discount, attributes')
        .eq('id', productId).maybeSingle();
      if (productError) throw productError;
      if (!product || product.stock <= 0) {
        return res.status(400).json({ success: false, message: 'A product in your cart is no longer available' });
      }

      const totalRequested = (requestedQuantities.get(productId) || 0) + qty;
      if (totalRequested > Number(product.stock)) {
        return res.status(400).json({ success: false, message: `${product.name} does not have enough stock` });
      }
      requestedQuantities.set(productId, totalRequested);

      const selectedAttributes = item.selectedAttributes && typeof item.selectedAttributes === 'object' &&
        !Array.isArray(item.selectedAttributes) ? item.selectedAttributes : {};
      const availableAttributes = product.attributes && typeof product.attributes === 'object'
        ? product.attributes : {};
      for (const [key, value] of Object.entries(selectedAttributes)) {
        if (!Array.isArray(availableAttributes[key]) || !availableAttributes[key].includes(value)) {
          return res.status(400).json({ success: false, message: `Invalid option selected for ${product.name}` });
        }
      }

      const promoCode = item.promoApplied ? String(item.promoCode || '').trim().toUpperCase() : '';
      let price = Number(product.price);
      if (promoCode) {
        if (promoCode !== String(product.promo_code || '').trim().toUpperCase() ||
            Number(product.promo_discount) <= 0) {
          return res.status(400).json({ success: false, message: `The promotion for ${product.name} is no longer valid` });
        }
        price = Math.round(price * (1 - Number(product.promo_discount) / 100));
      }

      orderItems.push({
        product_id: product.id,
        name: product.name,
        price,
        qty,
        image: product.image || product.image_url || '',
        originalPrice: Number(product.original_price) || price,
        discountPercent: Number(product.discount_percent) || 0,
        category: product.category || '',
        selectedAttributes
      });
    }

    const subtotal = orderItems.reduce((sum, item) => sum + item.price * item.qty, 0);
    const calculatedTotal = subtotal + calculateDeliveryCharge();
    if (Math.abs(Number(total) - calculatedTotal) > 0.01) {
      return res.status(400).json({
        success: false,
        message: 'Cart prices have changed. Refresh your cart and try again.',
        expectedTotal: calculatedTotal
      });
    }

    const initialStatus = paymentMethod === 'online' ? 'Payment Verification Pending' : 'Confirmed';
    const alternatePhone = normalizeIndianPhone(delivery.alternatePhone);

    const orderData = {
      user_id: userId, user_name: user?.name || String(delivery.fullName || '').trim(),
      user_email: user?.email || String(delivery.email || '').trim(),
      items: orderItems, total: calculatedTotal,
      payment_method: paymentMethod || 'cod',
      attribution: sanitizeOrderAttribution(attribution),
      marketing_consent: marketingConsent === true,
      reference_id: null,
      delivery: {
        fullName: String(delivery.fullName || '').trim(),
        phone: normalizedDeliveryPhone,
        alternatePhone: alternatePhone ? `+91${alternatePhone}` : '',
        email: String(delivery.email || '').trim(),
        address: String(delivery.address || '').trim(),
        landmark: String(delivery.landmark || '').trim(),
        city: String(delivery.city || '').trim(),
        district: String(delivery.district || '').trim(),
        state: String(delivery.state || '').trim(),
        pincode: String(delivery.pincode || '').trim(),
        country: String(delivery.country || '').trim(),
        countryCode: String(delivery.countryCode || '').trim(),
        note: String(delivery.note || '').trim()
      },
      status: initialStatus,
      status_history: [{
        status: initialStatus,
        timestamp: new Date().toISOString(),
        updatedBy: paymentMethod === 'cod' ? 'Customer OTP' : 'System'
      }]
    };

    const { data: creation, error: orderError } = await supabase.rpc('create_order_with_stock', {
      p_order: orderData,
      p_stock_items: orderItems.map(item => ({
        product_id: item.product_id,
        qty: item.qty
      })),
      p_idempotency_key: idempotencyKey,
      p_confirmation_token_id: confirmationTokenId
    });
    if (orderError) {
      if (orderError.message?.includes('Insufficient stock')) {
        return res.status(409).json({ success: false, message: 'A product in your cart no longer has enough stock' });
      }
      if (orderError.message?.includes('Invalid or expired order confirmation')) {
        return res.status(401).json({ success: false, message: 'Confirmation token expired or already used' });
      }
      console.error('Order creation transaction failed:', orderError);
      return res.status(500).json({ success: false, message: 'Failed to place order' });
    }
    let order = creation?.order;
    if (!order) throw new Error('Order creation transaction returned no order');

    if (paymentMethod === 'cod' &&
        (creation.created || (order.shiprocket_status || 'not_created') === 'not_created')) {
      const shippingSync = await syncOrderToShiprocket(order);
      order = {
        ...order,
        shiprocket_status: shippingSync.status,
        shiprocket_order_id: shippingSync.orderId || order.shiprocket_order_id || null,
        shiprocket_shipment_id: shippingSync.shipmentId || order.shiprocket_shipment_id || null
      };
    }

    if (userId) {
      await supabase.from('carts').update({
        items: [], total_items: 0, total_price: 0, total_savings: 0,
        updated_at: new Date().toISOString()
      }).eq('user_id', userId);
    }

    if (creation.created) dispatchStatusEmail('order', initialStatus, order);
    console.log(`✅ Order placed: ${order.id}`);
    if (paymentMethod === 'cod' && creation.created) void sendMetaPurchaseEvent(order);
    const response = { success: true, message: 'Order placed', order: formatOrder(order) };
    if (!userId) {
      response.guestOrderToken = jwt.sign(
        { purpose: 'guest-order-access', orderId: order.id },
        jwtSecret,
        { expiresIn: '30d' }
      );
    }
    res.status(201).json(response);
  } catch (error) {
    console.error('❌ Error creating order:', error);
    res.status(500).json({ success: false, message: 'Failed to place order' });
  }
});

app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Login required' });
    const decoded = jwt.verify(token, jwtSecret);
    const userId = decoded.userId;

    const { data: admin } = await supabase.from('admins').select('id').eq('id', userId).maybeSingle();
    const { data: user } = await supabase.from('users').select('role').eq('id', userId).maybeSingle();
    const isAdmin = Boolean(admin || user?.role === 'admin');
    let query = supabase.from('orders').select('*');
    if (isAdmin) query = query.order('created_at', { ascending: false });
    else query = query.eq('user_id', userId).order('created_at', { ascending: false });

    const { data: orders, error } = await query;
    if (error) return res.status(500).json({ success: false, message: 'Error' });

    const visibleOrders = isAdmin
      ? (orders || []).filter(isAdminOrderVisible)
      : orders || [];
    const orderIds = visibleOrders.map(order => order.id);
    const { data: returnRequests, error: returnError } = orderIds.length
      ? await supabase.from('return_requests')
        .select('id, order_id, status, refund_amount, payment_transaction_id, created_at, updated_at')
        .in('order_id', orderIds)
      : { data: [], error: null };
    if (returnError) throw returnError;
    const returnByOrderId = new Map((returnRequests || []).map(returnRequest => [
      returnRequest.order_id,
      {
        id: returnRequest.id,
        status: returnRequest.status,
        refundAmount: returnRequest.refund_amount,
        transactionId: returnRequest.payment_transaction_id || null,
        createdAt: returnRequest.created_at,
        updatedAt: returnRequest.updated_at
      }
    ]));
    res.json({
      success: true,
      orders: visibleOrders.map(order => ({
        ...formatOrder(order),
        returnRequest: returnByOrderId.get(order.id) || null
      }))
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.get('/api/guest/orders/:id', guestOrderRateLimit, noStore, async (req, res) => {
  try {
    const { data: order, error } = await supabase.from('orders')
      .select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!hasGuestOrderAccess(req, order)) {
      return res.status(403).json({ success: false, message: 'Invalid guest order access token' });
    }
    return res.json({ success: true, order: formatOrder(order) });
  } catch (error) {
    console.error('Guest order lookup failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not load guest order' });
  }
});

app.get('/api/orders/:id/invoice', requireAuth, async (req, res) => {
  try {
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    if (orderError) throw orderError;
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    let authorized = order.user_id === req.userId;
    if (!authorized) {
      const { data: admin, error: adminError } = await supabase
        .from('admins')
        .select('id')
        .eq('id', req.userId)
        .maybeSingle();
      if (adminError) throw adminError;
      authorized = Boolean(admin);
    }
    if (!authorized) {
      const { data: user, error: userError } = await supabase
        .from('users')
        .select('role')
        .eq('id', req.userId)
        .maybeSingle();
      if (userError) throw userError;
      authorized = user?.role === 'admin';
    }
    if (!authorized) return res.status(403).json({ success: false, message: 'Unauthorized' });

    const delivered = order.status === 'Delivered' ||
      (Array.isArray(order.status_history) && order.status_history.some(event => event?.status === 'Delivered'));
    if (!delivered) {
      return res.status(409).json({ success: false, message: 'Invoice is available after delivery' });
    }

    const invoice = await generateInvoicePdf(order);
    const fileId = String(order.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(-36);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="VELQRA-invoice-${fileId}.pdf"`,
      'Cache-Control': 'private, no-store'
    });
    res.send(invoice);
  } catch (error) {
    console.error('Invoice generation error:', error.code || error.message);
    res.status(500).json({ success: false, message: 'Could not generate invoice' });
  }
});

app.get('/api/orders/:id/tracking', requireAuth, async (req, res) => {
  try {
    const { data: order, error } = await supabase.from('orders').select('*').eq('id', req.params.id).single();
    if (error || !order) return res.status(404).json({ success: false, message: 'Not found' });

    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try {
        const decoded = jwt.verify(token, jwtSecret);
        const userId = decoded.userId;

        const { data: user } = await supabase.from('users').select('role').eq('id', userId).single();
        const { data: admin } = await supabase.from('admins').select('id').eq('id', userId).single();

        const isAdmin = (user && user.role === 'admin') || admin;
        const isOwner = order.user_id === userId;

        if (isAdmin || isOwner) {
          const timeline = getOrderTimeline(order);
          return res.json({
            success: true,
            tracking: {
              orderId: order.id, currentStatus: order.status, createdAt: order.created_at,
              items: order.items, total: order.total, delivery: order.delivery,
              timeline, statusHistory: order.status_history || []
            }
          });
        }
      } catch {}
    }
    res.status(403).json({ success: false, message: 'Unauthorized' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.post('/api/fulfillment-events', async (req, res) => {
  try {
    const configuredToken = process.env.SHIPROCKET_WEBHOOK_TOKEN || '';
    if (!configuredToken) {
      return res.status(503).json({ success: false, message: 'Fulfillment webhook is not configured' });
    }
    if (!isValidShiprocketWebhookToken(req.get('x-api-key') || '', configuredToken)) {
      return res.status(401).json({ success: false, message: 'Unauthorized webhook request' });
    }

    const event = normalizeShiprocketWebhook(req.body);
    if (!event) {
      return res.status(400).json({ success: false, message: 'Invalid fulfillment event' });
    }

    const { data: order, error: lookupError } = await supabase.from('orders')
      .select('id, status, status_history, payment_method, shiprocket_order_id, shiprocket_awb, shiprocket_courier')
      .eq('id', event.orderId)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!order || String(order.shiprocket_order_id || '') !== event.shiprocketOrderId) {
      return res.status(200).json({ success: true, ignored: true });
    }

    const mappedStatus = mapShiprocketStatusToOrderStatus(event.status);
    const canUpdateOrder = mappedStatus &&
      canApplyShiprocketOrderStatus(order.status, mappedStatus) &&
      (order.payment_method !== 'online' || isOnlinePaymentVerified(order));
    const statusChanged = Boolean(canUpdateOrder && mappedStatus !== order.status);
    const statusHistory = Array.isArray(order.status_history) ? order.status_history : [];
    const nextHistory = statusChanged
      ? [...statusHistory, {
        status: mappedStatus,
        timestamp: new Date().toISOString(),
        updatedBy: 'Shiprocket',
        trackingStatus: event.status
      }]
      : statusHistory;
    const updatedAt = new Date().toISOString();

    const { data: updatedOrder, error: updateError } = await supabase.from('orders').update({
      ...(statusChanged ? { status: mappedStatus, status_history: nextHistory } : {}),
      shiprocket_tracking_status: event.status,
      shiprocket_tracking_updated_at: updatedAt,
      shiprocket_awb: event.awb || order.shiprocket_awb || null,
      shiprocket_courier: event.courier || order.shiprocket_courier || null,
      updated_at: updatedAt
    }).eq('id', order.id)
      .eq('shiprocket_order_id', event.shiprocketOrderId)
      .select()
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updatedOrder) return res.status(200).json({ success: true, ignored: true });

    if (statusChanged) dispatchStatusEmail('order', mappedStatus, updatedOrder);
    res.json({
      success: true,
      status: updatedOrder.status,
      shiprocketTrackingStatus: updatedOrder.shiprocket_tracking_status
    });
  } catch (error) {
    console.error('Fulfillment webhook processing failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not process fulfillment event' });
  }
});

function getOrderTimeline(order) {
  const timeline = [{
    status: 'Order Placed', description: 'Order placed successfully',
    timestamp: order.created_at, completed: true, icon: '🛒'
  }];

  if (order.payment_method === 'online') {
    const verified = ['Payment Verified', 'Confirmed', 'Shipped', 'Delivered', 'Return Requested'].includes(order.status);
    const pending = order.status === 'Payment Verification Pending';
    const failed = order.status === 'Payment Failed';                          // 👈 NEW
    timeline.push({
      status: 'Payment Verification',
      description: failed ? 'Payment failed at gateway' : pending ? 'Payment verification pending' : verified ? 'Payment verified' : 'In progress',  // 👈 UPDATED
      timestamp: verified ? new Date().toISOString() : null,
      completed: verified, icon: failed ? '❌' : '💳'                          // 👈 UPDATED
    });
  }

  // 👇 NEW — Payment Failed pe timeline yahin rok do
  if (order.status === 'Payment Failed') {
    timeline.push({
      status: 'Payment Failed', description: 'Payment was not completed. You can retry.',
      timestamp: new Date().toISOString(), completed: true, icon: '❌'
    });
    return timeline;
  }

  const statusMap = {
    'Confirmed': { icon: '✅', description: 'Order confirmed' },
    'Shipped': { icon: '🚚', description: 'Order shipped' },
    'Delivered': { icon: '📦', description: 'Order delivered' }
  };

  const statuses = ['Confirmed', 'Shipped', 'Delivered'];
  let isCompleted = true;
  const createdDate = new Date(order.created_at);

  for (const status of statuses) {
    const isDone = order.status === status ||
      (status === 'Confirmed' && ['Shipped', 'Delivered'].includes(order.status)) ||
      (status === 'Shipped' && ['Delivered'].includes(order.status));
    if (!isDone && isCompleted) isCompleted = false;

    let timestamp = null;
    if (order.status_history) {
      const h = order.status_history.find(x => x.status === status);
      if (h) timestamp = h.timestamp;
    }
    if (isDone && !timestamp) {
      const base = new Date(createdDate.getTime());
      if (status === 'Confirmed') base.setHours(base.getHours() + 1);
      else if (status === 'Shipped') base.setHours(base.getHours() + 24);
      else if (status === 'Delivered') base.setHours(base.getHours() + 48);
      timestamp = base.toISOString();
    }
    timeline.push({
      status, description: statusMap[status].description, timestamp,
      completed: isDone && isCompleted, icon: statusMap[status].icon
    });
  }

    if (order.status === 'Cancelled') {
    const h = order.status_history?.find(x => x.status === 'Cancelled');
    timeline.push({
      status: 'Cancelled', description: 'Order cancelled',
      timestamp: h?.timestamp || new Date().toISOString(), completed: true, icon: '❌'
    });
  }

  // 👇 NEW — Return flow timeline
  if (order.status === 'Return Requested' ||
      String(order.status || '').startsWith('Return ')) {
    const returnStages = [
      { key: 'Return Requested', label: 'Return Requested', icon: '↩️', desc: 'Return request submitted by customer' },
      { key: 'Return Approved', label: 'Return Approved', icon: '✅', desc: 'Return approved by admin' },
      { key: 'Return Pickup Scheduled', label: 'Pickup Scheduled', icon: '🚚', desc: 'Product pickup scheduled' },
      { key: 'Return Refund Initiated', label: 'Refund Initiated', icon: '💸', desc: 'Refund initiated to bank account' },
      { key: 'Return Refunded', label: 'Refunded', icon: '🎉', desc: 'Refund completed' }
    ];

    // Kahan tak pahuncha
    const historyStatuses = (order.status_history || []).map(h => h.status);
    const currentIdx = returnStages.findIndex(s => s.key === order.status);

    returnStages.forEach((stage, idx) => {
      const reached = historyStatuses.includes(stage.key) ||
                      (currentIdx !== -1 && idx <= currentIdx);
      let ts = null;
      const h = (order.status_history || []).find(x => x.status === stage.key);
      if (h) ts = h.timestamp;
      timeline.push({
        status: stage.label,
        description: stage.desc,
        timestamp: reached ? (ts || new Date().toISOString()) : null,
        completed: reached,
        icon: stage.icon
      });
    });

    // Rejected / Cancelled special
    if (order.status === 'Return Rejected' || order.status === 'Return Cancelled') {
      const h = (order.status_history || []).find(x => x.status === order.status);
      timeline.push({
        status: order.status === 'Return Rejected' ? 'Return Rejected' : 'Return Cancelled',
        description: order.status === 'Return Rejected'
          ? 'Return rejected by admin'
          : 'Return cancelled',
        timestamp: h?.timestamp || new Date().toISOString(),
        completed: true,
        icon: '❌'
      });
    }
    return timeline;
  }

  return timeline;
}

app.patch('/api/orders/:id/verify-payment', requireAdmin, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Auth required' });
    const decoded = jwt.verify(token, jwtSecret);
    const userId = decoded.userId;

    const { data: admin } = await supabase.from('admins').select('id').eq('id', userId).single();
    const { data: user } = await supabase.from('users').select('role').eq('id', userId).single();
    const isAdmin = admin || (user && user.role === 'admin');
    if (!isAdmin) return res.status(403).json({ success: false, message: 'Admin only' });

    const { data: order, error: orderError } = await supabase.from('orders').select('*').eq('id', req.params.id).maybeSingle();
    if (orderError) throw orderError;
    if (!order) return res.status(404).json({ success: false, message: 'Not found' });
    if (order.payment_method !== 'online' || !order.reference_id) {
      return res.status(400).json({ success: false, message: 'PayU transaction not found for this order' });
    }
    if (order.status !== 'Payment Verification Pending') {
      return res.status(400).json({ success: false, message: `Cannot verify. Status: ${order.status}` });
    }

    const confirmation = await verifyAndUpdatePayuOrder(order);
    if (!confirmation.verified) {
      return res.status(409).json({ success: false, message: 'PayU has not confirmed a captured payment for this order' });
    }
    if (!confirmation.order || !isOnlinePaymentVerified(confirmation.order)) {
      return res.status(409).json({ success: false, message: 'Payment status changed; refresh the order list' });
    }
    res.json({ success: true, message: 'PayU payment verified', order: formatOrder(confirmation.order) });
  } catch (error) {
    console.error('PayU admin verification failed:', error.message);
    res.status(502).json({ success: false, message: 'Unable to verify payment with PayU' });
  }
});

app.post('/api/orders/:id/refresh-payment', optionalAuth, payuStatusRefreshRateLimit, async (req, res) => {
  try {
    const { data: order, error } = await supabase.from('orders')
      .select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!order || (!(req.userId && order.user_id === req.userId) && !hasGuestOrderAccess(req, order))) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    if (order.payment_method !== 'online' || !order.reference_id) {
      return res.status(400).json({ success: false, message: 'PayU transaction not found for this order' });
    }
    if (order.status !== 'Payment Verification Pending' &&
        !isOnlinePaymentVerified(order)) {
      return res.json({ success: true, verified: false, order: formatOrder(order) });
    }

    const result = await verifyAndUpdatePayuOrder(order);
    res.json({
      success: true,
      verified: result.verified,
      order: formatOrder(result.order)
    });
  } catch (error) {
    console.error('PayU customer payment refresh failed:', error.message);
    res.status(502).json({ success: false, message: 'Unable to refresh payment status with PayU' });
  }
});

app.post('/api/admin/orders/:id/shiprocket/retry', requireAdmin, async (req, res) => {
  try {
    const { data: order, error } = await supabase.from('orders')
      .select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!isAdminShiprocketRetryCandidate(order, isOnlinePaymentVerified(order))) {
      return res.status(409).json({ success: false, message: 'This order is not eligible for Shiprocket' });
    }

    const result = await syncOrderToShiprocket(order, { retry: true });
    if (result.status === 'failed') {
      return res.status(502).json({
        success: false,
        message: 'Shiprocket could not create the shipment',
        error: result.error || null
      });
    }
    if (result.status === 'not_configured') {
      return res.status(503).json({ success: false, message: 'Shiprocket credentials are not configured' });
    }
    res.json({
      success: true,
      shiprocketStatus: result.status,
      shiprocketOrderId: result.orderId || null,
      shiprocketShipmentId: result.shipmentId || null
    });
  } catch (error) {
    console.error('Admin Shiprocket retry failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not retry Shiprocket order sync' });
  }
});

app.post('/api/admin/orders/shiprocket/sync-pending', requireAdmin, async (req, res) => {
  try {
    if (!String(process.env.SHIPROCKET_EMAIL || '').trim() ||
        !String(process.env.SHIPROCKET_PASSWORD || '')) {
      return res.status(503).json({ success: false, message: 'Shiprocket credentials are not configured' });
    }

    const orders = [];
    const pageSize = 500;
    let offset = 0;
    let totalOrders = null;
    while (totalOrders === null || offset < totalOrders) {
      const { data, count, error } = await supabase.from('orders')
        .select(
          'id, user_name, user_email, items, total, payment_method, reference_id, delivery, status, status_history, shiprocket_status, shiprocket_order_id, shiprocket_shipment_id',
          { count: 'exact' }
        )
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      if (totalOrders === null) totalOrders = count || 0;
      if (!data?.length) break;
      orders.push(...data);
      offset += data.length;
    }

    const eligibleOrders = orders.filter(order =>
      ['not_created', 'not_configured', 'failed'].includes(order.shiprocket_status || 'not_created') &&
      isShiprocketEligibleOrder(order)
    );
    const results = new Array(eligibleOrders.length);
    let nextIndex = 0;
    const workerCount = Math.min(3, eligibleOrders.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextIndex < eligibleOrders.length) {
        const index = nextIndex++;
        const order = eligibleOrders[index];
        try {
          results[index] = await syncOrderToShiprocket(order, { retry: true });
        } catch (error) {
          console.error(`Shiprocket bulk sync failed for ${order.id}:`, error.message);
          results[index] = { status: 'failed', error: getShiprocketErrorMessage(error) };
        }
      }
    }));

    const failedOrders = results
      .map((result, index) => ({ result, order: eligibleOrders[index] }))
      .filter(({ result }) => result.status === 'failed');
    res.json({
      success: true,
      scannedOrders: orders.length,
      eligibleOrders: eligibleOrders.length,
      createdOrders: results.filter(result => result.status === 'created').length,
      failedOrderCount: failedOrders.length,
      failedOrders: failedOrders.slice(0, 20).map(({ result, order }) => ({
        id: order.id,
        error: result.error || 'Shiprocket sync failed'
      })),
      pendingOrders: results.filter(result => result.status === 'processing').length,
      skippedOrders: orders.length - eligibleOrders.length
    });
  } catch (error) {
    console.error('Shiprocket bulk sync failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not sync database orders to Shiprocket' });
  }
});

app.patch('/api/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Auth required' });
    const decoded = jwt.verify(token, jwtSecret);
    const userId = decoded.userId;

    const { data: user } = await supabase.from('users').select('role, name').eq('id', userId).single();
    const { data: admin } = await supabase.from('admins').select('id').eq('id', userId).single();
    const isAdmin = (user && user.role === 'admin') || admin;
    if (!isAdmin) return res.status(403).json({ success: false, message: 'Admin only' });

    const validStatuses = ['Pending', 'Payment Verification Pending', 'Payment Verified', 'Payment Failed', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const { data: order } = await supabase.from('orders')
      .select('*').eq('id', req.params.id).single();
    if (!order) return res.status(404).json({ success: false, message: 'Not found' });
    const paidStatuses = ['Payment Verified', 'Confirmed', 'Shipped', 'Delivered', 'Return Requested', 'Return Approved', 'Return Rejected'];
    if (order.payment_method === 'online' &&
        !isOnlinePaymentVerified(order) &&
        paidStatuses.includes(status)) {
      return res.status(409).json({ success: false, message: 'PayU must confirm payment before this order can be marked paid' });
    }
    if (order.payment_method === 'online' &&
        isOnlinePaymentVerified(order) &&
        status === 'Payment Verification Pending') {
      return res.status(409).json({ success: false, message: 'A verified online payment cannot be reset to pending' });
    }

    const history = order.status_history || [];
    history.push({ status, timestamp: new Date().toISOString(), updatedBy: user?.name || 'Admin' });

    if (status === 'Cancelled' || status === 'Payment Failed') {
      const { data: updated, error } = await supabase.rpc('release_order_stock', {
        p_order_id: order.id,
        p_target_status: status,
        p_status_history: history
      });
      if (error) throw error;
      if (!updated || updated.status !== status) {
        return res.status(409).json({ success: false, message: 'Order status changed; refresh and try again' });
      }
      if (order.status !== status) dispatchStatusEmail('order', status, updated);
      return res.json({
        success: true, message: 'Status updated',
        order: formatOrder(updated), tracking: { timeline: getOrderTimeline(updated) }
      });
    }

    const { data: updated, error: updateError } = await supabase.from('orders').update({
      status, status_history: history, updated_at: new Date().toISOString()
    }).eq('id', req.params.id).select().single();
    if (updateError) throw updateError;
    if (!updated) return res.status(409).json({ success: false, message: 'Order status changed; refresh and try again' });
    if (order.status !== status) dispatchStatusEmail('order', status, updated);

    res.json({
      success: true, message: 'Status updated',
      order: formatOrder(updated), tracking: { timeline: getOrderTimeline(updated) }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.patch('/api/orders/:id/cancel', requireAuth, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Auth required' });
    const decoded = jwt.verify(token, jwtSecret);
    const userId = decoded.userId;

    const { data: order } = await supabase.from('orders').select('*').eq('id', req.params.id).single();
    if (!order) return res.status(404).json({ success: false, message: 'Not found' });

    const { data: admin } = await supabase.from('admins').select('id').eq('id', userId).single();
    const isAdmin = !!admin;
    const isOwner = order.user_id === userId;
    if (!isAdmin && !isOwner) return res.status(403).json({ success: false, message: 'Unauthorized' });

    const cancellable = ['Pending', 'Payment Verification Pending', 'Payment Failed', 'Confirmed'];
    if (!cancellable.includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel. Status: ${order.status}` });
    }

    const history = order.status_history || [];
    history.push({ status: 'Cancelled', timestamp: new Date().toISOString(), updatedBy: isAdmin ? 'Admin' : 'User' });

    const { data: updated, error: cancelError } = await supabase.rpc('release_order_stock', {
      p_order_id: order.id,
      p_target_status: 'Cancelled',
      p_status_history: history
    });
    if (cancelError) throw cancelError;
    if (!updated || updated.status !== 'Cancelled') {
      return res.status(409).json({ success: false, message: 'Order status changed; refresh and try again' });
    }

    dispatchStatusEmail('order', 'Cancelled', updated);
    res.json({ success: true, message: 'Cancelled', order: formatOrder(updated) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

app.get('/api/delivery/dashboard', requireAuth, requireDeliveryPerson, async (req, res) => {
  try {
    const activeOrderStatuses = [
      'Shipped', 'Delivered', 'Return Requested', 'Return Approved', 'Return Pickup Scheduled'
    ];
    const { data: assignedOrders, error: ordersError } = await supabase
      .from('orders')
      .select('id, user_name, items, total, payment_method, delivery, status, created_at, updated_at')
      .eq('delivery_person_id', req.deliveryPerson.id)
      .in('status', activeOrderStatuses)
      .order('updated_at', { ascending: false })
      .limit(200);
    if (ordersError) throw ordersError;

    const orders = assignedOrders || [];
    const orderById = new Map(orders.map(order => [order.id, order]));
    const orderIds = orders.map(order => order.id);
    const { data: scheduledReturns, error: returnsError } = orderIds.length
      ? await supabase.from('return_requests')
        .select('id, order_id, items, reason, description, status, created_at')
        .in('order_id', orderIds)
        .eq('status', 'Pickup Scheduled')
        .order('created_at', { ascending: false })
      : { data: [], error: null };
    if (returnsError) throw returnsError;

    const formatDelivery = order => {
      const delivery = order.delivery || {};
      return {
        name: delivery.fullName || order.user_name || 'Customer',
        phone: delivery.phone || '',
        alternatePhone: delivery.alternatePhone || '',
        address: delivery.address || '',
        landmark: delivery.landmark || '',
        city: delivery.city || '',
        district: delivery.district || '',
        state: delivery.state || '',
        pincode: delivery.pincode || '',
        country: delivery.country || '',
        note: delivery.note || ''
      };
    };
    const formatItems = items => (Array.isArray(items) ? items : []).map(item => ({
      name: item.name || item.productName || 'Item',
      quantity: Number(item.qty || item.quantity) || 1
    }));

    res.json({
      success: true,
      deliveryPerson: { id: req.deliveryPerson.id, name: req.deliveryPerson.name },
      orders: orders.filter(order => order.status === 'Shipped').map(order => ({
        id: order.id,
        orderCode: order.id.slice(-6).toUpperCase(),
        customer: formatDelivery(order),
        items: formatItems(order.items),
        total: Number(order.total) || 0,
        paymentMethod: order.payment_method || 'cod',
        status: order.status,
        createdAt: order.created_at,
        updatedAt: order.updated_at
      })),
      returns: (scheduledReturns || []).map(returnRequest => {
        const order = orderById.get(returnRequest.order_id);
        return {
          id: returnRequest.id,
          orderId: returnRequest.order_id,
          orderCode: returnRequest.order_id.slice(-6).toUpperCase(),
          customer: formatDelivery(order),
          items: formatItems(returnRequest.items),
          reason: returnRequest.reason,
          description: returnRequest.description || '',
          status: returnRequest.status,
          createdAt: returnRequest.created_at
        };
      })
    });
  } catch (error) {
    console.error('Delivery dashboard load error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not load assigned deliveries' });
  }
});

app.patch('/api/delivery/orders/:id/status', requireAuth, requireDeliveryPerson, async (req, res) => {
  if (req.body?.status !== 'Delivered') {
    return res.status(400).json({ success: false, message: 'Drivers may only mark orders as delivered' });
  }
  try {
    const { data: order, error: lookupError } = await supabase.from('orders')
      .select('id, delivery_person_id, status, status_history, user_name, user_email, delivery')
      .eq('id', req.params.id)
      .eq('delivery_person_id', req.deliveryPerson.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!order) return res.status(404).json({ success: false, message: 'Assigned order not found' });
    if (!canDriverDeliverOrder(order, req.deliveryPerson.id)) {
      return res.status(409).json({ success: false, message: 'This order is no longer awaiting delivery' });
    }

    const now = new Date().toISOString();
    const history = Array.isArray(order.status_history) ? [...order.status_history] : [];
    history.push({ status: 'Delivered', timestamp: now, updatedBy: req.deliveryPerson.name || 'Delivery person' });
    const { data: updated, error: updateError } = await supabase.from('orders').update({
      status: 'Delivered',
      status_history: history,
      updated_at: now
    }).eq('id', order.id)
      .eq('delivery_person_id', req.deliveryPerson.id)
      .eq('status', 'Shipped')
      .select('id, status, updated_at')
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updated) return res.status(409).json({ success: false, message: 'Order status changed; refresh and try again' });
    dispatchStatusEmail('order', 'Delivered', order);
    res.json({ success: true, order: updated });
  } catch (error) {
    console.error('Delivery completion error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not update delivery status' });
  }
});

app.patch('/api/delivery/returns/:id/status', requireAuth, requireDeliveryPerson, async (req, res) => {
  if (req.body?.status !== 'Item Received') {
    return res.status(400).json({
      success: false,
      message: 'Drivers may only mark scheduled return pickups as received'
    });
  }
  try {
    const { data: returnRequest, error: returnLookupError } = await supabase
      .from('return_requests')
      .select('id, order_id, status, status_history')
      .eq('id', req.params.id)
      .maybeSingle();
    if (returnLookupError) throw returnLookupError;
    if (!returnRequest) return res.status(404).json({ success: false, message: 'Return pickup not found' });

    const { data: order, error: orderLookupError } = await supabase.from('orders')
      .select('id, delivery_person_id, status, status_history, user_name, user_email, delivery')
      .eq('id', returnRequest.order_id)
      .eq('delivery_person_id', req.deliveryPerson.id)
      .maybeSingle();
    if (orderLookupError) throw orderLookupError;
    if (!order) return res.status(404).json({ success: false, message: 'Assigned return pickup not found' });
    if (!canDriverReceiveReturn(returnRequest, order, req.deliveryPerson.id)) {
      return res.status(409).json({ success: false, message: 'This return is no longer awaiting pickup' });
    }

    const now = new Date().toISOString();
    const returnHistory = Array.isArray(returnRequest.status_history)
      ? [...returnRequest.status_history]
      : [];
    returnHistory.push({
      status: 'Item Received',
      timestamp: now,
      updatedBy: req.deliveryPerson.name || 'Delivery person'
    });
    const { data: updatedReturn, error: returnUpdateError } = await supabase.from('return_requests').update({
      status: 'Item Received',
      status_history: returnHistory,
      updated_at: now
    }).eq('id', returnRequest.id)
      .eq('status', 'Pickup Scheduled')
      .select('id, status, status_history, updated_at')
      .maybeSingle();
    if (returnUpdateError) throw returnUpdateError;
    if (!updatedReturn) {
      return res.status(409).json({ success: false, message: 'Return status changed; refresh and try again' });
    }

    const orderHistory = Array.isArray(order.status_history) ? [...order.status_history] : [];
    orderHistory.push({
      status: 'Return Item Received',
      timestamp: now,
      updatedBy: req.deliveryPerson.name || 'Delivery person'
    });
    const { data: updatedOrder, error: orderUpdateError } = await supabase.from('orders').update({
      status: 'Return Item Received',
      status_history: orderHistory,
      updated_at: now
    }).eq('id', order.id)
      .eq('delivery_person_id', req.deliveryPerson.id)
      .eq('status', order.status)
      .select('id')
      .maybeSingle();
    if (orderUpdateError) throw orderUpdateError;
    if (!updatedOrder) {
      return res.status(409).json({ success: false, message: 'Order changed; refresh and try again' });
    }

    dispatchStatusEmail('return', 'Item Received', order);
    res.json({ success: true, returnRequest: updatedReturn });
  } catch (error) {
    console.error('Return pickup completion error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not update return pickup status' });
  }
});

app.patch('/api/admin/orders/:id/delivery-person', requireAdmin, async (req, res) => {
  try {
    const driverId = req.body?.deliveryPersonId;
    if (driverId !== null && (typeof driverId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(driverId))) {
      return res.status(400).json({ success: false, message: 'Choose a valid delivery account' });
    }

    const { data: order, error: lookupError } = await supabase.from('orders')
      .select('id, status')
      .eq('id', req.params.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!['Shipped', 'Delivered', 'Return Pickup Scheduled'].includes(order.status)) {
      return res.status(409).json({ success: false, message: 'Assign drivers only to shipped orders or active return pickups' });
    }

    if (driverId) {
      const { data: driver, error: driverError } = await supabase.from('users')
        .select('id')
        .eq('id', driverId)
        .eq('role', 'delivery')
        .eq('is_verified', true)
        .maybeSingle();
      if (driverError) throw driverError;
      if (!driver) return res.status(400).json({ success: false, message: 'Delivery account not found or inactive' });

      if (order.status !== 'Shipped') {
        const { data: scheduledReturn, error: returnError } = await supabase.from('return_requests')
          .select('id')
          .eq('order_id', order.id)
          .eq('status', 'Pickup Scheduled')
          .limit(1)
          .maybeSingle();
        if (returnError) throw returnError;
        if (!scheduledReturn) {
          return res.status(409).json({ success: false, message: 'This order has no scheduled return pickup' });
        }
      }
    }

    const { data: updated, error: updateError } = await supabase.from('orders')
      .update({ delivery_person_id: driverId, updated_at: new Date().toISOString() })
      .eq('id', order.id)
      .eq('status', order.status)
      .select('*')
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updated) return res.status(409).json({ success: false, message: 'Order changed; refresh and try again' });
    res.json({ success: true, order: formatOrder(updated) });
  } catch (error) {
    console.error('Delivery assignment error:', error.code || 'database error');
    res.status(500).json({ success: false, message: 'Could not assign delivery person' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Auth required' });
    const decoded = jwt.verify(token, jwtSecret);
    const userId = decoded.userId;

    const { data: user } = await supabase.from('users').select('role').eq('id', userId).single();
    const { data: admin } = await supabase.from('admins').select('id').eq('id', userId).single();
    const isAdmin = (user && user.role === 'admin') || admin;
    if (!isAdmin) return res.status(403).json({ success: false, message: 'Admin only' });

    const { status, search, page = 1, limit = 10 } = req.query;
    let query = supabase.from('orders').select('*');
    if (status && status !== 'all') query = query.eq('status', status);
    if (search) {
      query = query.or(`user_name.ilike.%${search}%,user_email.ilike.%${search}%,delivery->>phone.ilike.%${search}%`);
    }

    const { data: fetchedOrders, error } = await query.order('created_at', { ascending: false });
    if (error) return res.status(500).json({ success: false, message: 'Error' });

    const visibleOrders = (fetchedOrders || []).filter(isAdminOrderVisible);
    const parsedPage = Math.max(1, Number.parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
    const skip = (parsedPage - 1) * parsedLimit;
    const orders = visibleOrders.slice(skip, skip + parsedLimit);

    const { data: statusCounts, error: countsError } = await supabase
      .from('orders')
      .select('status, payment_method, status_history');
    if (countsError) return res.status(500).json({ success: false, message: 'Unable to load order counts' });
    const counts = {
      all: 0, Pending: 0, 'Payment Verification Pending': 0,
      'Payment Verified': 0, 'Payment Failed': 0, Confirmed: 0, Shipped: 0, Delivered: 0, Cancelled: 0
    };
    if (statusCounts) {
      statusCounts.filter(isAdminOrderVisible).forEach(item => {
        counts.all++;
        if (Object.prototype.hasOwnProperty.call(counts, item.status)) counts[item.status]++;
      });
    }

    res.json({
      success: true,
      orders: orders.map(order => ({
        ...formatOrder(order, true),
        shiprocketError: order.shiprocket_error || null
      })),
      pagination: {
        page: parsedPage, limit: parsedLimit,
        total: visibleOrders.length, pages: Math.ceil(visibleOrders.length / parsedLimit)
      },
      counts
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error' });
  }
});

// =============================================
// RETURN REQUESTS — OTP for COD, original PayU transaction for online payments
// =============================================
app.post('/api/returns/send-otp', requireAuth, otpRequestRateLimit, otpTargetRequestRateLimit, noStore, async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ success: false, message: 'Order ID required' });

    const { data: user } = await supabase
      .from('users')
      .select('id, name, phone, email')
      .eq('id', req.userId)
      .single();

    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (!user.phone) return res.status(400).json({ success: false, message: 'No phone on account' });

    const { data: order } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.user_id !== req.userId) {
      return res.status(403).json({ success: false, message: 'Not your order' });
    }
    if (order.status !== 'Delivered') {
      return res.status(400).json({ success: false, message: 'Only delivered orders can be returned' });
    }
    if ((order.payment_method || 'cod') !== 'cod') {
      return res.status(400).json({ success: false, message: 'Return flow is for COD orders only' });
    }

    const { data: existing } = await supabase
      .from('return_requests')
      .select('id, status')
      .eq('order_id', orderId)
      .maybeSingle();

    if (existing) {
      return res.status(400).json({
        success: false,
        message: `Return already ${existing.status.toLowerCase()} for this order`
      });
    }

    const history = Array.isArray(order.status_history) ? order.status_history : [];
    const delivered = [...history].reverse().find(e => e.status === 'Delivered');
    const deliveredAt = new Date(delivered?.timestamp || order.updated_at || order.created_at);
    if (Date.now() - deliveredAt.getTime() > 7 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ success: false, message: '7-day return window has expired' });
    }

    const otp = smsTestMode ? String(crypto.randomInt(100000, 1000000)) : '';
    const smsResult = await requestMobileOtp(user.phone, 'order-return', otp);
    if (!smsResult.sent && smsResult.reason !== 'test_mode_skip') {
      console.error(`Return OTP delivery failed: ${smsResult.reason}`);
      return res.status(502).json({ success: false, message: 'Could not send return verification code. Please try again later.' });
    }

    const { error: insertError } = await supabase.from('return_otps').upsert({
      user_id: req.userId,
      order_id: orderId,
      otp: smsResult.reason === 'test_mode_skip' ? hashOtp(otp) : smsResult.otpId,
      expires_at: smsResult.expiresAt,
      created_at: new Date().toISOString()
    }, { onConflict: 'user_id' });

    if (insertError) {
      console.error('Return OTP insert error:', insertError);
      return res.status(500).json({ success: false, message: 'Failed to generate OTP' });
    }

    const response = {
      success: true,
      message: 'OTP sent to your registered mobile',
      phone: user.phone,
      expiresAt: smsResult.expiresAt
    };
    if (smsTestMode) {
      response.otp = otp;
      response.devNote = 'SMS skipped (test mode). OTP shown for testing.';
    }
    res.json(response);
  } catch (error) {
    console.error('Return send-otp error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/returns/verify-otp', requireAuth, otpVerifyRateLimit, otpTargetVerifyRateLimit, noStore, async (req, res) => {
  try {
    const { otp, orderId } = req.body;
    if (!otp || !orderId) {
      return res.status(400).json({ success: false, message: 'OTP and orderId required' });
    }

    const { data: otpData, error } = await supabase
      .from('return_otps')
      .select('*')
      .eq('user_id', req.userId)
      .single();

    if (error || !otpData) {
      return res.status(400).json({ success: false, message: 'No OTP found. Request a new one.' });
    }
    if (otpData.order_id !== orderId) {
      return res.status(400).json({ success: false, message: 'OTP was generated for a different order' });
    }
    if (new Date() > new Date(otpData.expires_at)) {
      await supabase.from('return_otps').delete().eq('user_id', req.userId);
      return res.status(400).json({ success: false, message: 'OTP expired' });
    }
    const otpVerification = await verifyStoredOtp(otpData.otp, String(otp).trim());
    if (otpVerification.unavailable) {
      return res.status(502).json({ success: false, message: 'Mobile verification is temporarily unavailable' });
    }
    if (otpVerification.rateLimited) {
      return res.status(429).json({ success: false, message: 'Too many verification attempts. Request a new code.' });
    }
    if (!otpVerification.verified) {
      return res.status(400).json({ success: false, message: 'Invalid OTP' });
    }

    await supabase.from('return_otps').delete().eq('user_id', req.userId);

    const returnToken = jwt.sign(
      { userId: req.userId, orderId, purpose: 'return-request' },
      jwtSecret,
      { expiresIn: '15m' }
    );

    res.json({ success: true, message: 'OTP verified', returnToken });
  } catch (error) {
    console.error('Return verify-otp error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/returns', requireAuth, async (req, res) => {
  try {
    const { orderId, items, reason, description, returnToken, transactionId } = req.body;

    if (!orderId) {
      return res.status(400).json({ success: false, message: 'orderId required' });
    }
    if (!reason || !RETURN_REASONS.includes(reason)) {
      return res.status(400).json({ success: false, message: 'Valid return reason required' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Select at least one item to return' });
    }

    const { data: order } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.user_id !== req.userId) {
      return res.status(403).json({ success: false, message: 'Not your order' });
    }
    if (order.status !== 'Delivered') {
      return res.status(400).json({ success: false, message: 'Only delivered orders can be returned' });
    }
    const isOnlineOrder = order.payment_method === 'online';
    if (isOnlineOrder) {
      const suppliedTransactionId = String(transactionId || '').trim();
      if (!suppliedTransactionId || suppliedTransactionId !== order.reference_id) {
        return res.status(400).json({
          success: false,
          message: 'Enter the transaction ID shown for this order'
        });
      }
      if (!isOnlinePaymentVerified(order)) {
        return res.status(409).json({ success: false, message: 'This online payment is not verified yet' });
      }
      const verification = await verifyPayuTransaction(suppliedTransactionId);
      if (!verification.captured ||
          verification.amount.toFixed(2) !== Number(order.total).toFixed(2)) {
        return res.status(409).json({
          success: false,
          message: 'PayU could not verify the transaction for this order'
        });
      }
    } else {
      let decoded;
      try {
        decoded = jwt.verify(returnToken, jwtSecret);
      } catch {
        return res.status(401).json({ success: false, message: 'Return verification expired. Please verify OTP again.' });
      }
      if (decoded.purpose !== 'return-request' || decoded.userId !== req.userId || decoded.orderId !== orderId) {
        return res.status(401).json({ success: false, message: 'Invalid return token' });
      }
    }

    const history = Array.isArray(order.status_history) ? [...order.status_history] : [];
    const delivered = [...history].reverse().find(e => e.status === 'Delivered');
    const deliveredAt = new Date(delivered?.timestamp || order.updated_at || order.created_at);
    if (Date.now() - deliveredAt.getTime() > 7 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ success: false, message: '7-day return window has expired' });
    }

    const { data: existing } = await supabase
      .from('return_requests')
      .select('id, status')
      .eq('order_id', orderId)
      .maybeSingle();
    if (existing) {
      return res.status(400).json({
        success: false,
        message: `Return already ${existing.status.toLowerCase()} for this order`
      });
    }

    let bank = null;
    if (!isOnlineOrder) {
      const { data, error: bankError } = await supabase
        .from('bank_details')
        .select('*')
        .eq('user_id', req.userId)
        .maybeSingle();
      if (bankError) throw bankError;
      bank = data;
      if (!bank) {
        return res.status(400).json({
          success: false,
          message: 'Please add your bank details before requesting a COD return',
          requiresBankDetails: true
        });
      }
    }

    const orderItems = Array.isArray(order.items) ? order.items : [];
    const returnItems = [];
    const returnedQtyByProduct = new Map();

    for (const sel of items) {
      const pid = sel.productId || sel._id || sel.id;
      const qty = Number(sel.qty);
      const match = orderItems.find(i => (i.product_id || i._id || i.id) === pid);
      if (!match) {
        return res.status(400).json({ success: false, message: `Item ${pid} not in order` });
      }
      const alreadySelected = returnedQtyByProduct.get(pid) || 0;
      if (!Number.isSafeInteger(qty) || qty < 1 || alreadySelected + qty > (match.qty || 1)) {
        return res.status(400).json({
          success: false,
          message: `Invalid qty for ${match.name}. Max: ${Math.max(0, (match.qty || 1) - alreadySelected)}`
        });
      }
      returnedQtyByProduct.set(pid, alreadySelected + qty);
      const existingReturnItem = returnItems.find(item => item.productId === pid);
      if (existingReturnItem) existingReturnItem.qty += qty;
      else {
        returnItems.push({
          productId: match.product_id || match._id || match.id,
          name: match.name,
          price: Number(match.price) || 0,
          qty,
          image: match.image || match.imageUrl || ''
        });
      }
    }

    const refundBreakdown = calculateReturnRefund(returnItems, order.payment_method);
    if (refundBreakdown.refundAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Return deductions equal or exceed the selected items value. Select items with a higher refundable value.'
      });
    }

    const bankSnapshot = bank ? {
      accountHolderName: bank.account_holder_name,
      accountNumber: bank.account_number,
      ifscCode: bank.ifsc_code,
      bankName: bank.bank_name,
      upiId: bank.upi_id || null
    } : {};

    const now = new Date().toISOString();
    const { data: returnReq, error: insertErr } = await supabase
      .from('return_requests')
      .insert({
        order_id: orderId,
        user_id: req.userId,
        items: returnItems,
        reason,
        description: description || '',
        bank_details_snapshot: bankSnapshot,
        payment_transaction_id: isOnlineOrder ? order.reference_id : null,
        refund_amount: refundBreakdown.refundAmount,
        refund_subtotal: refundBreakdown.refundSubtotal,
        return_shipping_fee: refundBreakdown.returnShippingFee,
        payment_processing_fee: refundBreakdown.paymentProcessingFee,
        status: 'Pending',
        status_history: [{
          status: 'Pending',
          timestamp: now,
          updatedBy: 'Customer',
          note: `Return submitted. Refund ₹${refundBreakdown.refundAmount.toFixed(2)} after ₹${refundBreakdown.returnShippingFee.toFixed(2)} return delivery charge` +
            (refundBreakdown.paymentProcessingFee
              ? ` and ₹${refundBreakdown.paymentProcessingFee.toFixed(2)} PayU fee`
              : '')
        }],
        created_at: now,
        updated_at: now
      })
      .select()
      .single();

    if (insertErr) {
      console.error('Return insert error:', insertErr);
      if (insertErr.code === '23505') {
        return res.status(409).json({ success: false, message: 'A return request already exists for this order' });
      }
      return res.status(500).json({ success: false, message: 'Failed to create return request' });
    }

    history.push({
      status: 'Return Requested',
      timestamp: now,
      updatedBy: 'Customer',
      details: `Return request ${returnReq.id} created. Refund ₹${refundBreakdown.refundAmount.toFixed(2)}`
    });
    const { error: orderUpdateError } = await supabase.from('orders').update({
      status: 'Return Requested',
      status_history: history,
      updated_at: now
    }).eq('id', orderId);
    if (orderUpdateError) throw orderUpdateError;

    dispatchStatusEmail('return', 'Pending', order);
    console.log(`↩️ Return requested: order ${orderId}, refund ₹${refundBreakdown.refundAmount.toFixed(2)}`);

    res.status(201).json({
      success: true,
      message: 'Return request submitted successfully',
      returnRequest: formatReturnRequest(returnReq)
    });
  } catch (error) {
    console.error('Create return error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/returns', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('return_requests')
      .select('*')
      .eq('user_id', req.userId)
      .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ success: false, message: 'Error' });
    res.json({ success: true, returns: (data || []).map(formatReturnRequest) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.patch('/api/returns/:id/cancel', requireAuth, async (req, res) => {
  try {
    const { data: ret } = await supabase
      .from('return_requests')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (!ret) return res.status(404).json({ success: false, message: 'Return request not found' });
    if (ret.user_id !== req.userId) {
      return res.status(403).json({ success: false, message: 'Not your return request' });
    }
    if (ret.status !== 'Pending') {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel. Return is already ${ret.status}`
      });
    }

    const now = new Date().toISOString();
    const history = Array.isArray(ret.status_history) ? [...ret.status_history] : [];
    history.push({
      status: 'Cancelled',
      timestamp: now,
      updatedBy: 'Customer',
      note: 'Return request cancelled by user'
    });

    const { data: updated, error: returnCancelError } = await supabase
      .from('return_requests')
      .update({ status: 'Cancelled', status_history: history, updated_at: now })
      .eq('id', req.params.id)
      .eq('status', 'Pending')
      .select()
      .maybeSingle();
    if (returnCancelError) throw returnCancelError;
    if (!updated) return res.status(409).json({ success: false, message: 'Return status changed. Refresh and try again.' });

    const { data: order, error: orderLookupError } = await supabase
      .from('orders')
      .select('id, user_name, user_email, delivery, status_history')
      .eq('id', ret.order_id)
      .single();
    if (orderLookupError) throw orderLookupError;

    const oHistory = Array.isArray(order?.status_history) ? [...order.status_history] : [];
    oHistory.push({
      status: 'Return Cancelled',   // 👈 alag status
      timestamp: now,
      updatedBy: 'System',
      details: 'Return cancelled by customer — order reinstated to Delivered'
    });

    const { error: orderUpdateError } = await supabase.from('orders').update({
      status: 'Delivered',
      status_history: oHistory,
      updated_at: now
    }).eq('id', ret.order_id);
    if (orderUpdateError) throw orderUpdateError;

    dispatchStatusEmail('return', 'Cancelled', order);
    res.json({ success: true, message: 'Return cancelled', returnRequest: formatReturnRequest(updated) });
  } catch (error) {
    console.error('Cancel return error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/api/admin/returns', requireAdmin, async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    let query = supabase.from('return_requests').select('*', { count: 'exact' });
    if (status && status !== 'all') query = query.eq('status', status);

    const skip = (Number(page) - 1) * Number(limit);
    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(skip, skip + Number(limit) - 1);

    if (error) return res.status(500).json({ success: false, message: 'Error' });

    res.json({
      success: true,
      returns: (data || []).map(formatReturnRequest),
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total: count || data?.length || 0,
        pages: Math.ceil((count || data?.length || 0) / Number(limit))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.patch('/api/admin/returns/:id/status', requireAdmin, async (req, res) => {
  try {
    const { status, adminNote } = req.body;
    const valid = ['Pending', 'Approved', 'Rejected', 'Pickup Scheduled', 'Item Received', 'Refund Initiated', 'Refund Processing', 'Refunded', 'Cancelled'];
    if (!valid.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid return status' });
    }

    const { data: ret, error: returnLookupError } = await supabase
      .from('return_requests')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    if (returnLookupError) throw returnLookupError;
    if (!ret) return res.status(404).json({ success: false, message: 'Not found' });
    const isOnlineReturn = Boolean(ret.payment_transaction_id);

    if (status === 'Refunded' && isOnlineReturn) {
      if (ret.status === 'Refunded' && ret.refund_provider_status === 'success') {
        return res.json({
          success: true,
          message: 'PayU has already confirmed this refund.',
          returnRequest: formatReturnRequest(ret)
        });
      }
      if (!['Item Received', 'Refund Initiated', 'Refund Processing'].includes(ret.status)) {
        return res.status(409).json({
          success: false,
          message: `Cannot initiate a refund while the return is ${ret.status}.`
        });
      }

      if (ret.refund_request_token && ret.refund_provider_status !== 'failure') {
        const refreshed = await refreshPayuReturnRefund(ret);
        const latest = refreshed || ret;
        if (latest.status === 'Refunded') {
          return res.json({
            success: true,
            message: 'PayU confirmed the refund.',
            returnRequest: formatReturnRequest(latest)
          });
        }
        return res.status(202).json({
          success: true,
          message: 'Refund is still being processed by PayU. Check its status before taking further action.',
          returnRequest: formatReturnRequest(latest)
        });
      }

      const { data: order, error: orderError } = await supabase
        .from('orders')
        .select('*')
        .eq('id', ret.order_id)
        .maybeSingle();
      if (orderError) throw orderError;
      if (!order || order.payment_method !== 'online' ||
          order.reference_id !== ret.payment_transaction_id) {
        return res.status(409).json({
          success: false,
          message: 'The return does not match an online PayU order.'
        });
      }
      if (!isOnlinePaymentVerified(order)) {
        return res.status(409).json({
          success: false,
          message: 'The original PayU payment is not confirmed as captured.'
        });
      }
      const refundAmount = Number(ret.refund_amount);
      if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid refund amount on this return.' });
      }

      const verification = await verifyPayuTransaction(ret.payment_transaction_id);
      if (!verification.captured ||
          verification.amount.toFixed(2) !== Number(order.total).toFixed(2) ||
          refundAmount > verification.amount ||
          !verification.mihpayid) {
        return res.status(409).json({
          success: false,
          message: 'PayU could not verify the captured payment and refund amount for this order.'
        });
      }

      const token = crypto.randomBytes(11).toString('hex');
      const now = new Date().toISOString();
      const history = Array.isArray(ret.status_history) ? [...ret.status_history] : [];
      history.push({
        status: 'Refund Initiated',
        timestamp: now,
        updatedBy: 'Admin',
        note: adminNote || 'Automatic PayU refund requested'
      });
      let claimQuery = supabase
        .from('return_requests')
        .update({
          status: 'Refund Initiated',
          refund_amount: refundAmount,
          refund_request_token: token,
          refund_request_id: null,
          refund_mihpayid: verification.mihpayid,
          refund_provider_status: 'processing',
          refund_provider_message: 'Submitting refund request to PayU',
          refund_completed_at: null,
          admin_note: adminNote || ret.admin_note || null,
          status_history: history,
          updated_at: now
        })
        .eq('id', ret.id)
        .eq('status', ret.status);
      if (ret.refund_request_token) {
        claimQuery = claimQuery.eq('refund_request_token', ret.refund_request_token);
      } else {
        claimQuery = claimQuery.is('refund_request_token', null);
      }
      const { data: claimed, error: claimError } = await claimQuery.select().maybeSingle();
      if (claimError) throw claimError;
      if (!claimed) {
        return res.status(409).json({
          success: false,
          message: 'This return was updated by another request. Refresh and check its refund status.'
        });
      }
      if (ret.status !== 'Refund Initiated') {
        dispatchStatusEmail('return', 'Refund Initiated', order);
      }

      let payuResponse;
      try {
        const form = createPayuRefundForm({
          key: payuKey,
          salt: payuSalt,
          payuId: verification.mihpayid,
          token,
          amount: refundAmount,
          callbackUrl: payuRefundCallbackUrl
        });
        const { data } = await axios.post(getPayuPostServiceUrl(), form.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000
        });
        payuResponse = data;
      } catch (error) {
        console.error('PayU refund initiation outcome is unknown:', error.message);
        const { data: latest, error: latestError } = await supabase
          .from('return_requests')
          .select('*')
          .eq('id', claimed.id)
          .maybeSingle();
        if (latestError) throw latestError;
        if (latest && latest.status !== 'Refunded') {
          await appendOrderReturnStatus(
            ret.order_id,
            'Refund Initiated',
            'PayU refund request submitted; awaiting provider reconciliation'
          );
        }
        return res.status(202).json({
          success: true,
          message: 'PayU did not return a definitive response. The refund is held for reconciliation; check its status before retrying.',
          returnRequest: formatReturnRequest(latest || claimed)
        });
      }

      const accepted = Number(payuResponse?.status) === 1 ||
        String(payuResponse?.error_code || '') === '102';
      const refund = {
        requestId: String(payuResponse?.request_id || payuResponse?.txn_update_id || ''),
        token,
        mihpayid: verification.mihpayid,
        amount: refundAmount,
        status: accepted ? 'queued' : 'failure',
        message: String(payuResponse?.msg || payuResponse?.message || '').slice(0, 500)
      };
      const updatedReturn = await savePayuRefundProgress(claimed, refund);
      if (updatedReturn.status !== 'Refunded') {
        await appendOrderReturnStatus(
          ret.order_id,
          'Refund Initiated',
          'Automatic PayU refund submitted for processing'
        );
      }
      return res.json({
        success: true,
        message: accepted
          ? 'PayU accepted the refund request. It will show as Refunded only after PayU confirms completion.'
          : `PayU did not accept the refund request. ${refund.message || 'Check the provider status before retrying.'}`,
        returnRequest: formatReturnRequest(updatedReturn)
      });
    }

    const allowedTransitions = {
      Pending: ['Approved', 'Rejected', 'Cancelled'],
      Approved: ['Pickup Scheduled', 'Item Received', 'Rejected', 'Cancelled'],
      'Pickup Scheduled': ['Item Received', 'Cancelled'],
      'Item Received': ['Refund Initiated', 'Rejected', ...(isOnlineReturn ? ['Refunded'] : [])],
      'Refund Initiated': ['Refunded'],
      'Refund Processing': ['Refunded'],
      Refunded: [],
      Rejected: [],
      Cancelled: []
    };
    if (!allowedTransitions[ret.status]?.includes(status)) {
      return res.status(409).json({
        success: false,
        message: `Cannot change return from ${ret.status} to ${status}`
      });
    }

    const now = new Date().toISOString();
    const history = Array.isArray(ret.status_history) ? [...ret.status_history] : [];
    history.push({
      status,
      timestamp: now,
      updatedBy: 'Admin',
      note: adminNote || `Status changed to ${status}`
    });

    const orderStatusMap = {
      Pending: 'Return Requested',
      Approved: 'Return Approved',
      Rejected: 'Return Rejected',
      'Pickup Scheduled': 'Return Pickup Scheduled',
      'Item Received': 'Return Item Received',
      'Refund Initiated': 'Return Refund Initiated',
      Refunded: 'Return Refunded',
      Cancelled: 'Delivered'
    };

    const { data: updated, error: updateError } = await supabase
      .from('return_requests')
      .update({
        status,
        admin_note: adminNote || ret.admin_note || null,
        status_history: history,
        updated_at: now
      })
      .eq('id', req.params.id)
      .eq('status', ret.status)
      .select()
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updated) return res.status(409).json({ success: false, message: 'Return status changed. Refresh and try again.' });

    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, user_name, user_email, delivery, status_history')
      .eq('id', ret.order_id)
      .maybeSingle();
    if (orderError) throw orderError;
    const oHistory = Array.isArray(order?.status_history) ? [...order.status_history] : [];
    oHistory.push({
      status: `Return ${status}`,
      timestamp: now,
      updatedBy: 'Admin',
      details: adminNote || ''
    });
    const { error: orderUpdateError } = await supabase.from('orders').update({
      status: orderStatusMap[status] || `Return ${status}`,
      status_history: oHistory,
      updated_at: now
    }).eq('id', ret.order_id);
    if (orderUpdateError) throw orderUpdateError;

    if (ret.status !== status) dispatchStatusEmail('return', status, order);
    res.json({
      success: true,
      message: `Return ${status}`,
      returnRequest: formatReturnRequest(updated)
    });
  } catch (error) {
    console.error('Admin return status error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/admin/returns/:id/check-refund', requireAdmin, async (req, res) => {
  try {
    const { data: ret, error } = await supabase
      .from('return_requests')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!ret) return res.status(404).json({ success: false, message: 'Return request not found.' });
    if (!ret.payment_transaction_id || !ret.refund_request_token) {
      return res.status(409).json({ success: false, message: 'No PayU refund request is available to check.' });
    }
    if (ret.status === 'Refunded' && ret.refund_provider_status === 'success') {
      return res.json({
        success: true,
        message: 'PayU has confirmed this refund.',
        returnRequest: formatReturnRequest(ret)
      });
    }
    if (!['Refund Processing', 'Refund Initiated'].includes(ret.status)) {
      return res.status(409).json({
        success: false,
        message: `Cannot check a PayU refund while the return is ${ret.status}.`
      });
    }

    const updated = await refreshPayuReturnRefund(ret);
    if (!updated) {
      return res.status(202).json({
        success: true,
        message: 'PayU has not returned a refund request for this token yet. Check again later.',
        returnRequest: formatReturnRequest(ret)
      });
    }
    return res.status(updated.status === 'Refunded' ? 200 : 202).json({
      success: true,
      message: updated.status === 'Refunded'
        ? 'PayU confirmed the refund.'
        : `PayU refund status: ${updated.refund_provider_status || 'pending'}.`,
      returnRequest: formatReturnRequest(updated)
    });
  } catch (error) {
    console.error('PayU refund status check failed:', error.message);
    res.status(502).json({
      success: false,
      message: 'Could not verify the refund with PayU. No refund status was assumed.'
    });
  }
});

app.post('/api/payment/payu/refund-callback', async (req, res) => {
  try {
    const callback = req.method === 'GET' ? req.query : req.body;
    if (callback.key && String(callback.key) !== payuKey) {
      return res.status(401).send('Invalid merchant key');
    }
    const token = String(callback.token || callback.RefundToken || '');
    if (!token) return res.status(400).send('Missing refund token');

    const { data: ret, error } = await supabase
      .from('return_requests')
      .select('*')
      .eq('refund_request_token', token)
      .maybeSingle();
    if (error) throw error;
    if (!ret) return res.status(404).send('Refund request not found');

    const callbackMerchantTxnId = String(callback.merchantTxnId || callback.txnid || '').trim();
    if (!callbackMerchantTxnId || callbackMerchantTxnId !== ret.payment_transaction_id) {
      return res.status(409).send('Merchant transaction does not match');
    }
    if (callback.amt && Number(callback.amt).toFixed(2) !== Number(ret.refund_amount).toFixed(2)) {
      return res.status(409).send('Refund amount does not match');
    }
    const callbackRequestId = String(
      callback.request_id || callback.RequestID || callback.txn_update_id ||
      ret.refund_request_id || ''
    );
    if (!callbackRequestId) return res.status(400).send('Missing PayU refund request ID');
    if (ret.refund_request_id && callbackRequestId !== ret.refund_request_id) {
      return res.status(409).send('PayU refund request ID does not match');
    }

    const providerRefund = await getPayuRefundStatus(callbackRequestId);
    const refund = validatePayuRefundDetails(ret, providerRefund);
    if (!refund) return res.status(409).send('PayU refund status could not be matched');
    if (callback.mihpayid && String(callback.mihpayid).trim() !== refund.mihpayid) {
      return res.status(409).send('PayU payment ID does not match');
    }
    if (refund.status === 'success') {
      await finalizePayuReturnRefund(ret, refund);
    } else {
      await savePayuRefundProgress(ret, refund);
    }
    return res.status(200).send('OK');
  } catch (error) {
    console.error('PayU refund callback verification failed:', error.message);
    return res.status(503).send('Refund status verification unavailable');
  }
});

// =============================================
// HEALTH
// =============================================
app.get('/health', async (req, res) => {
  try {
    const { error } = await supabase.from('products').select('id').limit(1);
    res.status(error ? 503 : 200).json({
      status: error ? 'DEGRADED' : 'OK',
      application: 'OK',
      database: error ? 'DEGRADED' : 'OK'
    });
  } catch {
    res.status(503).json({
      status: 'DEGRADED',
      application: 'OK',
      database: 'DEGRADED'
    });
  }
});

app.get('/', (req, res) => {
  res.json({
    name: 'VELQRA API',
    status: 'running'
  });
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.use((err, req, res, next) => {
  const status = Number(err.status) || 500;
  if (status >= 500) console.error('Unhandled request error:', err.code || err.message);
  if (err.code === 'LIMIT_FILE_SIZE') {
    const isReviewPhoto = /^\/api\/products\/[^/]+\/reviews$/.test(req.path);
    return res.status(400).json({
      success: false,
      message: isReviewPhoto ? 'Review photo too large (max 5MB)' : 'Video too large (max 50MB)'
    });
  }
  res.status(err.status || 500).json({
    success: false,
    message: status >= 500 ? 'Internal server error' : err.message || 'Invalid request'
  });
});

ensureBootstrapAdmin().then(() => {
  app.listen(port, '0.0.0.0', () => {
    console.log(`🚀 VELQRA Server running on port ${port}`);
    console.log(`📍 Health: http://localhost:${port}/health`);
    console.log(`📁 Uploads: ${uploadsDir}`);
    console.log(`📱 OTPFlow: ${otpFlowApiKey ? 'Live' : (smsTestMode ? '🧪 Test Mode' : 'Not configured')}`);
    console.log(`📧 Email: ❌ DISABLED`);
    void reconcileFulfillmentOrders();
    const fulfillmentReconciliationTimer = setInterval(
      () => void reconcileFulfillmentOrders(),
      FULFILLMENT_RECONCILIATION_INTERVAL_MS
    );
    fulfillmentReconciliationTimer.unref();
  });
}).catch(error => {
  console.error('Admin account initialization failed:', error.code || 'database error');
  process.exitCode = 1;
});