import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const DEFAULT_CONFIG = {
  server: {
    host: '0.0.0.0',
    port: 3000,
  },
  smtp: {
    host: '0.0.0.0',
    port: 25,
    hostname: 'mail.example.com',
    banner: 'Postbox SMTP Receiver',
    maxMessageSize: 26214400,
    maxClients: 50,
    socketTimeout: 60000,
    tls: {
      keyPath: '',
      certPath: '',
    },
  },
  dns: {
    verificationRecordPrefix: '_mailverify',
    mxPriority: 10,
  },
  storage: {
    directory: './storage',
  },
};

export function loadConfig() {
  const configPath = path.join(PROJECT_ROOT, 'config', 'config.json');
  let fileConfig = {};
  try {
    const raw = fsSync.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw);
  } catch {
    fileConfig = {};
  }

  const smtpPortEnv = Number.parseInt(process.env.SMTP_PORT ?? '', 10);
  const webPortEnv = Number.parseInt(process.env.PORT ?? '', 10);
  const maxSizeEnv = Number.parseInt(process.env.MAX_MESSAGE_SIZE ?? '', 10);

  const storageDirRaw = process.env.STORAGE_DIR?.trim() || fileConfig.storage?.directory || DEFAULT_CONFIG.storage.directory;
  const storageDir = path.resolve(PROJECT_ROOT, storageDirRaw);

  return {
    server: {
      host: process.env.HOST?.trim() || fileConfig.server?.host || DEFAULT_CONFIG.server.host,
      port: Number.isFinite(webPortEnv) && webPortEnv > 0 ? webPortEnv : (fileConfig.server?.port ?? DEFAULT_CONFIG.server.port),
    },
    smtp: {
      host: process.env.SMTP_HOST?.trim() || fileConfig.smtp?.host || DEFAULT_CONFIG.smtp.host,
      port: Number.isFinite(smtpPortEnv) && smtpPortEnv > 0 ? smtpPortEnv : (fileConfig.smtp?.port ?? DEFAULT_CONFIG.smtp.port),
      hostname: (process.env.MAIL_HOSTNAME?.trim() || fileConfig.smtp?.hostname || DEFAULT_CONFIG.smtp.hostname).toLowerCase(),
      banner: fileConfig.smtp?.banner || DEFAULT_CONFIG.smtp.banner,
      maxMessageSize: Number.isFinite(maxSizeEnv) && maxSizeEnv > 0
        ? maxSizeEnv
        : (fileConfig.smtp?.maxMessageSize ?? DEFAULT_CONFIG.smtp.maxMessageSize),
      maxClients: fileConfig.smtp?.maxClients ?? DEFAULT_CONFIG.smtp.maxClients,
      socketTimeout: fileConfig.smtp?.socketTimeout ?? DEFAULT_CONFIG.smtp.socketTimeout,
      tls: {
        keyPath: process.env.TLS_KEY_PATH?.trim() || fileConfig.smtp?.tls?.keyPath || '',
        certPath: process.env.TLS_CERT_PATH?.trim() || fileConfig.smtp?.tls?.certPath || '',
      },
    },
    dns: {
      verificationRecordPrefix: fileConfig.dns?.verificationRecordPrefix || DEFAULT_CONFIG.dns.verificationRecordPrefix,
      mxPriority: fileConfig.dns?.mxPriority ?? DEFAULT_CONFIG.dns.mxPriority,
    },
    storageDir,
  };
}

export function getStoragePaths(customStorageDir) {
  const storageDir = customStorageDir ? path.resolve(customStorageDir) : loadConfig().storageDir;
  return {
    storageDir,
    domainsFile: path.join(storageDir, 'domains.json'),
    mailboxesFile: path.join(storageDir, 'mailboxes.json'),
    mailboxesDir: path.join(storageDir, 'mailboxes'),
    authFile: path.join(storageDir, 'auth.json'),
  };
}

export async function ensureStorageLayout(customStorageDir) {
  const paths = getStoragePaths(customStorageDir);
  await fs.mkdir(paths.storageDir, { recursive: true });
  await fs.mkdir(paths.mailboxesDir, { recursive: true });

  for (const file of [paths.domainsFile, paths.mailboxesFile]) {
    try {
      await fs.access(file);
    } catch {
      await atomicWriteJson(file, []);
    }
  }
  return paths;
}

export function assertInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Path traversal rejected');
  }
  return resolvedTarget;
}

export function isSafeId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value) && !value.includes('..');
}

export async function atomicWriteFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  let handle;
  try {
    handle = await fs.open(tempPath, 'wx', mode);
    if (Buffer.isBuffer(content)) {
      await handle.writeFile(content);
    } else {
      await handle.writeFile(content, 'utf8');
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

export async function atomicWriteJson(filePath, data) {
  await atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', 0o600);
}

export async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
}

const inProcessQueues = new Map();

export async function withFileLock(targetFile, fn) {
  const lockKey = path.resolve(targetFile);
  const lockPath = `${lockKey}.lock`;

  const previous = inProcessQueues.get(lockKey) || Promise.resolve();
  let releaseQueue;
  const current = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  inProcessQueues.set(lockKey, previous.then(() => current));

  await previous;
  let acquired = false;
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const deadline = Date.now() + 5000;
    while (true) {
      try {
        const handle = await fs.open(lockPath, 'wx', 0o600);
        await handle.writeFile(String(process.pid));
        await handle.close();
        acquired = true;
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        // Recover stale lock older than 10 seconds
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > 10000) {
            await fs.unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for storage lock');
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    return await fn();
  } finally {
    if (acquired) {
      await fs.unlink(lockPath).catch(() => {});
    }
    releaseQueue();
    if (inProcessQueues.get(lockKey) === current) {
      inProcessQueues.delete(lockKey);
    }
  }
}

export function normalizeDomain(input) {
  if (typeof input !== 'string') return '';
  return input.trim().toLowerCase().replace(/\.+$/, '');
}

export function isValidDomain(domain) {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  );
}

function normalizeDnsHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.+$/, '');
}

export function buildDnsRecords(domain, config = loadConfig()) {
  const txtHost = `${config.dns.verificationRecordPrefix}.${domain.name}`;
  return {
    txt: {
      type: 'TXT',
      host: config.dns.verificationRecordPrefix,
      fqdn: txtHost,
      value: domain.verificationToken,
    },
    mx: {
      type: 'MX',
      host: '@',
      fqdn: domain.name,
      priority: config.dns.mxPriority,
      value: config.smtp.hostname,
    },
  };
}

export function serializeDomain(domain, config = loadConfig()) {
  return {
    id: domain.id,
    name: domain.name,
    enabled: Boolean(domain.enabled),
    verified: Boolean(domain.verified),
    dnsStatus: domain.dnsStatus || {
      txtVerified: false,
      mxVerified: false,
      checkedAt: null,
      mxRecords: [],
      error: null,
    },
    dnsRecords: buildDnsRecords(domain, config),
    createdAt: domain.createdAt,
    verifiedAt: domain.verifiedAt || null,
  };
}

export async function listDomains(options = {}) {
  const config = loadConfig();
  const paths = await ensureStorageLayout(options.storageDir);
  const domains = await readJsonFile(paths.domainsFile, []);
  return domains.map((d) => serializeDomain(d, config));
}

export async function findDomainByName(name, options = {}) {
  const normalized = normalizeDomain(name);
  if (!normalized) return null;
  const paths = await ensureStorageLayout(options.storageDir);
  const domains = await readJsonFile(paths.domainsFile, []);
  return domains.find((d) => d.name === normalized) || null;
}

export async function getDomainById(id, options = {}) {
  if (!isSafeId(id)) return null;
  const paths = await ensureStorageLayout(options.storageDir);
  const domains = await readJsonFile(paths.domainsFile, []);
  return domains.find((d) => d.id === id) || null;
}

export async function addDomain(rawDomain, options = {}) {
  const name = normalizeDomain(rawDomain);
  if (!isValidDomain(name)) {
    const err = new Error('Enter a valid domain name (for example, example.com).');
    err.status = 400;
    throw err;
  }

  const config = loadConfig();
  const paths = await ensureStorageLayout(options.storageDir);

  return withFileLock(paths.domainsFile, async () => {
    const domains = await readJsonFile(paths.domainsFile, []);
    if (domains.some((d) => d.name === name)) {
      const err = new Error('This domain is already connected.');
      err.status = 409;
      throw err;
    }

    const token = `mail-verify=${crypto.randomBytes(18).toString('hex')}`;
    const record = {
      id: crypto.randomUUID(),
      name,
      enabled: false,
      verified: false,
      verificationToken: token,
      dnsStatus: {
        txtVerified: false,
        mxVerified: false,
        checkedAt: null,
        mxRecords: [],
        error: null,
      },
      createdAt: new Date().toISOString(),
      verifiedAt: null,
    };

    domains.push(record);
    await atomicWriteJson(paths.domainsFile, domains);
    return serializeDomain(record, config);
  });
}

export async function removeDomain(id, options = {}) {
  if (!isSafeId(id)) {
    const err = new Error('Invalid domain identifier.');
    err.status = 400;
    throw err;
  }

  const paths = await ensureStorageLayout(options.storageDir);
  return withFileLock(paths.domainsFile, async () => {
    const domains = await readJsonFile(paths.domainsFile, []);
    const index = domains.findIndex((d) => d.id === id);
    if (index === -1) {
      const err = new Error('Domain not found.');
      err.status = 404;
      throw err;
    }

    const [removed] = domains.splice(index, 1);
    await atomicWriteJson(paths.domainsFile, domains);
    return removed;
  });
}

export async function verifyDomain(id, options = {}) {
  if (!isSafeId(id)) {
    const err = new Error('Invalid domain identifier.');
    err.status = 400;
    throw err;
  }

  const config = loadConfig();
  const paths = await ensureStorageLayout(options.storageDir);
  const resolver = options.dnsResolver || dns;

  const existing = await getDomainById(id, options);
  if (!existing) {
    const err = new Error('Domain not found.');
    err.status = 404;
    throw err;
  }

  const expectedTxtHost = `${config.dns.verificationRecordPrefix}.${existing.name}`;
  const expectedMxHost = normalizeDnsHost(config.smtp.hostname);

  let txtVerified = false;
  let mxVerified = false;
  let mxRecords = [];
  const errors = [];

  try {
    const txtResults = await resolver.resolveTxt(expectedTxtHost);
    const flattened = txtResults.map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)).trim());
    txtVerified = flattened.includes(existing.verificationToken);
    if (!txtVerified) {
      errors.push(`TXT record found at ${expectedTxtHost}, but it does not match the verification token.`);
    }
  } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') {
      errors.push(`No TXT record found at ${expectedTxtHost}.`);
    } else {
      errors.push(`TXT lookup failed: ${err.code || err.message}`);
    }
  }

  try {
    const mxResults = await resolver.resolveMx(existing.name);
    mxRecords = mxResults
      .map((entry) => ({
        exchange: normalizeDnsHost(entry.exchange),
        priority: entry.priority,
      }))
      .sort((a, b) => a.priority - b.priority);
    mxVerified = mxRecords.some((entry) => entry.exchange === expectedMxHost);
    if (!mxVerified) {
      errors.push(`MX record for ${existing.name} does not point to ${expectedMxHost}.`);
    }
  } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') {
      errors.push(`No MX record found for ${existing.name}.`);
    } else {
      errors.push(`MX lookup failed: ${err.code || err.message}`);
    }
  }

  const checkedAt = new Date().toISOString();

  return withFileLock(paths.domainsFile, async () => {
    const domains = await readJsonFile(paths.domainsFile, []);
    const domain = domains.find((d) => d.id === id);
    if (!domain) {
      const err = new Error('Domain not found.');
      err.status = 404;
      throw err;
    }

    domain.verified = txtVerified;
    domain.enabled = txtVerified;
    if (txtVerified && !domain.verifiedAt) {
      domain.verifiedAt = checkedAt;
    } else if (!txtVerified) {
      domain.verifiedAt = null;
    }

    domain.dnsStatus = {
      txtVerified,
      mxVerified,
      checkedAt,
      mxRecords,
      error: errors.length > 0 ? errors.join(' ') : null,
    };

    await atomicWriteJson(paths.domainsFile, domains);
    return serializeDomain(domain, config);
  });
}
