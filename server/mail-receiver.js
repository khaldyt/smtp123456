import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { findDomainByName, loadConfig } from './domain-manager.js';
import { findMailboxByAddress, getMailboxDirsForRecord, normalizeAddress } from './mailbox-manager.js';
import { recordIncomingMessage } from './message-manager.js';

function createSmtpError(message, responseCode = 550) {
  const err = new Error(message);
  err.responseCode = responseCode;
  return err;
}

export async function validateRecipient(rawAddress, options = {}) {
  const address = normalizeAddress(rawAddress);
  const atIndex = address.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === address.length - 1 || address.includes(' ')) {
    throw createSmtpError('5.1.3 Invalid recipient address syntax', 550);
  }

  const domainName = address.slice(atIndex + 1);
  const domain = await findDomainByName(domainName, options);
  if (!domain) {
    throw createSmtpError('5.1.1 Unknown destination domain', 550);
  }

  if (!domain.verified || !domain.enabled) {
    throw createSmtpError('5.7.1 Domain is not verified or enabled for receiving mail', 550);
  }

  const mailbox = await findMailboxByAddress(address, options);
  if (!mailbox || mailbox.enabled === false) {
    throw createSmtpError('5.1.1 Recipient mailbox does not exist', 550);
  }

  return { domain, mailbox };
}

function readStreamWithLimit(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        fail(createSmtpError('5.3.4 Message size exceeds fixed limit', 552));
        return;
      }
      chunks.push(chunk);
    });

    stream.on('error', (err) => {
      fail(createSmtpError(`4.3.0 Stream error while receiving message: ${err.message}`, 451));
    });

    stream.on('end', () => {
      if (settled) return;
      if (stream.sizeExceeded) {
        fail(createSmtpError('5.3.4 Message size exceeds fixed limit', 552));
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

async function writeTempEml(messagesDir, rawBuffer) {
  await fs.mkdir(messagesDir, { recursive: true });
  const tempPath = path.join(messagesDir, `.tmp-${process.pid}-${crypto.randomUUID()}.eml`);
  let handle;
  try {
    handle = await fs.open(tempPath, 'wx', 0o600);
    await handle.writeFile(rawBuffer);
    await handle.sync();
    await handle.close();
    handle = null;
    return tempPath;
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

export async function receiveMessageStream(stream, session, recipients, options = {}) {
  const config = loadConfig();
  const maxMessageSize = options.maxMessageSize ?? config.smtp.maxMessageSize;

  if (!Array.isArray(recipients) || recipients.length === 0) {
    stream.resume();
    throw createSmtpError('5.5.1 No valid recipients specified', 550);
  }

  const rawBuffer = await readStreamWithLimit(stream, maxMessageSize);
  const sha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  const envelopeFrom = session?.envelope?.mailFrom ? session.envelope.mailFrom.address : '';

  // Deduplicate recipients within the same SMTP envelope
  const uniqueMailboxes = [];
  const seen = new Set();
  for (const recipient of recipients) {
    if (!seen.has(recipient.address)) {
      seen.add(recipient.address);
      uniqueMailboxes.push(recipient);
    }
  }

  const delivered = [];
  const tempFiles = [];

  try {
    // Stage and fsync all temporary .eml files before reporting success
    for (const mailbox of uniqueMailboxes) {
      const dirs = await getMailboxDirsForRecord(mailbox, options);
      const tempEmlPath = await writeTempEml(dirs.messagesDir, rawBuffer);
      tempFiles.push({ mailbox, tempEmlPath });
    }

    // Atomically commit each staged message into its mailbox
    for (const item of tempFiles) {
      const result = await recordIncomingMessage({
        mailbox: item.mailbox,
        tempEmlPath: item.tempEmlPath,
        rawBuffer,
        envelopeFrom,
        envelopeTo: item.mailbox.address,
        sha256,
        options,
      });
      delivered.push({
        address: item.mailbox.address,
        duplicate: Boolean(result.duplicate),
        id: result.message?.id || null,
      });
    }

    return delivered;
  } catch (err) {
    // Clean up any uncommitted temp files
    for (const item of tempFiles) {
      await fs.unlink(item.tempEmlPath).catch(() => {});
    }
    if (err.responseCode) {
      throw err;
    }
    throw createSmtpError('4.3.0 Temporary storage failure while saving message', 451);
  }
}
