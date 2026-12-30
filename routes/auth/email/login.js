import Router from 'express';
import { pool } from '../../../db/db.js';
import bcrypt from 'bcryptjs'
import { createAuthSession } from '../../../security/authSessions.js'
import { authRateLimit } from '../../../middleware/rateLimit.js'

const router = Router();

router.post('/api/auth/login', authRateLimit, async (req, res) => {
  console.log('LOGIN ROUTE...')
  try {
    const identifier = String(req.body?.email ?? req.body?.username ?? '').trim();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const isEmail = identifier.includes('@');
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!identifier) {
      return res.status(400).send({
        msg: 'Email or QikTag is required.',
        code: 801
      });
    }

    if (isEmail && !emailRegex.test(identifier)) {
      return res.status(400).send({
        msg: 'Invalid email format.',
        code: 801
      });
    }

    if (!password || password.length < 6) {
      return res.status(400).send({
        msg: 'Password must be at least 6 characters long.',
        code: 802
      });
    }

    const userQuery = isEmail
      ? `SELECT id, email, qiktag, name, avatar, intro, tags, is_pro, joined_at, password_hash, acc_status, disabled_until FROM users WHERE LOWER(email) = LOWER($1)`
      : `SELECT id, email, qiktag, name, avatar, intro, tags, is_pro, joined_at, password_hash, acc_status, disabled_until FROM users WHERE LOWER(qiktag) = LOWER($1)`;

    const { rows } = await pool.query(userQuery, [identifier]);

    if (!rows.length) {
      return res.status(404).send({
        code: 807
      });
    }

    const user = rows[0];
    const check = await bcrypt.compare(password, user.password_hash);

    if (!check) {
      return res.status(401).send({
        msg: 'Wrong password.',
        code: 803
      });
    }

    if (user.acc_status === 'disabled' && user.disabled_until && new Date(user.disabled_until).getTime() > Date.now()) {
      return res.status(423).json({ code: 808, msg: `This account is disabled until ${new Date(user.disabled_until).toISOString()}.` })
    }
    if (user.acc_status !== 'active' && user.acc_status !== 'disabled') {
      return res.status(403).json({ code: 809, msg: 'This account is unavailable.' })
    }

    if (user.acc_status === 'disabled') {
      await pool.query("UPDATE users SET acc_status = 'active', disabled_until = NULL WHERE id = $1", [user.id])
    }

    const { password_hash: _passwordHash, disabled_until: _disabledUntil, acc_status: _accountStatus, ...safeUser } = user;
    const session = await createAuthSession(pool, user.id, { deviceName: req.body?.deviceName, authMethod: 'password' })
    return res.status(200).send({
      user: safeUser,
      code: 200,
      ...session,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).send({
      msg: 'Something went wrong, try again.',
      code: 500
    });
  }
});

export default router
