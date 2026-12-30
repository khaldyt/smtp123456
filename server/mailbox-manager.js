import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertInsideDir,
  atomicWriteJson,
  ensureStorageLayout,
  getDomainById,
  isSafeId,
  readJsonFile,
  withFileLock,
} from './domain-manager.js';

export function normalizeAddress(input) {
  if (typeof input !== 'string') return '';
  return input.trim().toLowerCase();
}

export function isValidLocalPart(localPart) {
  if (!localPart || localPart.length > 64) return false;
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) {
    return false;
  }
  return /^[a-z0-9._+-]+$/.test(localPart);
}

export function getMailboxDirectories(address, customStorageDir) {
  const normalized = normalizeAddress(address);
  if (!normalized || normalized.includes('/') || normalized.includes('\\') || normalized.includes('..')) {
    throw new Error('Invalid mailbox address');
  }
  const paths = {
    mailboxesDir: path.resolve(customStorageDir || path.resolve(process.cwd(), 'storage'), 'mailboxes'),
  };
  const mailboxDir = assertInsideDir(paths.mailboxesDir, path.join(paths.mailboxesDir, normalized));
  const messagesDir = assertInsideDir(mailboxDir, path.join(mailboxDir, 'messages'));
  const indexFile = assertInsideDir(mailboxDir, path.join(mailboxDir, 'index.json'));
  return { mailboxDir, messagesDir, indexFile };
}

async function resolveStorageMailboxesDir(storageDir) {
  const paths = await ensureStorageLayout(storageDir);
  return paths;
}

export async function getMailboxDirsForRecord(mailbox, options = {}) {
  const paths = await resolveStorageMailboxesDir(options.storageDir);
  const mailboxDir = assertInsideDir(paths.mailboxesDir, path.join(paths.mailboxesDir, mailbox.address));
  const messagesDir = assertInsideDir(mailboxDir, path.join(mailboxDir, 'messages'));
  const indexFile = assertInsideDir(mailboxDir, path.join(mailboxDir, 'index.json'));
  return { mailboxDir, messagesDir, indexFile };
}

function serializeMailbox(mailbox, stats = { total: 0, unread: 0 }) {
  return {
    id: mailbox.id,
    address: mailbox.address,
    localPart: mailbox.localPart,
    domainId: mailbox.domainId,
    domain: mailbox.domain,
    enabled: mailbox.enabled !== false,
    messageCount: stats.total,
    unreadCount: stats.unread,
    createdAt: mailbox.createdAt,
  };
}

export async function listMailboxes(options = {}) {
  const paths = await ensureStorageLayout(options.storageDir);
  const mailboxes = await readJsonFile(paths.mailboxesFile, []);
  const results = [];

  for (const mb of mailboxes) {
    let stats = { total: 0, unread: 0 };
    try {
      const dirs = await getMailboxDirsForRecord(mb, options);
      const entries = await readJsonFile(dirs.indexFile, []);
      if (Array.isArray(entries)) {
        stats = {
          total: entries.length,
          unread: entries.filter((m) => !m.read).length,
        };
      }
    } catch {
      stats = { total: 0, unread: 0 };
    }
    results.push(serializeMailbox(mb, stats));
  }

  return results;
}

export async function findMailboxByAddress(address, options = {}) {
  const normalized = normalizeAddress(address);
  if (!normalized) return null;
  const paths = await ensureStorageLayout(options.storageDir);
  const mailboxes = await readJsonFile(paths.mailboxesFile, []);
  return mailboxes.find((m) => m.address === normalized) || null;
}

export async function getMailboxById(id, options = {}) {
  if (!isSafeId(id)) return null;
  const paths = await ensureStorageLayout(options.storageDir);
  const mailboxes = await readJsonFile(paths.mailboxesFile, []);
  return mailboxes.find((m) => m.id === id) || null;
}

export async function createMailbox({ localPart, domainId, address }, options = {}) {
  const paths = await ensureStorageLayout(options.storageDir);

  let resolvedLocal = typeof localPart === 'string' ? localPart.trim().toLowerCase() : '';
  let domainRecord = null;

  if (typeof address === 'string' && address.includes('@') && (!resolvedLocal || !domainId)) {
    const parts = normalizeAddress(address).split('@');
    if (parts.length !== 2) {
      const err = new Error('Enter a valid email address.');
      err.status = 400;
      throw err;
    }
    resolvedLocal = parts[0];
    const domains = await readJsonFile(paths.domainsFile, []);
    domainRecord = domains.find((d) => d.name === parts[1]) || null;
  } else if (domainId) {
    domainRecord = await getDomainById(domainId, options);
  }

  if (!domainRecord) {
    const err = new Error('Selected domain does not exist.');
    err.status = 400;
    throw err;
  }

  if (!isValidLocalPart(resolvedLocal)) {
    const err = new Error('Mailbox name may only contain letters, numbers, dots, hyphens, underscores, or plus signs.');
    err.status = 400;
    throw err;
  }

  const fullAddress = `${resolvedLocal}@${domainRecord.name}`;

  return withFileLock(paths.mailboxesFile, async () => {
    const mailboxes = await readJsonFile(paths.mailboxesFile, []);
    if (mailboxes.some((m) => m.address === fullAddress)) {
      const err = new Error('This email address already exists.');
      err.status = 409;
      throw err;
    }

    const record = {
      id: crypto.randomUUID(),
      address: fullAddress,
      localPart: resolvedLocal,
      domainId: domainRecord.id,
      domain: domainRecord.name,
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    const dirs = await getMailboxDirsForRecord(record, options);
    await fs.mkdir(dirs.messagesDir, { recursive: true });
    await atomicWriteJson(dirs.indexFile, []);

    mailboxes.push(record);
    await atomicWriteJson(paths.mailboxesFile, mailboxes);
    return serializeMailbox(record, { total: 0, unread: 0 });
  });
}

export async function removeMailbox(id, options = {}) {
  if (!isSafeId(id)) {
    const err = new Error('Invalid mailbox identifier.');
    err.status = 400;
    throw err;
  }

  const paths = await ensureStorageLayout(options.storageDir);
  return withFileLock(paths.mailboxesFile, async () => {
    const mailboxes = await readJsonFile(paths.mailboxesFile, []);
    const index = mailboxes.findIndex((m) => m.id === id);
    if (index === -1) {
      const err = new Error('Mailbox not found.');
      err.status = 404;
      throw err;
    }

    const [removed] = mailboxes.splice(index, 1);
    await atomicWriteJson(paths.mailboxesFile, mailboxes);

    try {
      const dirs = await getMailboxDirsForRecord(removed, options);
      await fs.rm(dirs.mailboxDir, { recursive: true, force: true });
    } catch {
      // Directory may already be absent
    }

    return removed;
  });
}

export async function removeMailboxesByDomain(domainId, options = {}) {
  if (!isSafeId(domainId)) return [];
  const paths = await ensureStorageLayout(options.storageDir);

  return withFileLock(paths.mailboxesFile, async () => {
    const mailboxes = await readJsonFile(paths.mailboxesFile, []);
    const kept = [];
    const removed = [];

    for (const mb of mailboxes) {
      if (mb.domainId === domainId) {
        removed.push(mb);
      } else {
        kept.push(mb);
      }
    }

    if (removed.length > 0) {
      await atomicWriteJson(paths.mailboxesFile, kept);
      for (const mb of removed) {
        try {
          const dirs = await getMailboxDirsForRecord(mb, options);
          await fs.rm(dirs.mailboxDir, { recursive: true, force: true });
        } catch {
          // Ignore missing dir
        }
      }
    }

    return removed;
  });
}
