const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const router = express.Router();
const pool = require('../db');

const WITHDRAWAL_TTL_MINUTES = 5;

function generateReference(prefix) {
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${Date.now()}-${rand}`;
}

function calculateWithdrawalPricing(amount) {
  const numericAmount = Number(amount);
  const charge = Number(Math.max(10, Math.min(250, numericAmount * 0.015)).toFixed(2));
  const agentCommission = Number((charge * 0.5).toFixed(2));
  return { charge, agentCommission };
}

/**
 * 1. POST /api/transactions/deposit
 * Agent deposits cash to a customer (phone).
 */
router.post('/deposit', async (req, res) => {
  const idempotencyKey = req.header('Idempotency-Key');
  const agentId = Number(req.body.agent_id || req.headers['x-agent-id']);
  const customerIdentifier = String(
    req.body.customer_identifier || req.body.phone || ''
  ).trim();
  const amount = Number(req.body.amount);

  if (!Number.isInteger(agentId) || agentId <= 0) {
    return res.status(400).json({ message: 'Valid agent_id is required.' });
  }
  if (!customerIdentifier) {
    return res.status(400).json({ message: 'Customer account number or phone is required.' });
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ message: 'Deposit amount must be greater than zero.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const existing = await client.query(
        `SELECT response_status, response_body
         FROM idempotency_keys
         WHERE idempotency_key = $1 AND endpoint = '/api/transactions/deposit'`,
        [idempotencyKey]
      );
      if (existing.rowCount > 0) {
        await client.query('COMMIT');
        return res
          .status(existing.rows[0].response_status || 200)
          .json(existing.rows[0].response_body);
      }
    }

    const customerRes = await client.query(
      `SELECT id, full_name, phone, wallet_balance
       FROM customers
       WHERE phone = $1
       FOR UPDATE`,
      [customerIdentifier]
    );
    if (customerRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Customer account not found.' });
    }

    const agentRes = await client.query(
      `SELECT id, agent_code, float_balance, commission_balance, is_active
       FROM agents
       WHERE id = $1
       FOR UPDATE`,
      [agentId]
    );
    if (agentRes.rowCount === 0 || !agentRes.rows[0].is_active) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Active agent not found.' });
    }

    const customer = customerRes.rows[0];
    const agent = agentRes.rows[0];
    const depositCommission = Number(Math.max(5, amount * 0.005).toFixed(2));

    const updatedAgent = await client.query(
      `UPDATE agents
       SET float_balance = float_balance - $1,
           commission_balance = commission_balance + $2,
           updated_at = NOW()
       WHERE id = $3 AND float_balance >= $1
       RETURNING float_balance, commission_balance`,
      [amount, depositCommission, agent.id]
    );

    if (updatedAgent.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Insufficient agency float for deposit.' });
    }

    const updatedCustomer = await client.query(
      `UPDATE customers
       SET wallet_balance = wallet_balance + $1
       WHERE id = $2
       RETURNING wallet_balance`,
      [amount, customer.id]
    );

    const reference = generateReference('DEP');
    const customerBalanceAfter = Number(updatedCustomer.rows[0].wallet_balance);
    const agentFloatAfter = Number(updatedAgent.rows[0].float_balance);

    const txRes = await client.query(
      `INSERT INTO transactions (
         reference, type, customer_id, agent_id, amount, charge, agent_commission,
         customer_balance_after, agent_float_after, agent_accepted, status, completed_at
       )
       VALUES ($1, 'DEPOSIT', $2, $3, $4, 0.00, $5, $6, $7, TRUE, 'COMPLETED', NOW())
       RETURNING *`,
      [
        reference,
        customer.id,
        agent.id,
        amount,
        depositCommission,
        customerBalanceAfter,
        agentFloatAfter,
      ]
    );

    const tx = txRes.rows[0];
    const responsePayload = {
      id: tx.id,
      reference: tx.reference,
      type: tx.type,
      customer_id: tx.customer_id,
      customer_name: customer.full_name,
      customer_phone: customer.phone,
      agent_id: tx.agent_id,
      amount: Number(tx.amount),
      charge: Number(tx.charge),
      agent_commission: Number(tx.agent_commission),
      customer_balance_after: customerBalanceAfter,
      agent_float_after: agentFloatAfter,
      status: tx.status,
      created_at: tx.created_at,
      completed_at: tx.completed_at,
    };

    if (idempotencyKey) {
      const requestHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ agentId, customerIdentifier, amount }))
        .digest('hex');

      await client.query(
        `INSERT INTO idempotency_keys (
           idempotency_key, endpoint, request_hash, response_status, response_body, expires_at
         )
         VALUES ($1, '/api/transactions/deposit', $2, 201, $3::jsonb, NOW() + interval '24 hours')
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [idempotencyKey, requestHash, JSON.stringify(responsePayload)]
      );
    }

    await client.query('COMMIT');
    return res.status(201).json(responsePayload);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Deposit error:', err);
    return res.status(500).json({ message: 'Failed to process deposit.' });
  } finally {
    client.release();
  }
});

/**
 * 2. GET /api/transactions/customer/:id
 * Fetch transaction history for a specific customer.
 */
router.get('/customer/:id', async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId) || customerId <= 0) {
    return res.status(400).json({ message: 'Valid customer ID is required.' });
  }

  try {
    const result = await pool.query(
      `SELECT id, reference, type, customer_id, agent_id, amount, charge,
              agent_commission, status, customer_balance_after, agent_float_after,
              created_at, completed_at
       FROM transactions
       WHERE customer_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [customerId]
    );
    return res.json(result.rows);
  } catch (err) {
    console.error('Fetch customer transactions error:', err);
    return res.status(500).json({ message: 'Failed to load customer transactions.' });
  }
});

/**
 * 3. GET /api/transactions/customer-lookup
 */
router.get('/customer-lookup', async (req, res) => {
  const phone = String(req.query.phone || '').trim();
  if (!phone) {
    return res.status(400).json({ message: 'Phone number is required.' });
  }

  try {
    const result = await pool.query(
      `SELECT id, full_name, phone, wallet_balance, is_active
       FROM customers
       WHERE phone = $1`,
      [phone]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Customer not found.' });
    }

    const row = result.rows[0];
    return res.status(200).json({
      id: row.id,
      full_name: row.full_name,
      phone: row.phone,
      wallet_balance: Number(row.wallet_balance),
      is_active: row.is_active,
    });
  } catch (err) {
    console.error('Customer lookup error:', err);
    return res.status(500).json({ message: 'Failed to look up customer.' });
  }
});

/**
 * 4. POST /api/transactions/withdrawals
 * Customer initiates a withdrawal request against an agent_code.
 */
router.post('/withdrawals', async (req, res) => {
  const customerId = Number(req.body.customer_id);
  const agentCode = String(req.body.agent_code || '').trim().toUpperCase();
  const amount = Number(req.body.amount);

  if (!Number.isInteger(customerId) || customerId <= 0) {
    return res.status(400).json({ message: 'Valid customer_id is required.' });
  }
  if (!agentCode) {
    return res.status(400).json({ message: 'Agent code is required.' });
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ message: 'Withdrawal amount must be greater than zero.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const custRes = await client.query(
      `SELECT id, wallet_balance FROM customers WHERE id = $1`,
      [customerId]
    );
    if (custRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Customer not found.' });
    }

    const agentRes = await client.query(
      `SELECT id, agent_code, full_name, phone, is_active
       FROM agents
       WHERE UPPER(agent_code) = $1`,
      [agentCode]
    );
    if (agentRes.rowCount === 0 || !agentRes.rows[0].is_active) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Active agent not found.' });
    }

    const agent = agentRes.rows[0];
    const { charge, agentCommission } = calculateWithdrawalPricing(amount);
    const totalDebit = Number((amount + charge).toFixed(2));

    if (Number(custRes.rows[0].wallet_balance) < totalDebit) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        message: `Insufficient balance. Need KES ${totalDebit.toFixed(2)} including fee.`,
      });
    }

    const reference = generateReference('WDR');
    const insertRes = await client.query(
      `INSERT INTO transactions (
         reference, type, customer_id, agent_id, amount, charge, agent_commission,
         agent_accepted, status, expires_at
       )
       VALUES (
         $1, 'WITHDRAWAL', $2, $3, $4, $5, $6,
         TRUE, 'PENDING', NOW() + ($7 || ' minutes')::interval
       )
       RETURNING *`,
      [
        reference,
        customerId,
        agent.id,
        amount,
        charge,
        agentCommission,
        WITHDRAWAL_TTL_MINUTES,
      ]
    );

    await client.query('COMMIT');
    const tx = insertRes.rows[0];
    const numericAmount = Number(tx.amount);
    const numericCharge = Number(tx.charge);

    return res.status(201).json({
      ...tx,
      amount: numericAmount,
      charge: numericCharge,
      total_deduction: Number((numericAmount + numericCharge).toFixed(2)),
      agent_commission: Number(tx.agent_commission),
      agent_code: agent.agent_code,
      agent_name: agent.full_name,
      agent_phone: agent.phone,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Create withdrawal error:', err);
    return res.status(500).json({ message: 'Failed to initiate withdrawal.' });
  } finally {
    client.release();
  }
});

/**
 * 5. POST /api/transactions/:id/agent-response
 */
router.post('/:id/agent-response', async (req, res) => {
  const txId = Number(req.params.id);
  const action = String(req.body.action || '').toUpperCase();

  if (!Number.isInteger(txId) || txId <= 0) {
    return res.status(400).json({ message: 'Invalid transaction ID.' });
  }
  if (!['ACCEPT', 'DECLINE'].includes(action)) {
    return res.status(400).json({ message: 'Action must be ACCEPT or DECLINE.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const txRes = await client.query(
      `SELECT *
       FROM transactions
       WHERE id = $1 AND type = 'WITHDRAWAL'
       FOR UPDATE`,
      [txId]
    );
    if (txRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Withdrawal request not found.' });
    }

    const tx = txRes.rows[0];
    if (tx.status !== 'PENDING') {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: `Transaction is already ${tx.status}.` });
    }

    if (tx.expires_at && new Date(tx.expires_at) <= new Date()) {
      await client.query(
        `UPDATE transactions SET status = 'EXPIRED' WHERE id = $1`,
        [txId]
      );
      await client.query('COMMIT');
      return res.status(410).json({ message: 'Withdrawal request has expired.' });
    }

    const updated =
      action === 'ACCEPT'
        ? await client.query(
            `UPDATE transactions
             SET agent_accepted = TRUE
             WHERE id = $1
             RETURNING *`,
            [txId]
          )
        : await client.query(
            `UPDATE transactions
             SET agent_accepted = FALSE, status = 'DECLINED'
             WHERE id = $1
             RETURNING *`,
            [txId]
          );

    await client.query('COMMIT');
    const row = updated.rows[0];
    return res.json({
      ...row,
      amount: Number(row.amount),
      charge: Number(row.charge),
      agent_commission: Number(row.agent_commission),
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Agent response error:', err);
    return res.status(500).json({ message: 'Failed to record agent response.' });
  } finally {
    client.release();
  }
});

/**
 * 6. POST /api/transactions/:id/confirm-pin
 */
router.post('/:id/confirm-pin', async (req, res) => {
  const txId = Number(req.params.id);
  const pin = String(req.body.pin || '');

  if (!Number.isInteger(txId) || txId <= 0) {
    return res.status(400).json({ message: 'Invalid transaction ID.' });
  }
  if (!pin) {
    return res.status(400).json({ message: 'Customer PIN is required.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const txRes = await client.query(
      `SELECT *
       FROM transactions
       WHERE id = $1 AND type = 'WITHDRAWAL'
       FOR UPDATE`,
      [txId]
    );
    if (txRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Withdrawal transaction not found.' });
    }

    const tx = txRes.rows[0];
    if (tx.status !== 'PENDING') {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: `Withdrawal is ${tx.status}.` });
    }

    if (tx.expires_at && new Date(tx.expires_at) <= new Date()) {
      await client.query(
        `UPDATE transactions SET status = 'EXPIRED' WHERE id = $1`,
        [txId]
      );
      await client.query('COMMIT');
      return res.status(410).json({ message: 'Withdrawal request expired.' });
    }

    await client.query(
      `UPDATE transactions SET agent_accepted = TRUE WHERE id = $1`,
      [txId]
    );

    const custRes = await client.query(
      `SELECT id, wallet_balance, pin_hash
       FROM customers
       WHERE id = $1
       FOR UPDATE`,
      [tx.customer_id]
    );
    const agentRes = await client.query(
      `SELECT id, float_balance, commission_balance
       FROM agents
       WHERE id = $1
       FOR UPDATE`,
      [tx.agent_id]
    );

    const customer = custRes.rows[0];
    const agent = agentRes.rows[0];

    if (!customer || !customer.pin_hash) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Customer PIN is not configured.' });
    }

    const pinValid = await bcrypt.compare(pin, customer.pin_hash);
    if (!pinValid) {
      await client.query('ROLLBACK');
      return res.status(401).json({ message: 'Invalid PIN.' });
    }

    const amount = Number(tx.amount);
    const charge = Number(tx.charge);
    const commission = Number(tx.agent_commission);
    const totalCustomerDebit = Number((amount + charge).toFixed(2));

    const updatedCustomer = await client.query(
      `UPDATE customers
       SET wallet_balance = wallet_balance - $1
       WHERE id = $2 AND wallet_balance >= $1
       RETURNING wallet_balance`,
      [totalCustomerDebit, customer.id]
    );

    if (updatedCustomer.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Insufficient customer balance to cover amount and fee.' });
    }

    const updatedAgent = await client.query(
      `UPDATE agents
       SET float_balance = float_balance + $1,
           commission_balance = commission_balance + $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING float_balance, commission_balance`,
      [amount, commission, agent.id]
    );

    const customerBalanceAfter = Number(updatedCustomer.rows[0].wallet_balance);
    const agentFloatAfter = Number(updatedAgent.rows[0].float_balance);

    const completedTx = await client.query(
      `UPDATE transactions
       SET status = 'COMPLETED',
           customer_balance_after = $1,
           agent_float_after = $2,
           completed_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [customerBalanceAfter, agentFloatAfter, tx.id]
    );

    await client.query('COMMIT');
    const row = completedTx.rows[0];
    return res.json({
      ...row,
      amount: Number(row.amount),
      charge: Number(row.charge),
      agent_commission: Number(row.agent_commission),
      customer_balance_after: customerBalanceAfter,
      agent_float_after: agentFloatAfter,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Confirm PIN error:', err);
    return res.status(500).json({ message: 'Failed to confirm withdrawal.' });
  } finally {
    client.release();
  }
});

/**
 * 7. POST /api/transactions/send-money
 */
router.post('/send-money', async (req, res) => {
  const senderPhone = String(req.body.sender_phone || '').trim();
  const recipientPhone = String(req.body.recipient_phone || '').trim();
  const pin = String(req.body.pin || '').trim();
  const amount = Number(req.body.amount);
  const note = String(req.body.note || '').trim() || null;

  if (!senderPhone || !recipientPhone || !pin || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      message: 'Valid sender_phone, recipient_phone, pin, and positive amount are required.',
    });
  }

  if (senderPhone === recipientPhone) {
    return res.status(400).json({
      message: 'Recipient phone number must be different from your own.',
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const senderRes = await client.query(
      `SELECT id, full_name, phone, wallet_balance, pin_hash, is_active
       FROM customers
       WHERE phone = $1
       FOR UPDATE`,
      [senderPhone]
    );

    if (senderRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Sender account not found.' });
    }

    const sender = senderRes.rows[0];
    if (sender.is_active === false) {
      await client.query('ROLLBACK');
      return res.status(403).json({ message: 'Sender account is inactive.' });
    }

    const pinMatches = await bcrypt.compare(pin, sender.pin_hash);
    if (!pinMatches) {
      await client.query('ROLLBACK');
      return res.status(401).json({ message: 'Invalid security PIN.' });
    }

    if (Number(sender.wallet_balance) < amount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Insufficient wallet balance.' });
    }

    const recipientRes = await client.query(
      `SELECT id, full_name, phone, wallet_balance, is_active
       FROM customers
       WHERE phone = $1
       FOR UPDATE`,
      [recipientPhone]
    );

    if (recipientRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Recipient customer account not found.' });
    }

    const recipient = recipientRes.rows[0];
    if (recipient.is_active === false) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Recipient account is inactive.' });
    }

    const updatedSenderRes = await client.query(
      `UPDATE customers
       SET wallet_balance = wallet_balance - $1
       WHERE id = $2
       RETURNING id, full_name, phone, wallet_balance, is_active`,
      [amount, sender.id]
    );

    await client.query(
      `UPDATE customers
       SET wallet_balance = wallet_balance + $1
       WHERE id = $2`,
      [amount, recipient.id]
    );

    await client.query('COMMIT');

    const updatedSender = {
      ...updatedSenderRes.rows[0],
      wallet_balance: Number(updatedSenderRes.rows[0].wallet_balance),
    };

    return res.status(200).json({
      message: `Sent KES ${amount.toFixed(2)} to ${recipient.full_name} (${recipient.phone}).`,
      customer: updatedSender,
      transaction: {
        type: 'SEND_MONEY',
        amount,
        recipient_phone: recipient.phone,
        recipient_name: recipient.full_name,
        note,
        balance_after: updatedSender.wallet_balance,
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Send money error:', err);
    return res.status(500).json({ message: 'Failed to send money.' });
  } finally {
    client.release();
  }
});

/**
 * 8. POST /api/transactions/pay-bill
 */
router.post('/pay-bill', async (req, res) => {
  const phone = String(req.body.phone || '').trim();
  const billerName = String(req.body.biller_name || '').trim();
  const paybillNumber = String(req.body.paybill_number || '').trim();
  const accountReference = String(req.body.account_reference || '').trim();
  const pin = String(req.body.pin || '').trim();
  const amount = Number(req.body.amount);

  if (
    !phone ||
    !paybillNumber ||
    !accountReference ||
    !pin ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return res.status(400).json({
      message: 'Valid phone, paybill_number, account_reference, pin, and positive amount are required.',
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const custRes = await client.query(
      `SELECT id, full_name, phone, wallet_balance, pin_hash, is_active
       FROM customers
       WHERE phone = $1
       FOR UPDATE`,
      [phone]
    );

    if (custRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Customer account not found.' });
    }

    const customer = custRes.rows[0];
    if (customer.is_active === false) {
      await client.query('ROLLBACK');
      return res.status(403).json({ message: 'Customer account is inactive.' });
    }

    const pinMatches = await bcrypt.compare(pin, customer.pin_hash);
    if (!pinMatches) {
      await client.query('ROLLBACK');
      return res.status(401).json({ message: 'Invalid security PIN.' });
    }

    if (Number(customer.wallet_balance) < amount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Insufficient wallet balance.' });
    }

    const updatedRes = await client.query(
      `UPDATE customers
       SET wallet_balance = wallet_balance - $1
       WHERE id = $2
       RETURNING id, full_name, phone, wallet_balance, is_active`,
      [amount, customer.id]
    );

    await client.query('COMMIT');

    const updatedCustomer = {
      ...updatedRes.rows[0],
      wallet_balance: Number(updatedRes.rows[0].wallet_balance),
    };

    return res.status(200).json({
      message: `Paid KES ${amount.toFixed(2)} to ${billerName || paybillNumber} (Acc: ${accountReference}).`,
      customer: updatedCustomer,
      transaction: {
        type: 'PAY_BILL',
        amount,
        biller_name: billerName || paybillNumber,
        paybill_number: paybillNumber,
        account_reference: accountReference,
        balance_after: updatedCustomer.wallet_balance,
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Pay bill error:', err);
    return res.status(500).json({ message: 'Failed to process bill payment.' });
  } finally {
    client.release();
  }
});

/**
 * 9. GET /api/transactions/:id
 * Placed after named routes (/customer/:id, /customer-lookup) so named paths are not shadowed.
 */
router.get('/:id', async (req, res) => {
  const txId = Number(req.params.id);
  if (!Number.isInteger(txId) || txId <= 0) {
    return res.status(400).json({ message: 'Invalid transaction ID.' });
  }

  try {
    const result = await pool.query(
      `SELECT * FROM transactions WHERE id = $1`,
      [txId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Transaction not found.' });
    }

    const row = result.rows[0];
    return res.status(200).json({
      ...row,
      amount: Number(row.amount),
      charge: Number(row.charge),
      agent_commission: Number(row.agent_commission),
      customer_balance_after:
        row.customer_balance_after !== null && row.customer_balance_after !== undefined
          ? Number(row.customer_balance_after)
          : undefined,
      agent_float_after:
        row.agent_float_after !== null && row.agent_float_after !== undefined
          ? Number(row.agent_float_after)
          : undefined,
    });
  } catch (err) {
    console.error('Get transaction error:', err);
    return res.status(500).json({ message: 'Failed to fetch transaction.' });
  }
});

module.exports = router;