// server.js — Threadline CRM Entry Point[cite: 9]
require('dotenv').config();
const whatsappQr = require('./lib/whatsapp-qr');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const db = require('./db');
const { verifyToken } = require('./lib/auth');
const auth = require('./routes/auth');
const admin = require('./routes/admin');
const leads = require('./routes/leads');
const webhooks = require('./routes/webhooks');
const business = require('./routes/business');
const oauth = require('./routes/oauth');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(payload));
}
function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html' });
  res.end(html);
}
function sendRedirect(res, url) {
  res.writeHead(302, { Location: url });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => (data += chunk));
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function getAuthPayload(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  return verifyToken(token);
}

async function getAuthedBusinessId(req) {
  const payload = getAuthPayload(req);
  if (!payload || payload.role === 'admin' || !payload.businessId) return null;

  const user = await db.get(
    'SELECT id, status FROM users WHERE id = ? AND business_id = ?',
    [payload.userId, payload.businessId]
  );
  if (!user || (user.status && user.status !== 'approved')) return null;

  const business = await db.get('SELECT id FROM businesses WHERE id = ?', [payload.businessId]);
  return business ? payload.businessId : null;
}

function getAuthedAdmin(req) {
  const payload = getAuthPayload(req);
  return payload && payload.role === 'admin' && payload.email === 'admin@gmail.com' ? payload : null;
}

// Token එක Query Parameter එකක් හරහා ලබාගැනීම (Browser direct download links සඳහා)
async function getAuthedBusinessIdFromUrl(url) {
  const token = url.searchParams.get('token');
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;
  const business = await db.get('SELECT id FROM businesses WHERE id = ?', [payload.businessId]);
  return business ? payload.businessId : null;
}

function serveStatic(req, res, urlPath) {
  const filePath = path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(filePath, (err, content) => {
    if (err) return send(res, 404, { error: 'Not found' });
    const ext = path.extname(filePath);
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'text/plain' });
    res.end(content);
  });
}

function startServer(port) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      });
      return res.end();
    }

    try {
      // ---- Auth Routes ----
      if (p === '/api/auth/signup' && req.method === 'POST') {
        const r = await auth.signup(await readBody(req));
        return send(res, r.status, r.json);
      }
      if (p === '/api/auth/login' && req.method === 'POST') {
        const r = await auth.login(await readBody(req));
        return send(res, r.status, r.json);
      }
      if (p === '/api/admin/login' && req.method === 'POST') {
        const r = await admin.login(await readBody(req));
        return send(res, r.status, r.json);
      }

      // ---- Admin API (administrator only) ----
      if (p === '/api/admin/users' && req.method === 'GET') {
        if (!getAuthedAdmin(req)) return send(res, 401, { error: 'Administrator access required' });
        const r = await admin.listUsers();
        return send(res, r.status, r.json);
      }

      const adminUserMatch = p.match(/^\/api\/admin\/users\/([^/]+)\/(approve|reject|disable)$/);
      if (adminUserMatch && req.method === 'POST') {
        if (!getAuthedAdmin(req)) return send(res, 401, { error: 'Administrator access required' });
        const action = adminUserMatch[2];
        const status = action === 'approve' ? 'approved' : (action === 'reject' ? 'rejected' : 'disabled');
        const r = await admin.updateUserStatus(adminUserMatch[1], status);
        return send(res, r.status, r.json);
      }

      // ---- Meta Webhooks (WhatsApp, Facebook, Instagram) ----
      if (p === '/api/webhooks/whatsapp' && req.method === 'GET') {
        const r = webhooks.verifyWhatsApp(Object.fromEntries(url.searchParams));
        if (r.raw) { res.writeHead(r.status); return res.end(r.raw); }
        return send(res, r.status, r.json);
      }
      if (p === '/api/webhooks/whatsapp' && req.method === 'POST') {
        const r = await webhooks.handleWhatsApp(await readBody(req));
        return send(res, r.status, r.json);
      }

      if (p === '/api/webhooks/facebook' && req.method === 'GET') {
        const r = webhooks.verifyFacebook(Object.fromEntries(url.searchParams));
        if (r.raw) { res.writeHead(r.status); return res.end(r.raw); }
        return send(res, r.status, r.json);
      }
      if (p === '/api/webhooks/facebook' && req.method === 'POST') {
        const body = await readBody(req);
        let r;
        if (body.entry?.[0]?.messaging) {
          r = await webhooks.handleFacebookMessenger(body);
        } else {
          r = await webhooks.handleFacebookLead(body);
        }
        return send(res, r.status, r.json);
      }
      if (p === '/api/webhooks/instagram' && req.method === 'POST') {
        const r = await webhooks.handleInstagram(await readBody(req));
        return send(res, r.status, r.json);
      }

      // ---- OAuth (Facebook / Instagram Login) ----
      if (p === '/api/oauth/facebook/start' && req.method === 'GET') {
        const r = oauth.startFacebookLogin(Object.fromEntries(url.searchParams));
        if (r.redirect) return sendRedirect(res, r.redirect);
        if (r.html) return sendHtml(res, r.status, r.html);
        return send(res, r.status, r.json);
      }
      if (p === '/api/oauth/facebook/callback' && req.method === 'GET') {
        const r = await oauth.handleFacebookCallback(Object.fromEntries(url.searchParams));
        if (r.redirect) return sendRedirect(res, r.redirect);
        if (r.html) return sendHtml(res, r.status, r.html);
        return send(res, r.status, r.json);
      }

      // ---- Leads CSV Export (Browser Direct Download Route) ----
      if (p === '/api/leads/export' && req.method === 'GET') {
        const businessId = await getAuthedBusinessId(req) || await getAuthedBusinessIdFromUrl(url);
        if (!businessId) return send(res, 401, { error: 'Missing or invalid auth token' });

        const r = await leads.listLeads(businessId);
        if (r.status !== 200) return send(res, r.status, r.json);

        const leadItems = r.json || [];
        const headers = ['ID', 'Name', 'Phone', 'Email', 'Status', 'Channel', 'Assigned Staff', 'Captured At'];
        const csvRows = [headers.join(',')];

        for (const l of leadItems) {
          const row = [
            l.id,
            `"${(l.name || '').replace(/"/g, '""')}"`,
            `"${(l.phone || '').replace(/"/g, '""')}"`,
            `"${(l.email || '').replace(/"/g, '""')}"`,
            `"${(l.status || '').replace(/"/g, '""')}"`,
            `"${(l.channel || '').replace(/"/g, '""')}"`,
            `"${(l.assigned_staff || '').replace(/"/g, '""')}"`,
            `"${(l.captured_at || '').replace(/"/g, '""')}"`
          ];
          csvRows.push(row.join(','));
        }

        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="leads_export.csv"',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(csvRows.join('\n'));
      }

      // ---- Protected API Endpoints (Requires Login) ----
      if (p.startsWith('/api/')) {
        const businessId = await getAuthedBusinessId(req);
        if (!businessId) return send(res, 401, { error: 'Missing or invalid auth token' });

        // ---- WhatsApp QR Routes (one connected number per business) ----
        if (p === '/api/whatsapp-qr/status' && req.method === 'GET') {
          return send(res, 200, whatsappQr.getStatus(businessId));
        }
        if (p === '/api/whatsapp-qr/start' && req.method === 'POST') {
          await whatsappQr.startWhatsAppQR(businessId);
          return send(res, 200, { status: 'started' });
        }
        if (p === '/api/whatsapp-qr/disconnect' && req.method === 'POST') {
          const r = await whatsappQr.disconnectWhatsApp(businessId);
          return send(res, 200, r);
        }

        if (p === '/api/leads' && req.method === 'GET') {
          const r = await leads.listLeads(businessId);
          return send(res, r.status, r.json);
        }
        if (p === '/api/leads' && req.method === 'POST') {
          const r = await leads.createLead(businessId, await readBody(req));
          return send(res, r.status, r.json);
        }
        if (p === '/api/leads/import' && req.method === 'POST') {
          const body = await readBody(req);
          const r = await leads.importLeads(businessId, body.rows);
          return send(res, r.status, r.json);
        }
        if (p === '/api/followups' && req.method === 'GET') {
          const r = await leads.listFollowups(businessId);
          return send(res, r.status, r.json);
        }
        if (p === '/api/dashboard' && req.method === 'GET') {
          const r = await leads.getDashboard(businessId);
          return send(res, r.status, r.json);
        }
        if (p === '/api/me' && req.method === 'GET') {
          const r = await business.getMe(businessId);
          return send(res, r.status, r.json);
        }
        if (p === '/api/me' && req.method === 'PATCH') {
          const r = await business.updateMe(businessId, await readBody(req));
          return send(res, r.status, r.json);
        }
        if (p === '/api/channel-accounts' && req.method === 'POST') {
          const r = await webhooks.connectChannelAccount(businessId, await readBody(req));
          return send(res, r.status, r.json);
        }

        const leadMatch = p.match(/^\/api\/leads\/([^/]+)$/);
        if (leadMatch && req.method === 'GET') {
          const r = await leads.getLead(businessId, leadMatch[1]);
          return send(res, r.status, r.json);
        }
        if (leadMatch && req.method === 'PATCH') {
          const r = await leads.updateLead(businessId, leadMatch[1], await readBody(req));
          return send(res, r.status, r.json);
        }

        const historyMatch = p.match(/^\/api\/leads\/([^/]+)\/history$/);
        if (historyMatch && req.method === 'POST') {
          const r = await leads.addHistoryEntry(businessId, historyMatch[1], await readBody(req));
          return send(res, r.status, r.json);
        }

        const contactedMatch = p.match(/^\/api\/leads\/([^/]+)\/contacted$/);
        if (contactedMatch && req.method === 'POST') {
          const r = await leads.markContacted(businessId, contactedMatch[1]);
          return send(res, r.status, r.json);
        }

        const bumpMatch = p.match(/^\/api\/leads\/([^/]+)\/bump$/);
        if (bumpMatch && req.method === 'POST') {
          // advance follow-up stage according to business schedule
          const next = await leads.bumpFollowup(businessId, bumpMatch[1]);
          return send(res, 200, { next });
        }

        const whatsappReplyMatch = p.match(/^\/api\/leads\/([^/]+)\/whatsapp-reply$/);
        if (whatsappReplyMatch && req.method === 'POST') {
          const body = await readBody(req);
          const message = String(body.message || '').trim();
          if (!message) return send(res, 400, { error: 'message is required' });

          const leadResult = await leads.getLead(businessId, whatsappReplyMatch[1]);
          if (leadResult.status !== 200) return send(res, leadResult.status, leadResult.json);

          const lead = leadResult.json;
          if (lead.channel !== 'whatsapp') {
            return send(res, 400, { error: 'This lead is not connected to WhatsApp' });
          }

          const sendResult = await whatsappQr.sendWhatsAppReply(businessId, lead, message);
          if (!sendResult.ok) {
            return send(res, 400, { error: sendResult.message || 'Failed to send WhatsApp reply' });
          }

          await leads.addHistoryEntry(businessId, lead.id, {
            type: 'message',
            channel: 'whatsapp',
            label: 'Outbound message',
            detail: message,
          });

          return send(res, 200, { success: true, sent: true, to: sendResult.to });
        }

        return send(res, 404, { error: 'Not found' });
      }

      return serveStatic(req, res, p);
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const fallbackPort = port + 1;
      console.warn(`Port ${port} is busy. Retrying on ${fallbackPort}...`);
      startServer(fallbackPort);
      return;
    }
    console.error('Server failed to start:', err);
    process.exit(1);
  });

  // මෙතැන '0.0.0.0' එකතු කර ඇත
  server.listen(port, '0.0.0.0', () => {
    console.log(`Threadline CRM server running at http://0.0.0.0:${port}`);
  });
}

db.initSchema()
  .then(() => {
    startServer(PORT);
  })
  .catch(err => {
    console.error('Failed to initialize database schema:', err);
    process.exit(1);
  });