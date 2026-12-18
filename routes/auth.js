const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../db');

const router = express.Router();
const SALT_ROUNDS = 10;

function generateAgentCode() {
  const randomDigits = crypto.randomInt(100000, 999999);
  return `AGT-${randomDigits}`;
}

router.post('/register-agent', async (req, res) => {
  const fullName = String(req.body.full_name || '').trim();
  const idNumber = String(req.body.id_number || '').trim();
  const phone = String(req.body.phone || '').trim();
  const pin = String(req.body.pin || '').trim();

  if (!fullName || !idNumber || !phone || !pin) {
    return res.status(400).json({
      message: 'full_name, id_number, phone, and pin are required.',
    });
  }

  try {
    const pinHash = await bcrypt.hash(pin, SALT_ROUNDS);
    const agentCode = generateAgentCode();
    const result = await pool.query(
      `INSERT INTO agents (agent_code, full_name, id_number, phone, pin_hash)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, agent_code, full_name, id_number, phone, float_balance, commission_balance, is_active, created_at`,
      [agentCode, fullName, idNumber, phone, pinHash]
    );
    const agent = result.rows[0];
    return res.status(201).json({
      ...agent,
      float_balance: Number(agent.float_balance),
      commission_balance: Number(agent.commission_balance),
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({
        message: 'An agent with that phone number, ID number, or agent code already exists.',
      });
    }
    console.error('Register agent error:', err);
    return res.status(500).json({ message: 'Failed to register agent.' });
  }
});

router.post('/login', async (req, res) => {
  const rawPhone = String(req.body.phone || '').trim();
  const rawAgentCode = String(req.body.agent_code || '').trim();
  const combinedIdentifier = String(
    req.body.identifier ||
      req.body.login ||
      req.body.loginId ||
      req.body.username ||
      req.body.phoneOrCode ||
      req.body.agentOrPhone ||
      ''
  ).trim();
  const pin = String(req.body.pin || '').trim();

  let phone = rawPhone;
  let agentCode = rawAgentCode;
  if (!phone && !agentCode && combinedIdentifier) {
    if (/^AGT-/i.test(combinedIdentifier)) {
      agentCode = combinedIdentifier.toUpperCase();
    } else {
      phone = combinedIdentifier;
    }
  }

  if ((!phone && !agentCode) || !pin) {
    return res.status(400).json({
      message: 'Provide phone or agent_code along with pin.',
    });
  }

  try {
    const queryText = agentCode
      ? `SELECT id, agent_code, full_name, id_number, phone, pin_hash, float_balance, commission_balance, is_active
         FROM agents WHERE UPPER(agent_code) = UPPER($1)`
      : `SELECT id, agent_code, full_name, id_number, phone, pin_hash, float_balance, commission_balance, is_active
         FROM agents WHERE phone = $1`;
    const identifier = agentCode || phone;
    const result = await pool.query(queryText, [identifier]);

    if (result.rowCount === 0) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const agent = result.rows[0];
    if (!agent.is_active) {
      return res.status(403).json({ message: 'Agent account is inactive.' });
    }

    const isMatch = await bcrypt.compare(pin, agent.pin_hash);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    return res.json({
      agent: {
        id: agent.id,
        agent_code: agent.agent_code,
        full_name: agent.full_name,
        id_number: agent.id_number,
        phone: agent.phone,
        float_balance: Number(agent.float_balance),
        commission_balance: Number(agent.commission_balance),
        is_active: agent.is_active,
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ message: 'Login failed.' });
  }
});

//customer register handler
router.post('/register', async (req, res) => {
  const fullName = String(req.body.full_name || '').trim();
  const idNumber = String(req.body.id_number || '').trim();
  const dob = String(req.body.dob || '').trim();
  const phone = String(req.body.phone || '').trim();
  const pin = String(req.body.pin || '').trim();

  if (!fullName || !idNumber || !phone || !pin) {
    return res.status(400).json({
      message: 'full_name, id_number, phone, and pin are required.',
    });
  }

  if (!/^\d{4,6}$/.test(pin)) {
    return res.status(400).json({
      message: 'PIN must be 4 to 6 digits.',
    });
  }

  try {
    const pinHash = await bcrypt.hash(pin, SALT_ROUNDS);

    const result = await pool.query(
      `INSERT INTO customers (full_name, id_number, dob, phone, pin_hash, wallet_balance, is_active)
       VALUES ($1, $2, $3, $4, $5, 0, true)
       RETURNING id, full_name, id_number, dob, phone, wallet_balance, is_active, created_at`,
      [fullName, idNumber, dob || null, phone, pinHash]
    );

    const customer = result.rows[0];
    return res.status(201).json({
      customer: {
        ...customer,
        wallet_balance: Number(customer.wallet_balance),
      },
      token: `cust-session-${customer.id}-${Date.now()}`,
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({
        message: 'A customer with that phone number or ID number already exists.',
      });
    }
    if (err.code === '42703') {
      console.error('Column mismatch on customers table:', err.message);
      return res.status(500).json({
        message: 'Customers table schema mismatch (check id_number/dob columns).',
      });
    }
    console.error('Register customer error:', err);
    return res.status(500).json({ message: 'Failed to register customer.' });
  }
});

//customer login handler

router.post('/customers/login', async (req, res) => {
  const identifier = String(
    req.body.identifier || req.body.phone || req.body.email || ''
  ).trim();
  const pin = String(req.body.pin || req.body.password || '').trim();

  if (!identifier || !pin) {
    return res.status(400).json({
      message: 'Provide phone or email along with pin.',
    });
  }

  try {
    const result = await pool.query(
      `SELECT id, full_name, phone, email, pin_hash, wallet_balance, is_active, created_at
       FROM customers
       WHERE phone = $1 OR LOWER(email) = LOWER($1)
       LIMIT 1`,
      [identifier]
    );

    if (result.rowCount === 0) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const customer = result.rows[0];
    if (!customer.is_active) {
      return res.status(403).json({ message: 'Customer account is inactive.' });
    }

    const isMatch = await bcrypt.compare(pin, customer.pin_hash);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    return res.json({
      customer: {
        id: customer.id,
        full_name: customer.full_name,
        phone: customer.phone,
        email: customer.email,
        wallet_balance: Number(customer.wallet_balance),
        is_active: customer.is_active,
      },
      token: `cust-session-${customer.id}-${Date.now()}`,
    });
  } catch (err) {
    console.error('Customer login error:', err);
    return res.status(500).json({ message: 'Customer login failed.' });
  }
});

module.exports = router;