const db = require('../db');
const { verifyPassword, signToken } = require('../lib/auth');

const ADMIN_EMAIL = 'admin@gmail.com';
const ADMIN_PASSWORD = 'admin123';

async function login(body) {
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');

  if (email !== ADMIN_EMAIL || password !== ADMIN_PASSWORD) {
    return { status: 401, json: { error: 'Invalid administrator email or password' } };
  }

  return {
    status: 200,
    json: {
      token: signToken({ role: 'admin', email: ADMIN_EMAIL }),
      role: 'admin',
      email: ADMIN_EMAIL
    }
  };
}

async function listUsers() {
  const users = await db.all(`
    SELECT
      u.id,
      u.business_id,
      u.email,
      u.status,
      u.created_at,
      u.last_login_at,
      u.approved_at,
      u.rejected_at,
      u.disabled_at,
      b.name AS business_name
    FROM users u
    LEFT JOIN businesses b ON b.id = u.business_id
    ORDER BY u.created_at DESC
  `);

  return { status: 200, json: users };
}

async function updateUserStatus(userId, status) {
  if (!['approved', 'rejected', 'disabled'].includes(status)) {
    return { status: 400, json: { error: 'Status must be approved, rejected or disabled' } };
  }

  const user = await db.get('SELECT id, email, status FROM users WHERE id = ?', [userId]);
  if (!user) return { status: 404, json: { error: 'Registered user not found' } };

  const now = new Date().toISOString();

  if (status === 'approved') {
    await db.run(
      'UPDATE users SET status = ?, approved_at = ?, rejected_at = NULL, disabled_at = NULL WHERE id = ?',
      ['approved', now, userId]
    );
  } else if (status === 'rejected') {
    await db.run(
      'UPDATE users SET status = ?, rejected_at = ?, approved_at = NULL WHERE id = ?',
      ['rejected', now, userId]
    );
  } else {
    await db.run(
      'UPDATE users SET status = ?, disabled_at = ? WHERE id = ?',
      ['disabled', now, userId]
    );
  }

  const updated = await db.get(`
    SELECT
      u.id,
      u.business_id,
      u.email,
      u.status,
      u.created_at,
      u.last_login_at,
      u.approved_at,
      u.rejected_at,
      u.disabled_at,
      b.name AS business_name
    FROM users u
    LEFT JOIN businesses b ON b.id = u.business_id
    WHERE u.id = ?
  `, [userId]);

  return { status: 200, json: updated };
}

module.exports = { login, listUsers, updateUserStatus };
