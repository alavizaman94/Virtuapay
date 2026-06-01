require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const path = require('path');
const db = require('./database');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Session configuration (production ready)
app.use(session({
  secret: process.env.SESSION_SECRET || 'virtuapay-production-secret-key-change-this',
  resave: false,
  saveUninitialized: false,
  cookie: { 
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 24 // 24 hours
  }
}));

// Simulate payment (in production, integrate actual Stripe)
const simulatePayment = async (amount) => {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve({
        success: true,
        transactionId: `txn_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
      });
    }, 1000);
  });
};

// ============= AUTHENTICATION =============

app.post('/api/register', async (req, res) => {
  const { email, password, full_name } = req.body;
  
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    db.run(
      'INSERT INTO users (email, password, full_name, balance) VALUES (?, ?, ?, ?)',
      [email, hashedPassword, full_name, 0],
      function(err) {
        if (err) {
          return res.status(400).json({ success: false, message: 'Email already exists' });
        }
        res.json({ success: true, userId: this.lastID });
      }
    );
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  
  db.get('SELECT * FROM users WHERE email = ?', [email], async (err, user) => {
    if (err || !user) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    
    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    
    req.session.userId = user.id;
    req.session.userRole = user.role;
    req.session.userEmail = user.email;
    
    res.json({
      success: true,
      role: user.role,
      user: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        balance: user.balance
      }
    });
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/auth/status', (req, res) => {
  if (req.session.userId) {
    res.json({ authenticated: true, role: req.session.userRole, email: req.session.userEmail });
  } else {
    res.json({ authenticated: false });
  }
});

// ============= USER ROUTES =============

app.get('/api/user/:email', (req, res) => {
  const email = req.params.email;
  
  db.get('SELECT id, email, full_name, balance, created_at FROM users WHERE email = ?', [email], (err, user) => {
    if (err || !user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    db.all('SELECT * FROM cards WHERE user_id = ? AND status = "active"', [user.id], (err, cards) => {
      db.all('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10', [user.id], (err, transactions) => {
        res.json({
          ...user,
          cards: cards || [],
          transactions: transactions || []
        });
      });
    });
  });
});

app.post('/api/order-card', async (req, res) => {
  const { userId, cardType, amount } = req.body;
  
  if (!req.session.userId || req.session.userId !== userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  
  try {
    const payment = await simulatePayment(amount);
    
    if (payment.success) {
      db.run(
        'INSERT INTO orders (user_id, card_type, amount, status, payment_intent_id) VALUES (?, ?, ?, ?, ?)',
        [userId, cardType, amount, 'completed', payment.transactionId],
        function(err) {
          if (err) {
            return res.status(500).json({ success: false, message: 'Order creation failed' });
          }
          
          // Generate virtual card
          const cardNumber = `4532${Math.floor(Math.random() * 1000000000000)}`.slice(0, 16);
          const cvv = Math.floor(100 + Math.random() * 900).toString();
          const expiry = `${String(new Date().getMonth() + 1).padStart(2, '0')}/${new Date().getFullYear() + 3}`;
          
          db.run(
            'INSERT INTO cards (user_id, card_number, cvv, expiry, card_type, balance) VALUES (?, ?, ?, ?, ?, ?)',
            [userId, cardNumber, cvv, expiry, cardType, amount - 15],
            function(err) {
              if (err) {
                return res.status(500).json({ success: false, message: 'Card generation failed' });
              }
              
              db.run(
                'INSERT INTO transactions (user_id, card_id, type, amount, description) VALUES (?, ?, ?, ?, ?)',
                [userId, this.lastID, 'card_purchase', amount, `Purchased ${cardType} card`]
              );
              
              res.json({
                success: true,
                orderId: this.lastID,
                cardDetails: {
                  cardNumber,
                  cvv,
                  expiry,
                  cardType
                }
              });
            }
          );
        }
      );
    } else {
      res.status(400).json({ success: false, message: 'Payment failed' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.post('/api/topup', async (req, res) => {
  const { userId, cardId, amount } = req.body;
  
  if (!req.session.userId || req.session.userId !== userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  
  try {
    const payment = await simulatePayment(amount);
    
    if (payment.success) {
      db.run('UPDATE cards SET balance = balance + ? WHERE id = ?', [amount, cardId], (err) => {
        if (err) {
          return res.status(500).json({ success: false, message: 'Top-up failed' });
        }
        
        db.run('UPDATE users SET balance = balance + ? WHERE id = ?', [amount, userId]);
        
        db.run(
          'INSERT INTO transactions (user_id, card_id, type, amount, description) VALUES (?, ?, ?, ?, ?)',
          [userId, cardId, 'topup', amount, `Added $${amount} to card`]
        );
        
        res.json({ success: true, newBalance: amount });
      });
    } else {
      res.status(400).json({ success: false, message: 'Payment failed' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ============= ADMIN ROUTES =============

app.get('/api/admin/orders', (req, res) => {
  if (req.session.userRole !== 'admin') {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  db.all(`
    SELECT o.*, u.email, u.full_name 
    FROM orders o 
    JOIN users u ON o.user_id = u.id 
    ORDER BY o.created_at DESC
  `, (err, orders) => {
    res.json(orders);
  });
});

app.get('/api/admin/users', (req, res) => {
  if (req.session.userRole !== 'admin') {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  db.all('SELECT id, email, full_name, role, balance, created_at FROM users', (err, users) => {
    res.json(users);
  });
});

app.get('/api/admin/transactions', (req, res) => {
  if (req.session.userRole !== 'admin') {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  db.all(`
    SELECT t.*, u.email 
    FROM transactions t 
    JOIN users u ON t.user_id = u.id 
    ORDER BY t.created_at DESC 
    LIMIT 50
  `, (err, transactions) => {
    res.json(transactions);
  });
});

app.post('/api/admin/order/status', (req, res) => {
  if (req.session.userRole !== 'admin') {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  const { orderId, status } = req.body;
  db.run('UPDATE orders SET status = ? WHERE id = ?', [status, orderId], (err) => {
    if (err) {
      return res.status(500).json({ success: false });
    }
    res.json({ success: true });
  });
});

// Health check endpoint (for Render)
app.get('/health', (req, res) => {
  res.json({ status: 'healthy', timestamp: new Date().toISOString() });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 VirtuaPay server running on port ${PORT}`);
  console.log(`📊 Demo accounts:`);
  console.log(`   User: user@virtuapay.com / 1234`);
  console.log(`   Admin: admin@virtuapay.com / admin123`);
  console.log(`📍 Visit: http://localhost:${PORT}`);
});