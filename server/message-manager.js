import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import sanitizeHtml from 'sanitize-html';
import {
  assertInsideDir,
  atomicWriteJson,
  ensureStorageLayout,
  isSafeId,
  readJsonFile,
  withFileLock,
} from './domain-manager.js';
import { getMailboxById, getMailboxDirsForRecord } from './mailbox-manager.js';

function sanitizeAttachmentFilename(rawName, index) {
  const base = path.basename(String(rawName || `attachment-${index + 1}`));
  const cleaned = base.replace(/[^\w.\- ()]/g, '_').replace(/^\.+/, '').trim();
  return cleaned || `attachment-${index + 1}`;
}

function formatAddressList(addressObject) {
  if (!addressObject) return '';
  if (typeof addressObject === 'string') return addressObject;
  if (typeof addressObject.text === 'string' && addressObject.text.trim()) {
    return addressObject.text.trim();
  }
  if (Array.isArray(addressObject.value)) {
    return addressObject.value
      .map((entry) => (entry.name ? `${entry.name} <${entry.address}>` : entry.address))
      .filter(Boolean)
      .join(', ');
  }
  return '';
}

export function sanitizeEmailHtml(html) {
  if (typeof html !== 'string' || !html.trim()) return '';
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat([
      'img',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'table',
      'thead',
      'tbody',
      'tfoot',
      'tr',
      'th',
      'td',
      'colgroup',
      'col',
      'caption',
      'hr',
      'br',
      'span',
      'div',
      'pre',
      'code',
      'blockquote',
      'font',
      'center',
      'small',
      'sub',
      'sup',
      'mark',
      'figure',
      'figcaption',
    ]),
    allowedAttributes: {
      '*': ['style', 'class', 'title', 'align', 'valign', 'bgcolor', 'color', 'width', 'height', 'cellpadding', 'cellspacing', 'border', 'colspan', 'rowspan', 'dir', 'lang'],
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'style'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'cid', 'data'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto'],
      img: ['http', 'https', 'data', 'cid'],
    },
    allowProtocolRelative: false,
    allowVulnerableTags: false,
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: {
          ...attribs,
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
        },
      }),
    },
    exclusiveFilter: (frame) => {
      if (frame.tag === 'img' && typeof frame.attribs.src === 'string') {
        const src = frame.attribs.src.trim().toLowerCase();
        if (src.startsWith('data:') && !/^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(src)) {
          return true;
        }
      }
      return false;
    },
  });
}

function buildAttachmentId(index, filename) {
  return crypto.createHash('sha1').update(`${index}:${filename}`).digest('hex').slice(0, 16);
}

function serializeAttachmentMeta(att, index) {
  const filename = sanitizeAttachmentFilename(att.filename, index);
  const contentType = String(att.contentType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const size = Number.isFinite(att.size) ? att.size : (Buffer.isBuffer(att.content) ? att.content.length : 0);
  return {
    id: buildAttachmentId(index, filename),
    filename,
    contentType,
    size,
    contentId: att.cid || null,
  };
}

function serializeMessageSummary(entry) {
  return {
    id: entry.id,
    mailboxId: entry.mailboxId,
    from: entry.from,
    to: entry.to,
    subject: entry.subject,
    date: entry.date,
    receivedAt: entry.receivedAt,
    size: entry.size,
    read: Boolean(entry.read),
    hasAttachments: Array.isArray(entry.attachments) && entry.attachments.length > 0,
    attachmentCount: Array.isArray(entry.attachments) ? entry.attachments.length : 0,
  };
}

export async function recordIncomingMessage({
  mailbox,
  tempEmlPath,
  rawBuffer,
  envelopeFrom,
  envelopeTo,
  sha256,
  options = {},
}) {
  const dirs = await getMailboxDirsForRecord(mailbox, options);
  await fs.mkdir(dirs.messagesDir, { recursive: true });

  const parsed = await simpleParser(rawBuffer);
  const headerMessageId = typeof parsed.messageId === 'string' ? parsed.messageId.trim() : '';

  return withFileLock(dirs.indexFile, async () => {
    const entries = await readJsonFile(dirs.indexFile, []);

    // Duplicate prevention: match Message-ID + SHA-256 within this mailbox
    const isDuplicate = entries.some(
      (item) =>
        (headerMessageId && item.messageIdHeader === headerMessageId && item.sha256 === sha256) ||
        (item.sha256 && item.sha256 === sha256 && Date.now() - Date.parse(item.receivedAt) < 5 * 60 * 1000)
    );

    if (isDuplicate) {
      if (tempEmlPath) {
        await fs.unlink(tempEmlPath).catch(() => {});
      }
      return { duplicate: true };
    }

    const id = crypto.randomUUID();
    const emlFilename = `${id}.eml`;
    const finalEmlPath = assertInsideDir(dirs.messagesDir, path.join(dirs.messagesDir, emlFilename));

    if (tempEmlPath) {
      await fs.rename(tempEmlPath, finalEmlPath);
    } else {
      const tmp = path.join(dirs.messagesDir, `.tmp-${process.pid}-${id}`);
      const handle = await fs.open(tmp, 'wx', 0o600);
      await handle.writeFile(rawBuffer);
      await handle.sync();
      await handle.close();
      await fs.rename(tmp, finalEmlPath);
    }

    const attachments = (parsed.attachments || []).map((att, idx) => serializeAttachmentMeta(att, idx));
    const dateValue = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime())
      ? parsed.date.toISOString()
      : new Date().toISOString();

    const record = {
      id,
      mailboxId: mailbox.id,
      address: mailbox.address,
      messageIdHeader: headerMessageId || null,
      sha256,
      from: formatAddressList(parsed.from) || envelopeFrom || 'Unknown sender',
      to: formatAddressList(parsed.to) || envelopeTo || mailbox.address,
      cc: formatAddressList(parsed.cc) || null,
      subject: (parsed.subject || '(No subject)').trim() || '(No subject)',
      date: dateValue,
      receivedAt: new Date().toISOString(),
      size: rawBuffer.length,
      read: false,
      emlFile: emlFilename,
      attachments,
    };

    entries.unshift(record);
    await atomicWriteJson(dirs.indexFile, entries);
    return { duplicate: false, message: serializeMessageSummary(record) };
  });
}

export async function listMessagesForMailbox(mailboxId, options = {}) {
  const mailbox = await getMailboxById(mailboxId, options);
  if (!mailbox) {
    const err = new Error('Mailbox not found.');
    err.status = 404;
    throw err;
  }

  const dirs = await getMailboxDirsForRecord(mailbox, options);
  const entries = await readJsonFile(dirs.indexFile, []);
  return entries.map(serializeMessageSummary);
}

async function locateMessageRecord(messageId, options = {}) {
  if (!isSafeId(messageId)) {
    const err = new Error('Invalid message identifier.');
    err.status = 400;
    throw err;
  }

  const paths = await ensureStorageLayout(options.storageDir);
  const mailboxes = await readJsonFile(paths.mailboxesFile, []);

  for (const mailbox of mailboxes) {
    const dirs = await getMailboxDirsForRecord(mailbox, options);
    const entries = await readJsonFile(dirs.indexFile, []);
    const found = entries.find((entry) => entry.id === messageId);
    if (found) {
      return { mailbox, dirs, record: found };
    }
  }

  return null;
}

export async function getMessageById(messageId, options = {}) {
  const located = await locateMessageRecord(messageId, options);
  if (!located) {
    const err = new Error('Message not found.');
    err.status = 404;
    throw err;
  }

  const { dirs, record } = located;

  // Mark as read on open
  if (!record.read) {
    await withFileLock(dirs.indexFile, async () => {
      const entries = await readJsonFile(dirs.indexFile, []);
      const target = entries.find((e) => e.id === record.id);
      if (target && !target.read) {
        target.read = true;
        await atomicWriteJson(dirs.indexFile, entries);
        record.read = true;
      }
    });
  }

  return {
    id: record.id,
    mailboxId: record.mailboxId,
    from: record.from,
    to: record.to,
    cc: record.cc || null,
    subject: record.subject,
    date: record.date,
    receivedAt: record.receivedAt,
    size: record.size,
    read: Boolean(record.read),
    attachments: Array.isArray(record.attachments) ? record.attachments : [],
  };
}

export async function getMessageContent(messageId, options = {}) {
  const located = await locateMessageRecord(messageId, options);
  if (!located) {
    const err = new Error('Message not found.');
    err.status = 404;
    throw err;
  }

  const { dirs, record } = located;
  const emlFilename = record.emlFile || `${record.id}.eml`;
  if (!isSafeId(emlFilename)) {
    const err = new Error('Invalid message file reference.');
    err.status = 400;
    throw err;
  }

  const emlPath = assertInsideDir(dirs.messagesDir, path.join(dirs.messagesDir, emlFilename));
  let rawBuffer;
  try {
    rawBuffer = await fs.readFile(emlPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const notFound = new Error('Message file not found.');
      notFound.status = 404;
      throw notFound;
    }
    throw err;
  }

  const parsed = await simpleParser(rawBuffer);
  const rawHtml = typeof parsed.html === 'string' ? parsed.html : '';
  const sanitizedHtml = rawHtml ? sanitizeEmailHtml(rawHtml) : '';
  const textContent = typeof parsed.text === 'string' ? parsed.text : '';
  const attachments = (parsed.attachments || []).map((att, idx) => serializeAttachmentMeta(att, idx));

  return {
    id: record.id,
    text: textContent,
    html: sanitizedHtml,
    hasHtml: Boolean(sanitizedHtml),
    hasText: Boolean(textContent),
    attachments,
  };
}

export async function getMessageAttachment(messageId, attachmentId, options = {}) {
  if (!isSafeId(attachmentId)) {
    const err = new Error('Invalid attachment identifier.');
    err.status = 400;
    throw err;
  }

  const located = await locateMessageRecord(messageId, options);
  if (!located) {
    const err = new Error('Message not found.');
    err.status = 404;
    throw err;
  }

  const { dirs, record } = located;
  const emlFilename = record.emlFile || `${record.id}.eml`;
  const emlPath = assertInsideDir(dirs.messagesDir, path.join(dirs.messagesDir, emlFilename));
  const rawBuffer = await fs.readFile(emlPath);
  const parsed = await simpleParser(rawBuffer);
  const attachments = parsed.attachments || [];

  for (let i = 0; i < attachments.length; i++) {
    const meta = serializeAttachmentMeta(attachments[i], i);
    if (meta.id === attachmentId) {
      return {
        filename: meta.filename,
        contentType: meta.contentType,
        size: meta.size,
        content: attachments[i].content,
      };
    }
  }

  const err = new Error('Attachment not found.');
  err.status = 404;
  throw err;
}
