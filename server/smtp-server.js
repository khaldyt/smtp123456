import 'dotenv/config';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SMTPServer } from 'smtp-server';
import { ensureStorageLayout, loadConfig } from './domain-manager.js';
import { receiveMessageStream, validateRecipient } from './mail-receiver.js';

function loadTlsOptions(tlsConfig) {
  if (!tlsConfig?.keyPath || !tlsConfig?.certPath) {
    return null;
  }
  try {
    const key = fs.readFileSync(tlsConfig.keyPath);
    const cert = fs.readFileSync(tlsConfig.certPath);
    return { key, cert };
  } catch (err) {
    console.warn(`[SMTP] TLS certificate files could not be read (${err.message}). Running without STARTTLS.`);
    return null;
  }
}

export function createSmtpServer(overrides = {}) {
  const config = loadConfig();
  const maxMessageSize = overrides.maxMessageSize ?? config.smtp.maxMessageSize;
  const storageDir = overrides.storageDir ?? config.storageDir;
  const tlsOptions = overrides.tls !== undefined ? overrides.tls : loadTlsOptions(config.smtp.tls);

  const serverOptions = {
    name: overrides.hostname || config.smtp.hostname,
    banner: overrides.banner || config.smtp.banner,
    // Receive-only server: external MTAs must not attempt SMTP AUTH
    disabledCommands: ['AUTH'],
    // Port 25 uses opportunistic STARTTLS (plain connection upgraded via STARTTLS)
    secure: false,
    hideSTARTTLS: !tlsOptions,
    ...(tlsOptions ? { key: tlsOptions.key, cert: tlsOptions.cert, minVersion: 'TLSv1.2' } : {}),
    size: maxMessageSize,
    maxClients: overrides.maxClients ?? config.smtp.maxClients,
    socketTimeout: overrides.socketTimeout ?? config.smtp.socketTimeout,
    logger: false,

    onMailFrom(_address, session, callback) {
      // Reset per-transaction recipient list for pipelined/reused connections
      session.recipientMailboxes = [];
      callback();
    },

    onRcptTo(address, session, callback) {
      validateRecipient(address.address, { storageDir })
        .then(({ mailbox }) => {
          if (!Array.isArray(session.recipientMailboxes)) {
            session.recipientMailboxes = [];
          }
          session.recipientMailboxes.push(mailbox);
          callback();
        })
        .catch((err) => {
          callback(err);
        });
    },

    onData(stream, session, callback) {
      const recipients = session.recipientMailboxes || [];
      receiveMessageStream(stream, session, recipients, { storageDir, maxMessageSize })
        .then((results) => {
          session.recipientMailboxes = [];
          if (!overrides.silent) {
            const summary = results
              .map((r) => (r.duplicate ? `${r.address} (duplicate skipped)` : `${r.address} (stored)`))
              .join(', ');
            console.log(`[SMTP] Accepted message -> ${summary}`);
          }
          callback();
        })
        .catch((err) => {
          session.recipientMailboxes = [];
          if (!overrides.silent) {
            console.warn(`[SMTP] Rejected message: ${err.message}`);
          }
          callback(err);
        });
    },
  };

  const server = new SMTPServer(serverOptions);

  server.on('error', (err) => {
    if (!overrides.silent) {
      console.error(`[SMTP] Server error: ${err.message}`);
    }
  });

  return server;
}

export async function startSmtpServer(overrides = {}) {
  const config = loadConfig();
  const host = overrides.host || config.smtp.host;
  const port = overrides.port ?? config.smtp.port;
  const storageDir = overrides.storageDir ?? config.storageDir;

  await ensureStorageLayout(storageDir);
  const server = createSmtpServer({ ...overrides, storageDir });

  const actualPort = await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const addr = server.server?.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });

  return { server, host, port: actualPort };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  startSmtpServer()
    .then(({ server, host, port }) => {
      console.log(`[SMTP] Listening on ${host}:${port} (receive-only)`);

      const shutdown = (signal) => {
        console.log(`[SMTP] Received ${signal}, shutting down...`);
        server.close(() => process.exit(0));
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      if (err.code === 'EACCES' && loadConfig().smtp.port < 1024) {
        console.error(
          `[SMTP] Permission denied binding to port ${loadConfig().smtp.port}. In production, run with CAP_NET_BIND_SERVICE or set SMTP_PORT to a non-privileged port for local testing.`
        );
      } else {
        console.error(`[SMTP] Failed to start: ${err.message}`);
      }
      process.exit(1);
    });
}
