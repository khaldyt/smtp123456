import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  PROJECT_ROOT,
  addDomain,
  atomicWriteJson,
  ensureStorageLayout,
  listDomains,
  loadConfig,
  readJsonFile,
  removeDomain,
  verifyDomain,
  withFileLock,
} from './domain-manager.js';
import {
  createMailbox,
  listMailboxes,
  removeMailbox,
  removeMailboxesByDomain,
} from './mailbox-manager.js';
import {
  getMessageAttachment,
  getMessageById,
  getMessageContent,
  listMessagesForMailbox,
} from './message-manager.js';

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SECRET = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
}

function signSessionToken(username) {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: Date.now() + TOKEN_TTL_MS }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.u !== 'string' || typeof parsed.exp !== 'number') return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function getAuthState(storageDir) {
  const envPassword = process.env.ADMIN_PASSWORD?.trim() || '';
  const envUsername = process.env.ADMIN_USERNAME?.trim() || 'admin';
  if (envPassword) {
    return {
      source: 'env',
      configured: true,
      username: envUsername,
      envPassword,
    };
  }

  const paths = await ensureStorageLayout(storageDir);
  const stored = await readJsonFile(paths.authFile, null);
  if (stored && stored.username && stored.passwordHash && stored.salt) {
    return {
      source: 'file',
      configured: true,
      username: stored.username,
      passwordHash: stored.passwordHash,
      salt: stored.salt,
    };
  }

  return {
    source: 'none',
    configured: false,
    username: envUsername,
  };
}

async function verifyCredentials(username, password, storageDir) {
  if (typeof username !== 'string' || typeof password !== 'string') return false;
  const state = await getAuthState(storageDir);
  if (!state.configured) return false;
  if (!safeEqual(username, state.username)) return false;

  if (state.source === 'env') {
    return safeEqual(password, state.envPassword);
  }
  const { hash } = hashPassword(password, state.salt);
  return safeEqual(hash, state.passwordHash);
}

function parseBasicAuthHeader(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.startsWith('Basic ')) return null;
  const encoded = headerValue.slice(6).trim();
  if (!encoded) return null;
  let decoded;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colonIdx = decoded.indexOf(':');
  if (colonIdx === -1) return null;
  return {
    username: decoded.slice(0, colonIdx),
    password: decoded.slice(colonIdx + 1),
  };
}

function isRequestFromFetch(req) {
  return req.headers['x-requested-with'] === 'fetch';
}

function sendError(res, err) {
  const status = Number.isInteger(err.status) ? err.status : 500;
  const message = status >= 500 ? 'An internal server error occurred.' : err.message;
  if (status >= 500) {
    console.error('[API]', err.message);
  }
  res.status(status).json({ error: message });
}

export function createApiApp(options = {}) {
  const config = loadConfig();
  const storageDir = options.storageDir || config.storageDir;
  const publicDir = path.join(PROJECT_ROOT, 'public');
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '128kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Authentication status and session routes
  app.get('/api/auth/status', async (req, res) => {
    try {
      const state = await getAuthState(storageDir);
      const authHeader = req.headers.authorization || '';
      let authenticated = false;

      if (authHeader.startsWith('Bearer ')) {
        const parsed = verifySessionToken(authHeader.slice(7).trim());
        authenticated = Boolean(parsed && state.configured && safeEqual(parsed.u, state.username));
      } else if (authHeader.startsWith('Basic ')) {
        const creds = parseBasicAuthHeader(authHeader);
        if (creds) {
          authenticated = await verifyCredentials(creds.username, creds.password, storageDir);
        }
      }

      res.json({
        configured: state.configured,
        authenticated,
        username: state.username,
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/auth/setup', async (req, res) => {
    try {
      const state = await getAuthState(storageDir);
      if (state.configured) {
        return res.status(403).json({ error: 'Administrator credentials are already configured.' });
      }

      const username = typeof req.body?.username === 'string' ? req.body.username.trim() : 'admin';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';

      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
        return res.status(400).json({ error: 'Username must be 3 to 32 characters (letters, numbers, dot, underscore, hyphen).' });
      }
      if (password.length < 8 || password.length > 128) {
        return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
      }

      const paths = await ensureStorageLayout(storageDir);
      await withFileLock(paths.authFile, async () => {
        const currentState = await getAuthState(storageDir);
        if (currentState.configured) {
          const err = new Error('Administrator credentials are already configured.');
          err.status = 403;
          throw err;
        }
        const { salt, hash } = hashPassword(password);
        await atomicWriteJson(paths.authFile, {
          username,
          salt,
          passwordHash: hash,
          createdAt: new Date().toISOString(),
        });
      });

      const token = signSessionToken(username);
      res.status(201).json({ username, token });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const state = await getAuthState(storageDir);
      if (!state.configured) {
        return res.status(409).json({ error: 'Administrator setup has not been completed yet.' });
      }

      const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';

      const valid = await verifyCredentials(username, password, storageDir);
      if (!valid) {
        return res.status(401).json({ error: 'Invalid username or password.' });
      }

      const token = signSessionToken(state.username);
      res.json({ username: state.username, token });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.json({ ok: true });
  });

  // Require Basic Auth or Bearer session token on all protected API endpoints
  async function requireAuth(req, res, next) {
    try {
      const state = await getAuthState(storageDir);
      if (!state.configured) {
        return res.status(401).json({ error: 'Administrator setup required.', setupRequired: true });
      }

      const authHeader = req.headers.authorization || '';
      if (authHeader.startsWith('Bearer ')) {
        const parsed = verifySessionToken(authHeader.slice(7).trim());
        if (parsed && safeEqual(parsed.u, state.username)) {
          req.adminUser = state.username;
          return next();
        }
      } else if (authHeader.startsWith('Basic ')) {
        const creds = parseBasicAuthHeader(authHeader);
        if (creds && (await verifyCredentials(creds.username, creds.password, storageDir))) {
          req.adminUser = state.username;
          return next();
        }
      }

      if (!isRequestFromFetch(req)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Postbox", charset="UTF-8"');
      }
      return res.status(401).json({ error: 'Authentication required.' });
    } catch (err) {
      return sendError(res, err);
    }
  }

  // Domain endpoints
  app.get('/api/domains', requireAuth, async (_req, res) => {
    try {
      const domains = await listDomains({ storageDir });
      res.json(domains);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/domains', requireAuth, async (req, res) => {
    try {
      const domainName = req.body?.domain ?? req.body?.name;
      const domain = await addDomain(domainName, { storageDir });
      res.status(201).json(domain);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/domains/:id', requireAuth, async (req, res) => {
    try {
      const removed = await removeDomain(req.params.id, { storageDir });
      await removeMailboxesByDomain(removed.id, { storageDir });
      res.json({ id: removed.id, name: removed.name, removed: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/domains/:id/verify', requireAuth, async (req, res) => {
    try {
      const updated = await verifyDomain(req.params.id, {
        storageDir,
        dnsResolver: options.dnsResolver,
      });
      res.json(updated);
    } catch (err) {
      sendError(res, err);
    }
  });

  // Mailbox endpoints
  app.get('/api/mailboxes', requireAuth, async (_req, res) => {
    try {
      const mailboxes = await listMailboxes({ storageDir });
      res.json(mailboxes);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/mailboxes', requireAuth, async (req, res) => {
    try {
      const mailbox = await createMailbox(
        {
          localPart: req.body?.localPart,
          domainId: req.body?.domainId,
          address: req.body?.address,
        },
        { storageDir }
      );
      res.status(201).json(mailbox);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/mailboxes/:id', requireAuth, async (req, res) => {
    try {
      const removed = await removeMailbox(req.params.id, { storageDir });
      res.json({ id: removed.id, address: removed.address, removed: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  // Message endpoints (read-only)
  app.get('/api/mailboxes/:id/messages', requireAuth, async (req, res) => {
    try {
      const messages = await listMessagesForMailbox(req.params.id, { storageDir });
      res.json(messages);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/messages/:id', requireAuth, async (req, res) => {
    try {
      const message = await getMessageById(req.params.id, { storageDir });
      res.json(message);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/messages/:id/content', requireAuth, async (req, res) => {
    try {
      const content = await getMessageContent(req.params.id, { storageDir });
      res.json(content);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/messages/:id/attachments/:attachmentId', requireAuth, async (req, res) => {
    try {
      const attachment = await getMessageAttachment(req.params.id, req.params.attachmentId, { storageDir });
      const safeName = attachment.filename.replace(/["\\\r\n]/g, '_');
      res.setHeader('Content-Type', attachment.contentType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Length', String(attachment.content.length));
      res.send(attachment.content);
    } catch (err) {
      sendError(res, err);
    }
  });

  // Catch unknown API routes
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint not found.' });
  });

  // Serve vanilla HTML, CSS, and JavaScript frontend
  app.use(express.static(publicDir, { index: 'index.html' }));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  return app;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  ensureStorageLayout(config.storageDir)
    .then(() => {
      const app = createApiApp({ storageDir: config.storageDir });
      app.listen(config.server.port, config.server.host, () => {
        console.log(`[API] Postbox web server running at http://${config.server.host}:${config.server.port}`);
      });
    })
    .catch((err) => {
      console.error(`[API] Failed to start: ${err.message}`);
      process.exit(1);
    });
}
