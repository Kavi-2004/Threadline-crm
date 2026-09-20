const crypto = require('node:crypto');
const db = require('../db');
const { hashPassword, verifyPassword, signToken } = require('../lib/auth');

async function signup(body) {
  const { businessName, email, password } = body;
  if (!businessName || !email || !password) {
    return { status: 400, json: { error: 'businessName, email and password are all required' } };
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const existing = await db.get('SELECT id FROM users WHERE email = ?', [normalizedEmail]);
  if (existing) return { status: 409, json: { error: 'An account with that email already exists' } };

  const businessId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();

  await db.run('INSERT INTO businesses (id, name, created_at) VALUES (?, ?, ?)', [businessId, businessName.trim(), now]);
  await db.run(
    'INSERT INTO users (id, business_id, email, password_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [userId, businessId, normalizedEmail, hashPassword(password), 'pending', now]
  );

  // Do not create a normal user session until an administrator approves the account.
  return {
    status: 201,
    json: {
      pendingApproval: true,
      businessName: businessName.trim(),
      email: normalizedEmail,
      message: 'Registration successful. An administrator must approve your account before you can log in.'
    }
  };
}

async function login(body) {
  const { email, password } = body;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const user = await db.get('SELECT * FROM users WHERE email = ?', [normalizedEmail]);

  if (!user || !verifyPassword(password || '', user.password_hash)) {
    return { status: 401, json: { error: 'Invalid email or password' } };
  }

  const status = user.status || 'approved';
  if (status === 'pending') {
    return { status: 403, json: { error: 'Your account is waiting for administrator approval.' } };
  }
  if (status === 'rejected') {
    return { status: 403, json: { error: 'Your account registration was rejected by the administrator.' } };
  }
  if (status === 'disabled') {
    return { status: 403, json: { error: 'Your account has been disabled by the administrator.' } };
  }

  const business = await db.get('SELECT * FROM businesses WHERE id = ?', [user.business_id]);
  if (!business) return { status: 500, json: { error: 'Business account could not be found' } };

  const now = new Date().toISOString();
  await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', [now, user.id]);

  const token = signToken({
    userId: user.id,
    businessId: user.business_id,
    email: user.email,
    role: 'user'
  });

  return {
    status: 200,
    json: {
      token,
      role: 'user',
      businessId: business.id,
      businessName: business.name,
      email: user.email,
      userId: user.id,
      status
    }
  };
}

module.exports = { signup, login };
