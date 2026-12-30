const state = {
  token: null, // In-memory only (never persisted in localStorage)
  username: 'admin',
  authConfigured: false,
  activePage: 'domains',
  domains: [],
  expandedDomainIds: new Set(),
  verifyingDomainIds: new Set(),
  mailboxes: [],
  selectedMailboxId: null,
  messages: [],
  searchQuery: '',
  selectedMessageId: null,
  selectedMessage: null,
  selectedContent: null,
  viewFormat: 'html',
  mobileInboxView: 'mailboxes',
  confirmCallback: null,
};

let toastTimer = null;

function $(id) {
  return document.getElementById(id);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') {
      node.className = value;
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value);
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(value)) {
        node.dataset[dk] = dv;
      }
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function showToast(message, isError = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.toggle('is-error', isError);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 3000);
}

function openConfirm(title, message, onConfirm) {
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  state.confirmCallback = onConfirm;
  $('confirm-modal').hidden = false;
  $('confirm-cancel-btn').focus();
}

function closeConfirm() {
  $('confirm-modal').hidden = true;
  state.confirmCallback = null;
}

async function apiFetch(url, options = {}) {
  const headers = {
    'X-Requested-With': 'fetch',
    ...(options.headers || {}),
  };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }

  const res = await fetch(url, { ...options, headers });

  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    state.token = null;
    await checkAuthStatus();
    throw new Error('Session expired. Please sign in again.');
  }

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;

  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  return data;
}

function formatDate(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatFullDate(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('Copied to clipboard');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    document.body.removeChild(area);
    showToast('Copied to clipboard');
  }
}

/* Authentication */
function showAuthScreen(configured, defaultUsername = 'admin') {
  state.authConfigured = configured;
  $('app-shell').hidden = true;
  $('auth-screen').hidden = false;
  $('auth-error').hidden = true;
  $('auth-password').value = '';
  $('auth-confirm').value = '';
  $('auth-username').value = defaultUsername || 'admin';

  if (configured) {
    $('auth-title').textContent = 'Sign in';
    $('auth-subtitle').textContent = 'Enter your administrator credentials to manage domains and read incoming mail.';
    $('auth-confirm-group').hidden = true;
    $('auth-confirm').required = false;
    $('auth-password').setAttribute('autocomplete', 'current-password');
    $('auth-submit').textContent = 'Sign in';
  } else {
    $('auth-title').textContent = 'Set up administrator account';
    $('auth-subtitle').textContent = 'Create a password (at least 8 characters) to protect your domains and incoming emails.';
    $('auth-confirm-group').hidden = false;
    $('auth-confirm').required = true;
    $('auth-password').setAttribute('autocomplete', 'new-password');
    $('auth-submit').textContent = 'Create account';
  }
}

function showAppShell() {
  $('auth-screen').hidden = true;
  $('app-shell').hidden = false;
  $('sidebar-user').textContent = `Signed in as ${state.username}`;
  switchPage(state.activePage);
}

async function checkAuthStatus() {
  try {
    const status = await apiFetch('/api/auth/status');
    state.authConfigured = status.configured;
    state.username = status.username || 'admin';

    if (status.authenticated && state.token) {
      showAppShell();
      await loadInitialData();
    } else {
      showAuthScreen(status.configured, state.username);
    }
  } catch (err) {
    showAuthScreen(true, 'admin');
    $('auth-error').textContent = err.message;
    $('auth-error').hidden = false;
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const errorEl = $('auth-error');
  const submitBtn = $('auth-submit');
  errorEl.hidden = true;

  const username = $('auth-username').value.trim();
  const password = $('auth-password').value;

  if (!state.authConfigured) {
    const confirm = $('auth-confirm').value;
    if (password.length < 8) {
      errorEl.textContent = 'Password must be at least 8 characters.';
      errorEl.hidden = false;
      return;
    }
    if (password !== confirm) {
      errorEl.textContent = 'Passwords do not match.';
      errorEl.hidden = false;
      return;
    }
  }

  submitBtn.disabled = true;
  try {
    const endpoint = state.authConfigured ? '/api/auth/login' : '/api/auth/setup';
    const data = await apiFetch(endpoint, {
      method: 'POST',
      body: { username, password },
    });
    state.token = data.token;
    state.username = data.username;
    state.authConfigured = true;
    showAppShell();
    await loadInitialData();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
}

async function handleLogout() {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Ignore logout network error
  }
  state.token = null;
  state.domains = [];
  state.mailboxes = [];
  state.messages = [];
  state.selectedMailboxId = null;
  state.selectedMessageId = null;
  state.selectedMessage = null;
  state.selectedContent = null;
  showAuthScreen(true, state.username);
}

/* Navigation */
function setMobileSidebar(open) {
  $('sidebar').classList.toggle('open', open);
  $('sidebar-backdrop').hidden = !open;
}

function switchPage(page) {
  state.activePage = page === 'inbox' ? 'inbox' : 'domains';
  $('page-domains').hidden = state.activePage !== 'domains';
  $('page-inbox').hidden = state.activePage !== 'inbox';

  document.querySelectorAll('.nav-item[data-page]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === state.activePage);
  });

  setMobileSidebar(false);

  if (state.activePage === 'domains') {
    renderDomains();
  } else {
    updateMobileInboxView();
    renderMailboxDomainOptions();
    renderMailboxes();
    renderMessages();
    renderMessageViewer();
  }
}

function updateMobileInboxView() {
  document.querySelector('.inbox-layout').dataset.mobileView = state.mobileInboxView;
}

/* Data Loading */
async function loadInitialData() {
  await Promise.all([loadDomains(), loadMailboxes()]);
}

async function loadDomains() {
  const domains = await apiFetch('/api/domains');
  state.domains = Array.isArray(domains) ? domains : [];
  renderDomains();
  renderMailboxDomainOptions();
}

async function loadMailboxes() {
  const mailboxes = await apiFetch('/api/mailboxes');
  state.mailboxes = Array.isArray(mailboxes) ? mailboxes : [];

  if (state.selectedMailboxId && !state.mailboxes.some((m) => m.id === state.selectedMailboxId)) {
    state.selectedMailboxId = null;
    state.messages = [];
    state.selectedMessageId = null;
    state.selectedMessage = null;
    state.selectedContent = null;
  }

  renderMailboxes();
  if (state.selectedMailboxId) {
    await loadMessages(state.selectedMailboxId, { keepReader: true });
  } else {
    renderMessages();
    renderMessageViewer();
  }
}

async function loadMessages(mailboxId, { keepReader = false } = {}) {
  const messages = await apiFetch(`/api/mailboxes/${encodeURIComponent(mailboxId)}/messages`);
  if (state.selectedMailboxId !== mailboxId) return;
  state.messages = Array.isArray(messages) ? messages : [];

  if (!keepReader) {
    state.selectedMessageId = null;
    state.selectedMessage = null;
    state.selectedContent = null;
  } else if (state.selectedMessageId && !state.messages.some((m) => m.id === state.selectedMessageId)) {
    state.selectedMessageId = null;
    state.selectedMessage = null;
    state.selectedContent = null;
  }

  renderMessages();
  renderMessageViewer();
}

/* Domains View */
function renderDnsPanel(domain) {
  const { txt, mx } = domain.dnsRecords;
  const status = domain.dnsStatus || {};

  const panel = el('div', { class: 'dns-panel' }, [
    el('h3', { class: 'dns-panel-title', text: 'DNS configuration' }),
    el('p', {
      class: 'dns-panel-desc',
      text: 'Add both records at your DNS provider, then click Verify to check ownership and mail routing.',
    }),
    el('table', { class: 'dns-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: 'Type' }),
          el('th', { text: 'Host' }),
          el('th', { text: 'Value' }),
          el('th', { text: '' }),
        ]),
      ]),
      el('tbody', {}, [
        el('tr', {}, [
          el('td', { class: 'mono', text: txt.type }),
          el('td', { class: 'mono', text: txt.host }),
          el('td', { class: 'dns-value', text: txt.value }),
          el('td', {}, [
            el('button', {
              type: 'button',
              class: 'btn btn-sm btn-secondary',
              text: 'Copy',
              onclick: () => copyText(txt.value),
            }),
          ]),
        ]),
        el('tr', {}, [
          el('td', { class: 'mono', text: mx.type }),
          el('td', { class: 'mono', text: mx.host }),
          el('td', { class: 'dns-value', text: `${mx.priority} ${mx.value}` }),
          el('td', {}, [
            el('button', {
              type: 'button',
              class: 'btn btn-sm btn-secondary',
              text: 'Copy',
              onclick: () => copyText(mx.value),
            }),
          ]),
        ]),
      ]),
    ]),
  ]);

  if (status.checkedAt) {
    const noteText = status.error
      ? status.error
      : 'Ownership TXT record and MX record are properly configured.';
    const noteClass = status.txtVerified && status.mxVerified ? 'dns-check-note is-ok' : 'dns-check-note is-error';
    panel.appendChild(
      el('p', {
        class: noteClass,
        text: `${noteText} Checked ${formatFullDate(status.checkedAt)}.`,
      })
    );
  }

  return panel;
}

function renderDomains() {
  const container = $('domains-container');
  container.replaceChildren();

  if (state.domains.length === 0) {
    container.appendChild(
      el('div', { class: 'empty-state' }, [
        el('p', { class: 'empty-state-title', text: 'No domains connected' }),
        el('p', {
          class: 'empty-state-desc',
          text: 'Add your domain to generate the TXT ownership record and MX instructions.',
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          text: 'Add domain',
          onclick: () => showAddDomainForm(true),
        }),
      ])
    );
    return;
  }

  for (const domain of state.domains) {
    const isExpanded = state.expandedDomainIds.has(domain.id);
    const isVerifying = state.verifyingDomainIds.has(domain.id);
    const mxOk = Boolean(domain.dnsStatus?.mxVerified);

    const statusLine = el('div', { class: 'domain-status-line' }, [
      el('span', {
        class: domain.verified ? 'status-ok' : 'status-pending',
        text: domain.verified ? 'Verified' : 'Pending verification',
      }),
      el('span', { class: 'sep', text: '·' }),
      el('span', { text: domain.enabled ? 'Enabled' : 'Disabled' }),
      el('span', { class: 'sep', text: '·' }),
      el('span', {
        class: mxOk ? 'status-ok' : '',
        text: mxOk ? 'MX configured' : 'MX not verified',
      }),
    ]);

    const row = el('div', { class: 'domain-row' }, [
      el('div', { class: 'domain-summary' }, [
        el('div', { class: 'domain-meta' }, [
          el('div', { class: 'domain-name', text: domain.name }),
          statusLine,
        ]),
        el('div', { class: 'domain-actions' }, [
          el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            text: isExpanded ? 'Hide DNS' : 'DNS records',
            onclick: () => {
              if (state.expandedDomainIds.has(domain.id)) {
                state.expandedDomainIds.delete(domain.id);
              } else {
                state.expandedDomainIds.add(domain.id);
              }
              renderDomains();
            },
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            text: isVerifying ? 'Checking...' : 'Verify',
            disabled: isVerifying,
            onclick: () => handleVerifyDomain(domain.id),
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-danger-ghost',
            text: 'Remove',
            onclick: () =>
              openConfirm(
                `Remove ${domain.name}?`,
                'This disconnects the domain and removes all mailboxes and emails stored under it.',
                () => handleRemoveDomain(domain.id)
              ),
          }),
        ]),
      ]),
    ]);

    if (isExpanded) {
      row.appendChild(renderDnsPanel(domain));
    }
    container.appendChild(row);
  }
}

function showAddDomainForm(visible) {
  const form = $('add-domain-form');
  form.hidden = !visible;
  $('domain-form-error').hidden = true;
  if (visible) {
    $('domain-input').value = '';
    $('domain-input').focus();
  }
}

async function handleAddDomain(event) {
  event.preventDefault();
  const errorEl = $('domain-form-error');
  const submitBtn = $('add-domain-submit');
  errorEl.hidden = true;

  const domain = $('domain-input').value.trim();
  if (!domain) {
    errorEl.textContent = 'Enter a domain name.';
    errorEl.hidden = false;
    return;
  }

  submitBtn.disabled = true;
  try {
    const created = await apiFetch('/api/domains', {
      method: 'POST',
      body: { domain },
    });
    state.domains.push(created);
    state.expandedDomainIds.add(created.id);
    showAddDomainForm(false);
    renderDomains();
    renderMailboxDomainOptions();
    showToast(`Added ${created.name}`);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
}

async function handleVerifyDomain(domainId) {
  state.verifyingDomainIds.add(domainId);
  state.expandedDomainIds.add(domainId);
  renderDomains();

  try {
    const updated = await apiFetch(`/api/domains/${encodeURIComponent(domainId)}/verify`, {
      method: 'POST',
    });
    state.domains = state.domains.map((d) => (d.id === updated.id ? updated : d));
    showToast(
      updated.verified ? `${updated.name} verified and enabled` : `Verification incomplete for ${updated.name}`,
      !updated.verified
    );
  } catch (err) {
    showToast(err.message, true);
  } finally {
    state.verifyingDomainIds.delete(domainId);
    renderDomains();
  }
}

async function handleRemoveDomain(domainId) {
  try {
    await apiFetch(`/api/domains/${encodeURIComponent(domainId)}`, { method: 'DELETE' });
    state.domains = state.domains.filter((d) => d.id !== domainId);
    state.expandedDomainIds.delete(domainId);
    await loadMailboxes();
    renderDomains();
    renderMailboxDomainOptions();
    showToast('Domain removed');
  } catch (err) {
    showToast(err.message, true);
  }
}

/* Inbox View */
function renderMailboxDomainOptions() {
  const select = $('mailbox-domain-select');
  const previous = select.value;
  select.replaceChildren();

  for (const domain of state.domains) {
    select.appendChild(el('option', { value: domain.id, text: domain.name }));
  }

  if (previous && state.domains.some((d) => d.id === previous)) {
    select.value = previous;
  }
}

function showAddMailboxForm(visible) {
  const form = $('add-mailbox-form');
  $('mailbox-form-error').hidden = true;
  if (visible && state.domains.length === 0) {
    showToast('Add a domain before creating a mailbox.', true);
    switchPage('domains');
    showAddDomainForm(true);
    return;
  }
  form.hidden = !visible;
  if (visible) {
    renderMailboxDomainOptions();
    $('mailbox-local-input').value = '';
    $('mailbox-local-input').focus();
  }
}

async function handleCreateMailbox(event) {
  event.preventDefault();
  const errorEl = $('mailbox-form-error');
  const submitBtn = $('add-mailbox-submit');
  errorEl.hidden = true;

  const localPart = $('mailbox-local-input').value.trim();
  const domainId = $('mailbox-domain-select').value;
  if (!localPart || !domainId) {
    errorEl.textContent = 'Enter a mailbox name and select a domain.';
    errorEl.hidden = false;
    return;
  }

  submitBtn.disabled = true;
  try {
    const created = await apiFetch('/api/mailboxes', {
      method: 'POST',
      body: { localPart, domainId },
    });
    state.mailboxes.push(created);
    showAddMailboxForm(false);
    await selectMailbox(created.id);
    showToast(`Created ${created.address}`);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
}

async function handleDeleteMailbox(mailbox) {
  try {
    await apiFetch(`/api/mailboxes/${encodeURIComponent(mailbox.id)}`, { method: 'DELETE' });
    state.mailboxes = state.mailboxes.filter((m) => m.id !== mailbox.id);
    if (state.selectedMailboxId === mailbox.id) {
      state.selectedMailboxId = null;
      state.messages = [];
      state.selectedMessageId = null;
      state.selectedMessage = null;
      state.selectedContent = null;
      state.mobileInboxView = 'mailboxes';
      updateMobileInboxView();
    }
    renderMailboxes();
    renderMessages();
    renderMessageViewer();
    showToast(`Removed ${mailbox.address}`);
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderMailboxes() {
  const container = $('mailboxes-list');
  container.replaceChildren();

  if (state.mailboxes.length === 0) {
    container.appendChild(
      el('div', { class: 'empty-state' }, [
        el('p', { class: 'empty-state-title', text: 'No mailboxes' }),
        el('p', {
          class: 'empty-state-desc',
          text: state.domains.length === 0
            ? 'Connect a domain first to create email addresses.'
            : 'Create an email address to start receiving messages.',
        }),
      ])
    );
    return;
  }

  for (const mailbox of state.mailboxes) {
    const isActive = mailbox.id === state.selectedMailboxId;
    const item = el(
      'div',
      {
        class: `mailbox-item${isActive ? ' active' : ''}`,
        role: 'button',
        tabindex: '0',
        onclick: () => selectMailbox(mailbox.id),
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectMailbox(mailbox.id);
          }
        },
      },
      [
        el('span', { class: 'mailbox-item-address', text: mailbox.address, title: mailbox.address }),
        el('div', { class: 'mailbox-item-right' }, [
          mailbox.unreadCount > 0
            ? el('span', { class: 'mailbox-unread', text: String(mailbox.unreadCount) })
            : null,
          el('button', {
            type: 'button',
            class: 'mailbox-delete-btn',
            title: `Remove ${mailbox.address}`,
            'aria-label': `Remove ${mailbox.address}`,
            onclick: (e) => {
              e.stopPropagation();
              openConfirm(
                `Remove ${mailbox.address}?`,
                'All received emails in this inbox will be permanently deleted from disk.',
                () => handleDeleteMailbox(mailbox)
              );
            },
          }, [
            el('span', { 'aria-hidden': 'true', text: '×' }),
          ]),
        ]),
      ]
    );
    container.appendChild(item);
  }
}

async function selectMailbox(mailboxId) {
  state.selectedMailboxId = mailboxId;
  state.searchQuery = '';
  $('messages-search-input').value = '';
  state.mobileInboxView = 'messages';
  updateMobileInboxView();
  renderMailboxes();
  await loadMessages(mailboxId);
}

function renderMessages() {
  const container = $('messages-list');
  const titleEl = $('selected-mailbox-title');
  const searchBar = $('messages-search-bar');
  container.replaceChildren();

  const mailbox = state.mailboxes.find((m) => m.id === state.selectedMailboxId);
  if (!mailbox) {
    titleEl.textContent = 'Messages';
    searchBar.hidden = true;
    container.appendChild(
      el('div', { class: 'empty-state' }, [
        el('p', { class: 'empty-state-title', text: 'Select a mailbox' }),
        el('p', { class: 'empty-state-desc', text: 'Choose an email address on the left to view incoming messages.' }),
      ])
    );
    return;
  }

  titleEl.textContent = mailbox.address;
  searchBar.hidden = state.messages.length === 0;

  const query = state.searchQuery.trim().toLowerCase();
  const filtered = query
    ? state.messages.filter(
        (m) =>
          (m.from || '').toLowerCase().includes(query) ||
          (m.subject || '').toLowerCase().includes(query)
      )
    : state.messages;

  if (filtered.length === 0) {
    container.appendChild(
      el('div', { class: 'empty-state' }, [
        el('p', {
          class: 'empty-state-title',
          text: query ? 'No matching messages' : 'No emails received yet',
        }),
        el('p', {
          class: 'empty-state-desc',
          text: query
            ? 'Try a different search filter.'
            : `Messages sent to ${mailbox.address} will appear here.`,
        }),
      ])
    );
    return;
  }

  for (const msg of filtered) {
    const isActive = msg.id === state.selectedMessageId;
    const cls = `message-item${msg.read ? '' : ' unread'}${isActive ? ' active' : ''}`;

    const item = el(
      'button',
      {
        type: 'button',
        class: cls,
        onclick: () => openMessage(msg.id),
      },
      [
        el('div', { class: 'message-item-top' }, [
          el('span', { class: 'message-sender', text: msg.from }),
          el('span', { class: 'message-date', text: formatDate(msg.date || msg.receivedAt) }),
        ]),
        el('div', { class: 'message-item-bottom' }, [
          el('span', { class: 'message-subject', text: msg.subject }),
          msg.hasAttachments
            ? el('span', {
                class: 'message-attach-icon mono',
                title: `${msg.attachmentCount} attachment${msg.attachmentCount === 1 ? '' : 's'}`,
                text: '↗',
              })
            : null,
        ]),
      ]
    );
    container.appendChild(item);
  }
}

async function openMessage(messageId) {
  state.selectedMessageId = messageId;
  state.mobileInboxView = 'reader';
  updateMobileInboxView();
  renderMessages();

  try {
    const [meta, content] = await Promise.all([
      apiFetch(`/api/messages/${encodeURIComponent(messageId)}`),
      apiFetch(`/api/messages/${encodeURIComponent(messageId)}/content`),
    ]);

    if (state.selectedMessageId !== messageId) return;
    state.selectedMessage = meta;
    state.selectedContent = content;
    state.viewFormat = content.hasHtml ? 'html' : 'text';

    // Update unread status locally in list & mailbox count
    const targetMsg = state.messages.find((m) => m.id === messageId);
    if (targetMsg && !targetMsg.read) {
      targetMsg.read = true;
      const mb = state.mailboxes.find((m) => m.id === targetMsg.mailboxId);
      if (mb && mb.unreadCount > 0) mb.unreadCount -= 1;
      renderMailboxes();
      renderMessages();
    }

    renderMessageViewer();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function downloadAttachment(messageId, attachment) {
  try {
    const res = await fetch(
      `/api/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachment.id)}`,
      {
        headers: {
          'X-Requested-With': 'fetch',
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
        },
      }
    );
    if (!res.ok) throw new Error('Unable to download attachment.');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = attachment.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    showToast(err.message, true);
  }
}

function buildSandboxedEmailDocument(sanitizedHtml) {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src http: https: data:; style-src \'unsafe-inline\';">',
    '<style>body{margin:0;padding:24px 28px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:14px;line-height:1.6;color:#111827;background:#ffffff;word-break:break-word;}img{max-width:100%;height:auto;}a{color:#15803d;}</style>',
    '</head><body>',
    sanitizedHtml,
    '</body></html>',
  ].join('');
}

function renderMessageViewer() {
  const viewer = $('message-viewer');
  viewer.replaceChildren();

  const msg = state.selectedMessage;
  const content = state.selectedContent;

  if (!msg || !content) {
    viewer.appendChild(
      el('div', { class: 'empty-state' }, [
        el('p', { class: 'empty-state-title', text: 'No message selected' }),
        el('p', { class: 'empty-state-desc', text: 'Select an incoming email to read its headers, content, and attachments.' }),
      ])
    );
    return;
  }

  const headerRows = [
    el('span', { class: 'reader-meta-label', text: 'From' }),
    el('span', { class: 'reader-meta-value', text: msg.from }),
    el('span', { class: 'reader-meta-label', text: 'To' }),
    el('span', { class: 'reader-meta-value', text: msg.to }),
  ];
  if (msg.cc) {
    headerRows.push(
      el('span', { class: 'reader-meta-label', text: 'Cc' }),
      el('span', { class: 'reader-meta-value', text: msg.cc })
    );
  }
  headerRows.push(
    el('span', { class: 'reader-meta-label', text: 'Date' }),
    el('span', { class: 'reader-meta-value tabular', text: formatFullDate(msg.date || msg.receivedAt) })
  );

  viewer.appendChild(
    el('div', { class: 'reader-header' }, [
      el('h2', { class: 'reader-subject', text: msg.subject }),
      el('div', { class: 'reader-meta-grid' }, headerRows),
    ])
  );

  if (content.hasHtml && content.hasText) {
    viewer.appendChild(
      el('div', { class: 'reader-toolbar' }, [
        el('div', { class: 'segmented', role: 'tablist' }, [
          el('button', {
            type: 'button',
            class: state.viewFormat === 'html' ? 'active' : '',
            text: 'HTML',
            onclick: () => {
              state.viewFormat = 'html';
              renderMessageViewer();
            },
          }),
          el('button', {
            type: 'button',
            class: state.viewFormat === 'text' ? 'active' : '',
            text: 'Plain text',
            onclick: () => {
              state.viewFormat = 'text';
              renderMessageViewer();
            },
          }),
        ]),
      ])
    );
  }

  if (Array.isArray(content.attachments) && content.attachments.length > 0) {
    viewer.appendChild(
      el('div', { class: 'reader-attachments' }, [
        el('p', {
          class: 'attachments-label',
          text: `Attachments (${content.attachments.length})`,
        }),
        el(
          'div',
          { class: 'attachments-list' },
          content.attachments.map((att) =>
            el(
              'button',
              {
                type: 'button',
                class: 'attachment-btn',
                onclick: () => downloadAttachment(msg.id, att),
              },
              [
                el('span', { text: att.filename }),
                el('span', { class: 'attachment-size', text: formatBytes(att.size) }),
              ]
            )
          )
        ),
      ])
    );
  }

  const bodyContainer = el('div', { class: 'reader-body' });
  if (state.viewFormat === 'html' && content.hasHtml) {
    const iframe = document.createElement('iframe');
    iframe.className = 'reader-iframe';
    iframe.setAttribute('sandbox', '');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', msg.subject || 'Email content');
    iframe.srcdoc = buildSandboxedEmailDocument(content.html);
    bodyContainer.appendChild(iframe);
  } else {
    bodyContainer.appendChild(
      el('pre', { class: 'reader-text', text: content.text || '(This message has no readable body.)' })
    );
  }

  viewer.appendChild(bodyContainer);
}

/* Event Bindings */
function init() {
  $('auth-form').addEventListener('submit', handleAuthSubmit);
  $('logout-btn').addEventListener('click', handleLogout);

  $('mobile-menu-btn').addEventListener('click', () => setMobileSidebar(true));
  $('sidebar-backdrop').addEventListener('click', () => setMobileSidebar(false));

  document.querySelectorAll('.nav-item[data-page]').forEach((btn) => {
    btn.addEventListener('click', () => switchPage(btn.dataset.page));
  });

  $('toggle-add-domain-btn').addEventListener('click', () => showAddDomainForm(true));
  $('add-domain-cancel').addEventListener('click', () => showAddDomainForm(false));
  $('add-domain-form').addEventListener('submit', handleAddDomain);

  $('toggle-add-mailbox-btn').addEventListener('click', () => showAddMailboxForm(true));
  $('add-mailbox-cancel').addEventListener('click', () => showAddMailboxForm(false));
  $('add-mailbox-form').addEventListener('submit', handleCreateMailbox);

  $('refresh-messages-btn').addEventListener('click', async () => {
    if (!state.selectedMailboxId) return;
    try {
      await loadMailboxes();
      showToast('Inbox refreshed');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('messages-search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderMessages();
  });

  $('back-to-mailboxes-btn').addEventListener('click', () => {
    state.mobileInboxView = 'mailboxes';
    updateMobileInboxView();
  });

  $('back-to-messages-btn').addEventListener('click', () => {
    state.mobileInboxView = 'messages';
    updateMobileInboxView();
  });

  $('confirm-cancel-btn').addEventListener('click', closeConfirm);
  $('confirm-ok-btn').addEventListener('click', async () => {
    const fn = state.confirmCallback;
    closeConfirm();
    if (fn) await fn();
  });
  $('confirm-modal').addEventListener('click', (e) => {
    if (e.target === $('confirm-modal')) closeConfirm();
  });

  checkAuthStatus();
}

init();
