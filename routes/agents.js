const crypto = require('crypto');
const express = require('express');
const pool = require('../db');
const router = express.Router();
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const PAYSTACK_CALLBACK_URL =
  process.env.PAYSTACK_CALLBACK_URL || 'http://localhost:4201/dashboard';
async function paystackRequest(path, method = 'GET', body = null) {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured in .env');
  }
  const response = await fetch(`https://api.paystack.co${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok || !data.status) {
    throw new Error(data.message || 'Paystack request failed');
  }
  return data.data;
}
async function creditTopupOnce(reference, verifiedAmountKes) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const topupRes = await client.query(
      `SELECT id, agent_id, amount, float_before, float_after
       FROM agent_float_topups
       WHERE reference = $1
       FOR UPDATE`,
      [reference]
    );
    if (topupRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return { found: false };
    }
    const topup = topupRes.rows[0];
    const expectedAmount = Number(topup.amount);
    if (
      verifiedAmountKes !== undefined &&
      Math.abs(Number(verifiedAmountKes) - expectedAmount) > 0.01
    ) {
      await client.query('ROLLBACK');
      throw new Error('Verified Paystack amount does not match top-up amount.');
    }
    const agentRes = await client.query(
      `SELECT id, agent_code, float_balance, commission_balance
       FROM agents
       WHERE id = $1
       FOR UPDATE`,
      [topup.agent_id]
    );
    const agent = agentRes.rows[0];
    const currentFloat = Number(agent.float_balance);
    const recordedBefore = Number(topup.float_before ?? currentFloat);
    const recordedAfter = Number(topup.float_after ?? recordedBefore);
    if (recordedAfter > recordedBefore + 0.001) {
      await client.query('COMMIT');
      return {
        found: true,
        alreadyCompleted: true,
        topupId: topup.id,
        agentId: agent.id,
        agentCode: agent.agent_code,
        amount: expectedAmount,
        floatBefore: recordedBefore,
        floatAfter: recordedAfter,
        floatBalance: currentFloat,
        commissionBalance: Number(agent.commission_balance),
      };
}
const floatAfter = Number((currentFloat + expectedAmount).toFixed(2));
    await client.query(
      `UPDATE agents
       SET float_balance = $1, updated_at = NOW()
       WHERE id = $2`,
      [floatAfter, agent.id]
    );
    await client.query(
      `UPDATE agent_float_topups
       SET float_before = $1, float_after = $2
       WHERE id = $3`,
      [currentFloat, floatAfter, topup.id]
    );
    await client.query('COMMIT');
    return {
      found: true,
      alreadyCompleted: false,
      topupId: topup.id,
      agentId: agent.id,
      agentCode: agent.agent_code,
      amount: expectedAmount,
      floatBefore: currentFloat,
      floatAfter,
      floatBalance: floatAfter,
      commissionBalance: Number(agent.commission_balance),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
// GET /api/agents/:id/ledger
router.get('/:id/ledger', async (req, res) => {
  const agentId = Number(req.params.id);
  if (!Number.isInteger(agentId) || agentId <= 0) {
    return res.status(400).json({ message: 'Valid agent id is required.' });
  }
  try {
    const agentRes = await pool.query(
      `SELECT id, agent_code, full_name, phone, float_balance, commission_balance
       FROM agents WHERE id = $1`,
      [agentId]
    );
    if (agentRes.rowCount === 0) {
      return res.status(404).json({ message: 'Agent not found.' });
    }
    const agent = agentRes.rows[0];
    const topupsRes = await pool.query(
      `SELECT id, reference, amount, source_channel, float_before, float_after, created_at
       FROM agent_float_topups
       WHERE agent_id = $1
       ORDER BY id DESC
       LIMIT 25`,
      [agentId]
    );
    let transactions = [];
    try {
      const txRes = await pool.query(
        `SELECT * FROM transactions WHERE agent_id = $1 ORDER BY id DESC LIMIT 25`,
        [agentId]
      );
      transactions = txRes.rows;
    } catch {
      transactions = [];
    }
    return res.json({
      agent_id: Number(agent.id),
      agent_code: agent.agent_code,
      float_balance: Number(agent.float_balance ?? 0),
      commission_balance: Number(agent.commission_balance ?? 0),
      topups: topupsRes.rows,
      transactions,
    });
  } catch (err) {
    console.error('Ledger error:', err);
    return res.status(500).json({ message: err.message || 'Failed to load agent ledger.' });
  }
});
// GET /api/agents/:id/withdrawals/pending
router.get('/:id/withdrawals/pending', async (req, res) => {
  const agentId = Number(req.params.id);
  if (!Number.isInteger(agentId) || agentId <= 0) {
    return res.status(400).json({ message: 'Valid agent id is required.' });
  }
  try {
    const txRes = await pool.query(
      `SELECT * FROM transactions
       WHERE agent_id = $1
         AND UPPER(COALESCE(type, '')) = 'WITHDRAWAL'
         AND UPPER(COALESCE(status, '')) = 'PENDING'
       ORDER BY id DESC`,
      [agentId]
    );
    return res.json(txRes.rows);
  } catch {
    return res.json([]);
  }
});
// POST /api/agents/:id/float-topup
router.post('/:id/float-topup', async (req, res) => {
  const agentId = Number(req.params.id);
  const amount = Number(req.body.amount);
  const sourceChannel = String(req.body.source_channel || 'MOBILE_MONEY').trim();
  const provider = String(req.body.provider || 'PAYSTACK').toUpperCase();
  const idempotencyKey = String(req.header('Idempotency-Key') || '').trim() || null;
  if (!Number.isInteger(agentId) || agentId <= 0) {
    return res.status(400).json({ message: 'Valid agent id is required.' });
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ message: 'Valid positive amount is required.' });
  }
  try {
    if (idempotencyKey) {
      const existingTopup = await pool.query(
        `SELECT id, reference, agent_id, amount, source_channel, float_before, float_after, created_at
         FROM agent_float_topups
         WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existingTopup.rowCount > 0) {
        const row = existingTopup.rows[0];
        const agentCheck = await pool.query(
          `SELECT agent_code, commission_balance FROM agents WHERE id = $1`,
          [row.agent_id]
        );
        return res.status(201).json({
          id: row.id,
          reference: row.reference,
          agent_id: Number(row.agent_id),
          agent_code: agentCheck.rows[0]?.agent_code || '',
          amount: Number(row.amount),
          source_channel: row.source_channel,
          float_before: Number(row.float_before),
          float_after: Number(row.float_after),
          commission_balance: Number(agentCheck.rows[0]?.commission_balance ?? 0),
          created_at: row.created_at,
          payment_status: 'PENDING',
        });
      }
    }
    const agentRes = await pool.query(
      `SELECT id, agent_code, full_name, phone, float_balance, commission_balance
       FROM agents WHERE id = $1`,
      [agentId]
    );
    if (agentRes.rowCount === 0) {
      return res.status(404).json({ message: 'Agent not found.' });
    }
    const agent = agentRes.rows[0];
    const floatBefore = Number(agent.float_balance);
    const reference = `FLT-${agentId}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const topupInsert = await pool.query(
      `INSERT INTO agent_float_topups (agent_id, amount, source_channel, reference, float_before, float_after, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $5, $6)
       RETURNING id, created_at`,
      [agentId, amount, sourceChannel, reference, floatBefore, idempotencyKey]
    );
    const topupRow = topupInsert.rows[0];
    let authorizationUrl = '';
    let accessCode = '';
    if (provider === 'PAYSTACK') {
      const cleanCode =
        String(agent.agent_code || agentId)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '') || String(agentId);
      const email = String(req.body.email || '').trim() || `agent.${cleanCode}@example.com`;
      const paystackInit = await paystackRequest('/transaction/initialize', 'POST', {
        email,
        amount: Math.round(amount * 100),
        currency: 'KES',
        reference,
        callback_url: PAYSTACK_CALLBACK_URL,
        metadata: {
          agent_id: agentId,
          agent_code: agent.agent_code,
          topup_id: topupRow.id,
          source_channel: sourceChannel,
        },
      });
      authorizationUrl = paystackInit.authorization_url || '';
      accessCode = paystackInit.access_code || '';
    }
    return res.status(201).json({
      id: topupRow.id,
      reference,
      agent_id: agentId,
      agent_code: agent.agent_code,
      amount,
      source_channel: sourceChannel,
      float_before: floatBefore,
      float_after: floatBefore,
      commission_balance: Number(agent.commission_balance),
      created_at: topupRow.created_at,
      payment_status: 'PENDING',
      authorization_url: authorizationUrl,
      access_code: accessCode,
    });
  } catch (err) {
    console.error('Float top-up error:', err);
    return res.status(500).json({ message: err.message || 'Failed to initiate float top-up.' });
  }
});
// GET /api/agents/:id/float-topup/:reference/verify
router.get('/:id/float-topup/:reference/verify', async (req, res) => {
  const agentId = Number(req.params.id);
  const reference = String(req.params.reference || '').trim();
  if (!Number.isInteger(agentId) || agentId <= 0 || !reference) {
    return res.status(400).json({ message: 'Valid agent id and reference are required.' });
  }
  try {
    const verification = await paystackRequest(
      `/transaction/verify/${encodeURIComponent(reference)}`,
      'GET'
    );
    if (verification.status !== 'success') {
      return res.json({
        status: verification.status || 'PENDING',
        reference,
        message: 'Payment is not completed yet on Paystack.',
      });
    }
    const amountKes = Number(verification.amount || 0) / 100;
    const result = await creditTopupOnce(reference, amountKes);
    if (!result.found) {
      return res.status(404).json({ message: 'Top-up reference not found.' });
    }
    return res.json({
      status: 'COMPLETED',
      reference,
      amount: result.amount,
      float_before: result.floatBefore,
      float_after: result.floatAfter,
      float_balance: result.floatBalance,
      commission_balance: result.commissionBalance,
      already_credited: result.alreadyCompleted,
    });
  } catch (err) {
    console.error('Verify float top-up error:', err);
    return res.status(500).json({ message: err.message || 'Failed to verify float top-up.' });
  }
});
// GET /api/agents/:agentId/float-topups
router.get('/:agentId/float-topups', async (req, res) => {
  const agentId = Number(req.params.agentId);
  if (!Number.isInteger(agentId) || agentId <= 0) {
    return res.status(400).json({ message: 'Invalid agent ID.' });
  }
  try {
    const result = await pool.query(
      'SELECT * FROM agent_float_topups WHERE agent_id = $1 ORDER BY created_at DESC, id DESC LIMIT 25',
      [agentId]
    );
    return res.json({ topups: result.rows });
  } catch (err) {
    console.error('Error loading float top-up history:', err);
    return res.status(500).json({ message: 'Failed to load float top-up history.' });
  }
});

module.exports = router;

