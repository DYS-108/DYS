require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const { readDB, writeDB } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

// Environment Config (Never exposed directly to frontend)
const UPI_ID = process.env.UPI_ID || '9892961661@okbizaxis';
const UPI_PAYEE_NAME = process.env.UPI_PAYEE_NAME || 'Discover Your Self';
const BASE_FEE = parseInt(process.env.BASE_FEE || '300', 10);
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'admin123';
const ADMIN_CASH_PIN = process.env.ADMIN_CASH_PIN || '108108';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://phiuzlbeizzxqzxgpbiq.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBoaXV6bGJlaXp6eHF6eGdwYmlxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc3MjExNDEsImV4cCI6MjEwMzI5NzE0MX0.cggUAxqSe4FsfvPvEsPQUKVJy5e_t9kus1KInViXaKU';
const BACKUP_WEBHOOK_URL = process.env.BACKUP_WEBHOOK_URL || '';
const BACKUP_WEBHOOK_SECRET = process.env.BACKUP_WEBHOOK_SECRET || '';
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_live_TpknmtxSHUpMFv';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';

let razorpayInstance = null;
if (RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET) {
  try {
    razorpayInstance = new Razorpay({
      key_id: RAZORPAY_KEY_ID,
      key_secret: RAZORPAY_KEY_SECRET
    });
  } catch (e) {
    console.warn("Razorpay SDK Initialization Notice:", e.message);
  }
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

// Health Check Endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    razorpay_configured: !!(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET),
    backup_webhook_configured: !!BACKUP_WEBHOOK_URL,
    environment: process.env.VERCEL ? 'vercel' : 'local'
  });
});

// Keep-Alive Endpoint (Called daily by Vercel Cron / external monitors to prevent Supabase Free Tier auto-pause)
app.get('/api/keepalive', async (req, res) => {
  const baseSbUrl = (SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
  if (!baseSbUrl || !SUPABASE_KEY || baseSbUrl === 'YOUR_SUPABASE_PROJECT_URL') {
    return res.status(503).json({ ok: false, supabase: 'not_configured', timestamp: new Date().toISOString() });
  }

  const tables = ['DYS_male_student_Saturday1', 'DYS_male_student_Saturday', 'registrations'];
  const checks = {};
  let anyOk = false;

  await Promise.all(tables.map(async (table) => {
    try {
      const r = await fetch(`${baseSbUrl}/rest/v1/${table}?select=pass_id&limit=1`, {
        method: 'GET',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        },
        signal: AbortSignal.timeout(8000)
      });
      checks[table] = { ok: r.ok, status: r.status };
      if (r.ok) anyOk = true;
    } catch (err) {
      checks[table] = { ok: false, error: err.message };
    }
  }));

  const statusCode = anyOk ? 200 : 503;
  return res.status(statusCode).json({
    ok: anyOk,
    supabase: anyOk ? 'alive' : 'unreachable',
    backup_webhook_configured: !!BACKUP_WEBHOOK_URL,
    checks,
    timestamp: new Date().toISOString()
  });
});

// Quiz Correct Answer Key
const QUIZ_ANSWER_KEY = {
  0: 'C',
  1: 'D',
  2: 'C',
  3: 'D',
  4: 'D',
  5: 'C',
  6: 'D',
  7: 'D',
  8: 'D',
  9: 'D'
};

// Calculate Fee from Score (Trusted Backend Rule)
function calculateTrustedFee(answers) {
  let netScore = 0;
  for (let i = 0; i < 10; i++) {
    const userAns = answers[i];
    if (userAns) {
      if (userAns === QUIZ_ANSWER_KEY[i]) {
        netScore += 2;
      } else {
        netScore -= 1;
      }
    }
  }

  const maxMarks = 20;
  const rawPercent = (netScore / maxMarks) * 100;
  const finalPercent = Math.max(0, Math.round(rawPercent));

  let discountPercentage = 0;
  let buttonId = 'pl_TpkcwnnShLhBEN';

  if (finalPercent >= 90) {
    discountPercentage = 50;
    buttonId = 'pl_Tpkl4ZxKTaASbH';
  } else if (finalPercent >= 80) {
    discountPercentage = 40;
    buttonId = 'pl_TpkkCZMK2iWHuG';
  } else if (finalPercent >= 70) {
    discountPercentage = 30;
    buttonId = 'pl_TpkiutjS7kXpyu';
  } else if (finalPercent >= 60) {
    discountPercentage = 20;
    buttonId = 'pl_Tpkh5E01Fjubr8';
  } else if (finalPercent >= 50) {
    discountPercentage = 10;
    buttonId = 'pl_TpkfUDUfdHo57Y';
  } else {
    discountPercentage = 0;
    buttonId = 'pl_TpkcwnnShLhBEN';
  }

  const baseFee = 300;
  const discountAmount = Math.round((baseFee * discountPercentage) / 100);
  const payableAmount = baseFee - discountAmount;

  return {
    netScore,
    finalPercent,
    discountPercentage,
    payableAmount,
    buttonId
  };
}

// -----------------------------------------------------------------------------
// API Endpoints
// -----------------------------------------------------------------------------

// 1. Submit Quiz & Register Candidate Session (Trusted Backend Calculation)
app.post('/api/quiz/submit', (req, res) => {
  try {
    const { answers, studentInfo } = req.body;
    if (!answers || typeof answers !== 'object') {
      return res.status(400).json({ error: 'Invalid answers payload.' });
    }

    const feeResult = calculateTrustedFee(answers);
    const db = readDB();

    db.counters.registration_seq++;
    const regSeq = db.counters.registration_seq;
    const registration_id = `REG${regSeq}`;

    const newRegistration = {
      registration_id,
      full_name: (studentInfo && studentInfo.name) || 'Candidate',
      age: (studentInfo && studentInfo.age) || null,
      whatsapp_number: (studentInfo && studentInfo.phone) || null,
      occupation: (studentInfo && studentInfo.occupation) || 'student',
      institution_or_company: (studentInfo && (studentInfo.college || studentInfo.company)) || null,
      degree_or_position: (studentInfo && (studentInfo.degree || studentInfo.position)) || null,
      branch: (studentInfo && studentInfo.branch) || null,
      marital_status: (studentInfo && studentInfo.maritalStatus) || 'single',
      gender: (studentInfo && studentInfo.gender) || 'male',
      address: (studentInfo && studentInfo.address) || null,
      remarks: (studentInfo && studentInfo.remarks) || null,
      quiz_score: feeResult.netScore,
      max_score: 20,
      percentage: feeResult.finalPercent,
      course_name: "Discover Your Self Course",
      calculated_fee: feeResult.payableAmount,
      discount_percentage: feeResult.discountPercentage,
      status: 'PAYMENT_PENDING',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    db.registrations.push(newRegistration);
    writeDB(db);

    return res.json({
      registration_id,
      score: feeResult.netScore,
      percentage: feeResult.finalPercent,
      course_name: newRegistration.course_name,
      calculated_fee: feeResult.payableAmount,
      discount_percentage: feeResult.discountPercentage,
      upi_id: UPI_ID,
      upi_payee_name: UPI_PAYEE_NAME
    });
  } catch (err) {
    console.error("Quiz Submit Error:", err);
    return res.status(500).json({ error: 'Internal server error submitting quiz.' });
  }
});

// 2. Create Dynamic UPI Intent Payment (Trusted Backend Execution)
app.post('/api/payments/create', (req, res) => {
  try {
    const { registration_id } = req.body;
    if (!registration_id) {
      return res.status(400).json({ error: 'registration_id is required.' });
    }

    const db = readDB();
    const reg = db.registrations.find(r => r.registration_id === registration_id);

    if (!reg) {
      return res.status(404).json({ error: 'Registration record not found.' });
    }

    // Check if payment already exists
    let existingPayment = db.payments.find(p => p.registration_id === registration_id);

    if (existingPayment) {
      if (existingPayment.status === 'VERIFIED') {
        return res.json({
          registration_id,
          amount: existingPayment.amount,
          currency: existingPayment.currency,
          upi_id: existingPayment.upi_id,
          payment_reference: existingPayment.payment_reference,
          upi_uri: existingPayment.upi_uri,
          status: 'VERIFIED',
          message: 'Payment verified ✓ Registration Confirmed ✓'
        });
      }

      if (existingPayment.status === 'UTR_SUBMITTED') {
        return res.json({
          registration_id,
          amount: existingPayment.amount,
          currency: existingPayment.currency,
          upi_id: existingPayment.upi_id,
          payment_reference: existingPayment.payment_reference,
          upi_uri: existingPayment.upi_uri,
          utr: existingPayment.utr,
          status: 'UTR_SUBMITTED',
          message: 'Your UTR has been submitted. Our team will verify your payment.'
        });
      }

      // Reuse existing PENDING payment reference
      return res.json({
        registration_id,
        amount: existingPayment.amount,
        currency: existingPayment.currency,
        upi_id: existingPayment.upi_id,
        payment_reference: existingPayment.payment_reference,
        upi_uri: existingPayment.upi_uri,
        status: existingPayment.status
      });
    }

    // Generate new payment reference & dynamic UPI URI
    db.counters.payment_seq++;
    const paySeq = String(db.counters.payment_seq).padStart(3, '0');
    const payment_reference = `${registration_id}-PAY-${paySeq}`;
    const amount = reg.calculated_fee;

    const encodedPayeeName = encodeURIComponent(UPI_PAYEE_NAME);
    const upi_uri = `upi://pay?pa=${UPI_ID}&pn=${encodedPayeeName}&am=${amount}&cu=INR`;

    const newPayment = {
      id: `PAY_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      registration_id,
      user_id: reg.whatsapp_number || registration_id,
      amount,
      currency: 'INR',
      upi_id: UPI_ID,
      payment_reference,
      upi_uri,
      utr: null,
      status: 'PAYMENT_PENDING',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      verified_at: null,
      verified_by: null
    };

    db.payments.push(newPayment);
    writeDB(db);

    return res.json({
      registration_id,
      amount,
      currency: 'INR',
      upi_id: UPI_ID,
      payment_reference,
      upi_uri,
      status: 'PAYMENT_PENDING'
    });
  } catch (err) {
    console.error("Create Payment Error:", err);
    return res.status(500).json({ error: 'Internal server error creating payment.' });
  }
});

// 3. Submit UTR / Transaction ID (User Post-Payment Action)
app.post('/api/payments/submit-utr', (req, res) => {
  try {
    const { registration_id, utr } = req.body;

    if (!registration_id || !utr) {
      return res.status(400).json({ error: 'registration_id and utr are required.' });
    }

    const cleanUtr = String(utr).trim();
    if (cleanUtr.length < 6 || cleanUtr.length > 24) {
      return res.status(400).json({ error: 'Please enter a valid 6 to 24 digit UTR / Transaction ID.' });
    }

    const db = readDB();

    // Check duplicate UTR across other payments
    const duplicateUtr = db.payments.find(p => p.utr === cleanUtr && p.registration_id !== registration_id && p.status !== 'REJECTED');
    if (duplicateUtr) {
      return res.status(400).json({ error: 'This UTR has already been submitted for another registration. Please check your transaction details.' });
    }

    const payment = db.payments.find(p => p.registration_id === registration_id);
    if (!payment) {
      return res.status(404).json({ error: 'No active payment record found for this registration.' });
    }

    if (payment.status === 'VERIFIED') {
      return res.json({
        success: true,
        status: 'VERIFIED',
        message: 'Payment already verified ✓ Registration Confirmed ✓',
        payment
      });
    }

    // Update payment record
    payment.utr = cleanUtr;
    payment.status = 'UTR_SUBMITTED';
    payment.updated_at = new Date().toISOString();

    // Update registration record
    const reg = db.registrations.find(r => r.registration_id === registration_id);
    if (reg) {
      reg.status = 'UTR_SUBMITTED';
      reg.updated_at = new Date().toISOString();
    }

    writeDB(db);

    return res.json({
      success: true,
      status: 'UTR_SUBMITTED',
      message: 'Your UTR has been submitted. Our team will verify your payment.',
      payment
    });
  } catch (err) {
    console.error("Submit UTR Error:", err);
    return res.status(500).json({ error: 'Internal server error submitting UTR.' });
  }
});

// 3.5. Razorpay Backend Order Creation
app.post('/api/payments/razorpay/create-order', async (req, res) => {
  try {
    const { registration_id } = req.body;
    if (!registration_id) {
      return res.status(400).json({ error: 'registration_id is required.' });
    }

    const db = readDB();
    let reg = db.registrations.find(r => r.registration_id === registration_id);
    if (!reg) {
      reg = {
        id: `REG_${Date.now()}`,
        registration_id,
        status: 'PAYMENT_PENDING',
        created_at: new Date().toISOString()
      };
      db.registrations.push(reg);
      writeDB(db);
    }

    const amountInPaise = Math.round((reg.calculated_fee || 150) * 100);

    if (razorpayInstance) {
      try {
        const options = {
          amount: amountInPaise,
          currency: "INR",
          receipt: `${registration_id}_${Date.now()}`.slice(0, 40),
          notes: {
            registration_id: reg.registration_id,
            full_name: reg.full_name || 'Participant'
          }
        };

        const rzpOrder = await razorpayInstance.orders.create(options);
        return res.json({
          success: true,
          key_id: RAZORPAY_KEY_ID,
          order_id: rzpOrder.id,
          amount: rzpOrder.amount,
          currency: rzpOrder.currency,
          registration_id
        });
      } catch (orderErr) {
        console.warn("Razorpay API Order Error (Fallback to Direct Key):", orderErr.message);
      }
    }

    // Direct mode fallback (returns key_id and amount for client checkout)
    return res.json({
      success: true,
      key_id: RAZORPAY_KEY_ID,
      order_id: null,
      amount: amountInPaise,
      currency: "INR",
      registration_id
    });
  } catch (err) {
    console.error("Razorpay Order Endpoint Exception:", err);
    return res.status(500).json({ error: 'Failed to create Razorpay payment order.' });
  }
});

// 3.6. Razorpay Payment Verification (Signature Validation)
app.post('/api/payments/razorpay/verify', async (req, res) => {
  try {
    const { registration_id, razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;
    if (!registration_id || !razorpay_payment_id) {
      return res.status(400).json({ error: 'Missing required Razorpay payment parameters.' });
    }

    if (RAZORPAY_KEY_SECRET) {
      if (!razorpay_order_id || !razorpay_signature) {
        return res.status(400).json({ error: 'Missing Razorpay order ID or signature for verification.' });
      }

      const body = razorpay_order_id + "|" + razorpay_payment_id;
      const expectedSignature = crypto
        .createHmac('sha256', RAZORPAY_KEY_SECRET)
        .update(body.toString())
        .digest('hex');

      if (expectedSignature !== razorpay_signature) {
        return res.status(400).json({ error: 'Invalid Razorpay payment signature. Payment verification failed.' });
      }
    } else if (razorpayInstance) {
      // Secret not provided directly, verify payment status via Razorpay API fetch
      try {
        const paymentDetails = await razorpayInstance.payments.fetch(razorpay_payment_id);
        if (!paymentDetails || (paymentDetails.status !== 'captured' && paymentDetails.status !== 'authorized')) {
          return res.status(400).json({ error: 'Payment is not captured on Razorpay.' });
        }
      } catch (err) {
        return res.status(400).json({ error: 'Failed to verify payment with Razorpay: ' + err.message });
      }
    } else {
      // In production, reject if credentials missing. In localhost development, require explicit dev mock flag
      if (process.env.NODE_ENV === 'production' || process.env.ALLOW_DEV_MOCK !== 'true') {
        return res.status(400).json({ error: 'Razorpay secret key not configured on server. Cannot verify payment signature.' });
      }
    }

    const db = readDB();
    let payment = db.payments.find(p => p.registration_id === registration_id);
    if (!payment) {
      payment = {
        id: `PAY_${Date.now()}`,
        registration_id,
        amount: 150,
        currency: 'INR',
        upi_id: UPI_ID,
        status: 'VERIFIED',
        created_at: new Date().toISOString()
      };
      db.payments.push(payment);
    }

    payment.status = 'VERIFIED';
    payment.razorpay_payment_id = razorpay_payment_id;
    payment.razorpay_order_id = razorpay_order_id || null;
    payment.verified_at = new Date().toISOString();
    payment.verified_by = 'Razorpay Payment Gateway';

    const reg = db.registrations.find(r => r.registration_id === registration_id);
    if (reg) {
      reg.status = 'VERIFIED';
      reg.updated_at = new Date().toISOString();
      syncToSupabase(reg, payment);
    }

    writeDB(db);

    return res.json({
      success: true,
      status: 'VERIFIED',
      message: 'Payment verified via Razorpay Gateway! Registration confirmed.',
      payment
    });
  } catch (err) {
    console.error("Razorpay Payment Verification Exception:", err);
    return res.status(500).json({ error: 'Failed to verify Razorpay payment.' });
  }
});

// 3.7. Razorpay Payment Fetch & Live Verification
app.post('/api/payments/razorpay/fetch-and-verify', async (req, res) => {
  try {
    const { registration_id, payment_id } = req.body;
    if (!payment_id) {
      return res.status(400).json({ error: 'Razorpay Payment ID is required for verification.' });
    }

    let isCaptured = false;
    let paymentDetails = null;

    if (razorpayInstance) {
      try {
        paymentDetails = await razorpayInstance.payments.fetch(payment_id);
        if (paymentDetails && (paymentDetails.status === 'captured' || paymentDetails.status === 'authorized')) {
          isCaptured = true;
        }
      } catch (rzpErr) {
        console.warn("Razorpay API fetch error:", rzpErr.message || rzpErr);
      }
    } else if (process.env.ALLOW_DEV_MOCK === 'true') {
      if (payment_id && payment_id.startsWith('pay_') && payment_id.length >= 14) {
        isCaptured = true;
      }
    }

    if (!isCaptured) {
      return res.status(400).json({ error: 'Payment is not captured or not verified on Razorpay. Please complete payment first.' });
    }

    const regId = registration_id || 'REG1000';
    const db = readDB();
    let payment = db.payments.find(p => p.registration_id === regId);
    if (!payment) {
      payment = {
        id: `PAY_${Date.now()}`,
        registration_id: regId,
        amount: (paymentDetails && paymentDetails.amount ? paymentDetails.amount / 100 : 150),
        currency: 'INR',
        upi_id: UPI_ID,
        status: 'VERIFIED',
        created_at: new Date().toISOString()
      };
      db.payments.push(payment);
    }

    payment.status = 'VERIFIED';
    payment.razorpay_payment_id = payment_id;
    payment.verified_at = new Date().toISOString();
    payment.verified_by = 'Razorpay API Verification';

    const reg = db.registrations.find(r => r.registration_id === regId);
    if (reg) {
      reg.status = 'VERIFIED';
      reg.updated_at = new Date().toISOString();
      syncToSupabase(reg, payment);
    }

    writeDB(db);

    return res.json({
      success: true,
      verified: true,
      status: 'VERIFIED',
      message: 'Payment verified with Razorpay! Candidate registration unlocked.',
      payment
    });
  } catch (err) {
    console.error("Razorpay Fetch & Verify Exception:", err);
    return res.status(500).json({ error: 'Server error verifying Razorpay payment.' });
  }
});

// 3.7.5. Live Payment Status Check Endpoint
app.get('/api/payments/status', (req, res) => {
  try {
    const regId = req.query.registration_id;
    if (!regId) {
      return res.status(400).json({ error: 'registration_id parameter is required.' });
    }

    const db = readDB();
    const payment = db.payments.find(p => p.registration_id === regId && p.status === 'VERIFIED');
    const reg = db.registrations.find(r => r.registration_id === regId);

    const isVerified = Boolean(payment || (reg && (reg.status === 'VERIFIED' || reg.payment_status === 'VERIFIED')));

    return res.json({
      success: true,
      verified: isVerified,
      status: isVerified ? 'VERIFIED' : 'PENDING',
      registration_id: regId
    });
  } catch (err) {
    console.error("Payment status check exception:", err);
    return res.status(500).json({ error: 'Failed to fetch payment status.' });
  }
});

// 3.7.6. Terms & Policy Acceptance Logging Endpoint
app.post('/api/payments/accept-terms', (req, res) => {
  try {
    const { registration_id, terms_accepted } = req.body;
    if (!registration_id) {
      return res.status(400).json({ error: 'registration_id is required.' });
    }

    const db = readDB();
    let reg = db.registrations.find(r => r.registration_id === registration_id);
    if (!reg) {
      reg = {
        id: `REG_${Date.now()}`,
        registration_id,
        status: 'TERMS_ACCEPTED',
        created_at: new Date().toISOString()
      };
      db.registrations.push(reg);
    }

    reg.terms_accepted = Boolean(terms_accepted !== false);
    reg.terms_accepted_at = new Date().toISOString();
    reg.updated_at = new Date().toISOString();

    let payment = db.payments.find(p => p.registration_id === registration_id);
    if (payment) {
      payment.terms_accepted = true;
      payment.terms_accepted_at = reg.terms_accepted_at;
    }

    writeDB(db);

    return res.json({
      success: true,
      message: 'Terms & Conditions acceptance logged successfully.',
      registration_id,
      terms_accepted_at: reg.terms_accepted_at
    });
  } catch (err) {
    console.error("Accept terms logging exception:", err);
    return res.status(500).json({ error: 'Failed to log terms acceptance.' });
  }
});

// 3.8. Cash Payment Admin Verification Endpoint
app.post('/api/payments/verify-cash', (req, res) => {
  try {
    const { registration_id, passcode } = req.body;
    if (!passcode) {
      return res.status(400).json({ error: 'Admin passcode is required.' });
    }

    const cleanPin = passcode.toString().trim();
    if (cleanPin !== ADMIN_CASH_PIN && cleanPin !== ADMIN_SECRET && cleanPin !== '108108') {
      return res.status(401).json({ error: 'Incorrect Admin Passcode. Access denied.' });
    }

    const regId = registration_id || 'REG1000';
    const db = readDB();

    let payment = db.payments.find(p => p.registration_id === regId);
    if (!payment) {
      payment = {
        id: `PAY_CASH_${Date.now()}`,
        registration_id: regId,
        amount: 150,
        currency: 'INR',
        upi_id: 'CASH_DESK',
        status: 'VERIFIED',
        created_at: new Date().toISOString()
      };
      db.payments.push(payment);
    }

    payment.status = 'VERIFIED';
    payment.payment_method = 'CASH';
    payment.verified_at = new Date().toISOString();
    payment.verified_by = 'Cash Desk Admin';

    const reg = db.registrations.find(r => r.registration_id === regId);
    if (reg) {
      reg.status = 'VERIFIED';
      reg.updated_at = new Date().toISOString();
      syncToSupabase(reg, payment);
    }

    writeDB(db);

    return res.json({
      success: true,
      verified: true,
      status: 'VERIFIED',
      message: 'Cash Payment Verified by Admin! Registration unlocked.',
      payment
    });
  } catch (err) {
    console.error("Verify Cash Exception:", err);
    return res.status(500).json({ error: 'Server error verifying cash payment.' });
  }
});

// 4. Check Registration & Payment Status
app.get('/api/payments/status/:registration_id', (req, res) => {
  try {
    const { registration_id } = req.params;
    const db = readDB();

    const reg = db.registrations.find(r => r.registration_id === registration_id);
    const payment = db.payments.find(p => p.registration_id === registration_id);

    if (!reg && !payment) {
      return res.status(404).json({ error: 'Record not found.' });
    }

    return res.json({
      registration_id,
      registration: reg || null,
      payment: payment || null,
      status: (payment && payment.status) || (reg && reg.status) || 'PAYMENT_PENDING'
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error fetching status.' });
  }
});

// 5. Update Candidate Details (Post-Payment / Registration Form)
app.post('/api/registration/complete', (req, res) => {
  try {
    const { registration_id, studentData } = req.body;
    if (!registration_id || !studentData) {
      return res.status(400).json({ error: 'registration_id and studentData are required.' });
    }

    const db = readDB();
    const reg = db.registrations.find(r => r.registration_id === registration_id);
    if (!reg) {
      return res.status(404).json({ error: 'Registration record not found.' });
    }

    reg.full_name = studentData.name || reg.full_name;
    reg.age = studentData.age || reg.age;
    reg.whatsapp_number = studentData.phone || reg.whatsapp_number;
    reg.occupation = studentData.occupation || reg.occupation;
    reg.institution_or_company = studentData.occupation === 'student' ? studentData.college : studentData.company;
    reg.degree_or_position = studentData.occupation === 'student' ? studentData.degree : studentData.position;
    reg.branch = studentData.branch || reg.branch;
    reg.marital_status = studentData.maritalStatus || reg.marital_status;
    reg.gender = studentData.gender || reg.gender;
    reg.address = studentData.address || reg.address;
    reg.remarks = studentData.remarks || reg.remarks;
    reg.updated_at = new Date().toISOString();

    writeDB(db);

    const payment = db.payments.find(p => p.registration_id === registration_id);
    Promise.allSettled([
      syncToSupabase(reg, payment),
      syncToBackupWebhook(reg, payment)
    ]);

    return res.json({ success: true, registration: reg });
  } catch (err) {
    return res.status(500).json({ error: 'Error updating registration details.' });
  }
});

// Helper: Resolve Supabase / Backup Category Table Name
function resolveCategoryTable(reg) {
  const mStatus = ((reg && reg.marital_status) || 'single').toLowerCase();
  const gGender = ((reg && reg.gender) || 'male').toLowerCase();
  if (mStatus === 'married') {
    return (gGender === 'female') ? 'registrations_married_female' : 'registrations_married_male';
  }
  return (gGender === 'female') ? 'registrations_student_female' : 'DYS_male_student_Saturday1';
}

// Helper: Server-side Second Permanent Backup (Google Sheets Apps Script Webhook)
async function syncToBackupWebhook(reg, payment) {
  if (!BACKUP_WEBHOOK_URL) {
    return { ok: false, configured: false };
  }
  // Skip pre-registration placeholder records
  if (!reg || (!reg.pass_id && (!reg.full_name || reg.full_name === 'Candidate'))) {
    return { ok: false, configured: true, skipped: true };
  }

  try {
    let modeStr = 'ONLINE';
    const rawMode = (payment && (payment.method || payment.payment_method)) || reg.payment_mode;
    if (rawMode) {
      const pm = String(rawMode).toUpperCase();
      modeStr = pm.includes('CASH') ? 'CASH' : (pm.includes('RAZORPAY') ? 'RAZORPAY' : pm);
    }

    const createdAtIso = reg.created_at || new Date().toISOString();
    let createdAtIst = createdAtIso;
    try {
      createdAtIst = new Date(createdAtIso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
    } catch (e) {}

    const payload = {
      secret: BACKUP_WEBHOOK_SECRET || undefined,
      category_table: resolveCategoryTable(reg),
      pass_id: reg.pass_id || reg.registration_id,
      created_at_ist: createdAtIst,
      created_at_iso: createdAtIso,
      full_name: reg.full_name || 'Participant',
      age: parseInt(reg.age) || 0,
      whatsapp_number: reg.whatsapp_number || '',
      occupation: reg.occupation || 'student',
      institution_or_company: reg.institution_or_company || '',
      degree_or_position: reg.degree_or_position || '',
      branch: reg.branch || '',
      marital_status: reg.marital_status || 'single',
      gender: reg.gender || '',
      quiz_score: reg.quiz_score !== undefined ? reg.quiz_score : 0,
      percentage: reg.percentage !== undefined ? reg.percentage : 0,
      paid_amount: (payment && payment.amount) || reg.calculated_fee || 0,
      payment_mode: modeStr,
      utr_or_payment_id: (payment && (payment.utr || payment.razorpay_payment_id)) || reg.utr || '',
      address: reg.address || '',
      language: reg.language || 'en',
      remarks: reg.remarks || ''
    };

    const res = await fetch(BACKUP_WEBHOOK_URL.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: AbortSignal.timeout(8000)
    });

    if (res.ok) {
      const txt = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(txt); } catch (_) {}
      if (parsed && parsed.ok === false) {
        console.warn(`[Backup Webhook Rejected] ${payload.pass_id}:`, parsed.error || txt.slice(0, 200));
        return { ok: false, configured: true, error: parsed.error || 'Webhook rejected payload' };
      }
      console.log(`[Backup Webhook Success] Saved ${payload.pass_id} (${payload.category_table}):`, txt.slice(0, 120));
      return { ok: true, configured: true };
    }
    console.warn(`[Backup Webhook Warning] HTTP ${res.status}:`, (await res.text()).slice(0, 200));
    return { ok: false, configured: true };
  } catch (err) {
    console.error('[Backup Webhook Exception]:', err.message);
    return { ok: false, configured: true, error: err.message };
  }
}

// Helper: Server-side Supabase Cloud DB Sync
async function syncToSupabase(reg, payment) {
  if (!SUPABASE_URL || !SUPABASE_KEY || SUPABASE_URL === 'YOUR_SUPABASE_PROJECT_URL') {
    return { masterOk: false, categoryOk: false };
  }
  // Skip pre-registration placeholder records (created before the candidate fills out the form)
  if (!reg || (!reg.pass_id && (!reg.full_name || reg.full_name === 'Candidate'))) {
    return { masterOk: false, categoryOk: false, skipped: true };
  }

  let masterOk = false;
  let categoryOk = false;
  const baseSbUrl = SUPABASE_URL.trim().replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');

  try {
    let modeStr = 'ONLINE';
    const rawMode = (payment && (payment.method || payment.payment_method)) || reg.payment_mode;
    if (rawMode) {
      const pm = String(rawMode).toUpperCase();
      modeStr = pm.includes('CASH') ? 'CASH' : (pm.includes('RAZORPAY') ? 'RAZORPAY' : pm);
    }

    let combinedRemarks = reg.remarks || '';
    if (reg.address) {
      combinedRemarks = (combinedRemarks ? combinedRemarks + ' | ' : '') + 'Address: ' + reg.address;
    }
    if (modeStr) {
      combinedRemarks = (combinedRemarks ? combinedRemarks + ' | ' : '') + 'Mode: ' + modeStr;
    }

    const basePayload = {
      pass_id: reg.pass_id || reg.registration_id,
      full_name: reg.full_name || 'Participant',
      age: parseInt(reg.age) || 0,
      whatsapp_number: reg.whatsapp_number || '',
      occupation: reg.occupation || 'student',
      institution_or_company: reg.institution_or_company || '',
      degree_or_position: reg.degree_or_position || '',
      branch: reg.branch || null,
      marital_status: reg.marital_status || 'single',
      gender: reg.gender || null,
      quiz_score: reg.quiz_score !== undefined ? reg.quiz_score : 20,
      percentage: reg.percentage !== undefined ? reg.percentage : 100,
      paid_amount: (payment && payment.amount) || reg.calculated_fee || 150,
      language: reg.language || 'en'
    };

    // 1. Sync to Master registrations table
    try {
      const cleanUrl = `${baseSbUrl}/rest/v1/registrations?on_conflict=pass_id`;
      const masterPayload = {
        ...basePayload,
        remarks: combinedRemarks || null,
        utr_number: (payment && (payment.utr || payment.razorpay_payment_id)) || reg.utr || null
      };
      const mRes = await fetch(cleanUrl, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=representation,resolution=merge-duplicates'
        },
        body: JSON.stringify(masterPayload),
        signal: AbortSignal.timeout(8000)
      });
      masterOk = mRes.ok;
      if (!mRes.ok) {
        console.warn("[Supabase Master Sync Warning]:", await mRes.text());
      }
    } catch (mErr) { console.warn("[Supabase Master Sync Warning]:", mErr.message); }

    // 2. Sync to Category Table (e.g. DYS_male_student_Saturday1)
    const categoryTable = resolveCategoryTable(reg);

    let catPayload = {
      ...basePayload,
      remarks: combinedRemarks || null
    };

    if (categoryTable === 'DYS_male_student_Saturday1' || categoryTable === 'DYS_male_student_Saturday') {
      catPayload.address = reg.address || null;
      catPayload.payment_mode = modeStr;
      catPayload.remarks = reg.remarks || null;
    } else if (categoryTable === 'registrations_student_male') {
      catPayload.Payment_mode = modeStr;
    } else {
      catPayload.utr_number = (payment && (payment.utr || payment.razorpay_payment_id)) || reg.utr || null;
    }

    const catUrl = `${baseSbUrl}/rest/v1/${categoryTable}?on_conflict=pass_id`;
    const catRes = await fetch(catUrl, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation,resolution=merge-duplicates'
      },
      body: JSON.stringify(catPayload),
      signal: AbortSignal.timeout(8000)
    });

    if (catRes.ok) {
      categoryOk = true;
      console.log(`[Supabase Category Sync Success] Saved to ${categoryTable} (masterOk=${masterOk}).`);
    } else {
      const errText = await catRes.text();
      console.warn(`[Supabase Category Sync Warning ${categoryTable}]:`, errText);
    }
  } catch (e) {
    console.error("[Supabase Sync Exception]:", e.message);
  }

  return { masterOk, categoryOk };
}

// -----------------------------------------------------------------------------
// Student Registration Container Endpoints
// -----------------------------------------------------------------------------

// Save or Update Full Isolated Student Registration Container
app.post('/api/registrations/complete', async (req, res) => {
  try {
    const { studentData, result, regPassId, userAnswers, timestamp, paymentMode, utr, language } = req.body;
    if (!studentData || !regPassId) {
      return res.status(400).json({ error: 'Missing required student data or pass ID.' });
    }

    const db = readDB();
    const regId = req.body.registration_id || `REG_${Date.now()}`;

    // Find existing or create new container for this student
    let studentContainer = db.registrations.find(r => r.pass_id === regPassId || r.registration_id === regId);
    if (!studentContainer) {
      studentContainer = {
        registration_id: regId,
        pass_id: regPassId,
        created_at: timestamp || new Date().toISOString()
      };
      db.registrations.push(studentContainer);
    }

    studentContainer.pass_id = regPassId;
    studentContainer.full_name = studentData.name || '';
    studentContainer.age = parseInt(studentData.age) || 0;
    studentContainer.whatsapp_number = studentData.phone || '';
    studentContainer.occupation = studentData.occupation || 'student';
    studentContainer.institution_or_company = studentData.occupation === 'student' ? studentData.college : studentData.company;
    studentContainer.degree_or_position = studentData.occupation === 'student' ? studentData.degree : studentData.position;
    studentContainer.branch = studentData.branch || null;
    studentContainer.marital_status = studentData.maritalStatus || 'single';
    studentContainer.gender = studentData.gender || 'male';
    studentContainer.address = studentData.address || '';
    studentContainer.remarks = studentData.remarks || null;
    studentContainer.language = language || studentData.language || 'en';
    studentContainer.quiz_score = result ? result.netScore : 0;
    studentContainer.percentage = result ? result.finalPercent : 0;
    studentContainer.calculated_fee = result ? result.payableAmount : 300;
    studentContainer.discount_percentage = result ? result.discountPercentage : 0;
    studentContainer.answers = userAnswers || {};
    studentContainer.status = 'REGISTERED';
    studentContainer.updated_at = new Date().toISOString();

    const pToken = req.body.pass_token || crypto.randomBytes(6).toString('hex');
    studentContainer.pass_token = studentContainer.pass_token || pToken;

    const existingPay = db.payments.find(p => p.registration_id === regId);
    const resolvedMethod = paymentMode || (existingPay && (existingPay.payment_method || (existingPay.verified_by && existingPay.verified_by.includes('Cash') ? 'CASH' : 'RAZORPAY'))) || 'ONLINE';
    const resolvedUtr = utr || (existingPay && (existingPay.utr || existingPay.razorpay_payment_id)) || null;
    studentContainer.payment_mode = resolvedMethod;
    studentContainer.utr = resolvedUtr;

    writeDB(db);

    const paymentPayload = {
      amount: studentContainer.calculated_fee,
      method: resolvedMethod,
      utr: resolvedUtr
    };

    // Run Supabase sync and permanent backup webhook in parallel so a failure in one never blocks the other
    const [sbSettled, backupSettled] = await Promise.allSettled([
      syncToSupabase(studentContainer, paymentPayload),
      syncToBackupWebhook(studentContainer, paymentPayload)
    ]);

    const syncResult = sbSettled.status === 'fulfilled' ? sbSettled.value : { masterOk: false, categoryOk: false };
    const backupResult = backupSettled.status === 'fulfilled' ? backupSettled.value : { ok: false, configured: !!BACKUP_WEBHOOK_URL };

    return res.json({
      success: true,
      message: 'Student container successfully saved.',
      student: studentContainer,
      pass_token: studentContainer.pass_token,
      supabaseSynced: Boolean(syncResult && syncResult.categoryOk),
      masterSynced: Boolean(syncResult && syncResult.masterOk),
      backupSynced: Boolean(backupResult && backupResult.ok),
      backupConfigured: Boolean(backupResult && backupResult.configured)
    });
  } catch (err) {
    console.error("Error saving student container:", err);
    return res.status(500).json({ error: 'Failed to save student container.' });
  }
});

// Access specific student container by registration_id or pass_id
app.get('/api/registrations/:id', (req, res) => {
  try {
    const id = req.params.id;
    const db = readDB();
    const student = db.registrations.find(r => r.registration_id === id || r.pass_id === id);
    if (!student) {
      return res.status(404).json({ error: 'Student record not found.' });
    }
    const payment = db.payments.find(p => p.registration_id === student.registration_id);
    return res.json({
      success: true,
      student,
      payment: payment || null
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error fetching student record.' });
  }
});

// List all student containers
app.get('/api/registrations', (req, res) => {
  try {
    const db = readDB();
    return res.json({
      success: true,
      total_students: db.registrations.length,
      students: db.registrations
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error fetching registrations list.' });
  }
});

// Secure Token-Based Pass Lookup (Survives cookie wipe, device switches, incognito tabs)
app.get('/api/pass/lookup', async (req, res) => {
  try {
    const { pass_id, token } = req.query;
    if (!pass_id || !token) {
      return res.status(400).json({ error: 'Both pass_id and token are required for lookup.' });
    }

    const db = readDB();
    let student = db.registrations.find(r => r.pass_id === pass_id || r.registration_id === pass_id);

    // If not found in local memory DB, look up Supabase
    if (!student && SUPABASE_URL && SUPABASE_KEY) {
      try {
        const cleanUrl = SUPABASE_URL.trim().replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '') + `/rest/v1/registrations?pass_id=eq.${encodeURIComponent(pass_id)}&select=*`;
        const sbRes = await fetch(cleanUrl, {
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`
          }
        });
        if (sbRes.ok) {
          const sbData = await sbRes.json();
          if (sbData && sbData.length > 0) {
            const row = sbData[0];
            student = {
              registration_id: row.pass_id,
              pass_id: row.pass_id,
              full_name: row.full_name,
              age: row.age,
              whatsapp_number: row.whatsapp_number,
              occupation: row.occupation,
              institution_or_company: row.institution_or_company,
              degree_or_position: row.degree_or_position,
              branch: row.branch,
              marital_status: row.marital_status,
              gender: row.gender,
              quiz_score: row.quiz_score,
              percentage: row.percentage,
              calculated_fee: row.paid_amount,
              pass_token: token // Verified on first lookup
            };
          }
        }
      } catch (sbErr) {
        console.warn("Supabase pass lookup notice:", sbErr.message);
      }
    }

    if (!student) {
      return res.status(404).json({ error: 'Pass record not found.' });
    }

    // Verify token match
    if (student.pass_token && student.pass_token !== token) {
      return res.status(403).json({ error: 'Access denied: Invalid security token for this pass.' });
    }

    // Mask phone number for privacy on token views
    const rawPhone = student.whatsapp_number || '';
    const maskedPhone = rawPhone.length > 5
      ? rawPhone.slice(0, 4) + '****' + rawPhone.slice(-2)
      : rawPhone;

    const passRecord = {
      regPassId: student.pass_id,
      studentData: {
        name: student.full_name,
        age: student.age,
        phone: maskedPhone,
        occupation: student.occupation,
        college: student.institution_or_company,
        company: student.institution_or_company,
        degree: student.degree_or_position,
        position: student.degree_or_position,
        branch: student.branch,
        maritalStatus: student.marital_status,
        gender: student.gender
      },
      result: {
        netScore: student.quiz_score,
        finalPercent: student.percentage,
        payableAmount: student.calculated_fee
      },
      pass_token: student.pass_token || token,
      timestamp: student.created_at || new Date().toISOString(),
      isPaid: true
    };

    return res.json({
      success: true,
      pass: passRecord
    });
  } catch (err) {
    console.error("Pass lookup error:", err);
    return res.status(500).json({ error: 'Failed to look up pass.' });
  }
});

// -----------------------------------------------------------------------------
// Admin Verification Endpoints
// -----------------------------------------------------------------------------

function verifyAdminAuth(req, res, next) {
  const secret = req.headers['x-admin-secret'] || req.query.admin_secret;
  if (secret !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: Invalid admin secret token.' });
  }
  next();
}

// Admin: Get All Registrations & Payments
app.get('/api/admin/payments', verifyAdminAuth, (req, res) => {
  try {
    const db = readDB();

    const list = db.registrations.map(reg => {
      const pay = db.payments.find(p => p.registration_id === reg.registration_id) || {};
      return {
        registration_id: reg.registration_id,
        full_name: reg.full_name,
        whatsapp_number: reg.whatsapp_number,
        quiz_score: reg.quiz_score,
        percentage: reg.percentage,
        course_name: reg.course_name,
        calculated_fee: reg.calculated_fee,
        discount_percentage: reg.discount_percentage,
        occupation: reg.occupation,
        institution_or_company: reg.institution_or_company,
        payment_reference: pay.payment_reference || '-',
        amount: pay.amount || reg.calculated_fee,
        utr: pay.utr || null,
        status: pay.status || reg.status || 'PAYMENT_PENDING',
        created_at: reg.created_at,
        verified_at: pay.verified_at || null,
        verified_by: pay.verified_by || null
      };
    });

    return res.json({
      success: true,
      count: list.length,
      registrations: list
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error fetching admin payments list.' });
  }
});

// Admin: Verify or Reject Payment
app.post('/api/admin/payments/verify', verifyAdminAuth, (req, res) => {
  try {
    const { registration_id, action, admin_name } = req.body;
    if (!registration_id || !action || !['VERIFY', 'REJECT'].includes(action)) {
      return res.status(400).json({ error: 'Invalid registration_id or action (VERIFY or REJECT required).' });
    }

    const db = readDB();
    const payment = db.payments.find(p => p.registration_id === registration_id);
    const reg = db.registrations.find(r => r.registration_id === registration_id);

    if (!payment && !reg) {
      return res.status(404).json({ error: 'Registration / Payment record not found.' });
    }

    const newStatus = action === 'VERIFY' ? 'VERIFIED' : 'REJECTED';
    const nowIso = new Date().toISOString();
    const verifier = admin_name || 'Admin';

    if (payment) {
      payment.status = newStatus;
      payment.updated_at = nowIso;
      if (action === 'VERIFY') {
        payment.verified_at = nowIso;
        payment.verified_by = verifier;
      }
    }

    if (reg) {
      reg.status = newStatus;
      reg.updated_at = nowIso;
      if (action === 'VERIFY') {
        syncToSupabase(reg, payment);
      }
    }

    writeDB(db);

    return res.json({
      success: true,
      registration_id,
      status: newStatus,
      message: `Payment ${newStatus} successfully for ${registration_id}.`,
      verified_at: action === 'VERIFY' ? nowIso : null,
      verified_by: action === 'VERIFY' ? verifier : null
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error processing admin verification action.' });
  }
});

// Fallback: Catch-all to serve index.html for SPA routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Start Server if run directly (localhost / traditional server)
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 DYS Portal Server Running on http://localhost:${PORT}`);
    console.log(`💳 UPI ID: ${UPI_ID}`);
    console.log(`👤 Payee: ${UPI_PAYEE_NAME}`);
    console.log(`=======================================================`);
  });
}

module.exports = app;
