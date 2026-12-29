'use strict';

// Zero-dependency local fake SMTP2GO sink for development only.
// Accepts any X-Smtp2go-Api-Key (no secret is checked) and captures mail in
// memory so no real email ever leaves the dev machine.

const http = require('node:http');
const { randomUUID } = require('node:crypto');

const PORT = Number.parseInt(process.env.PORT, 10) || 8025;
const MAX_MESSAGES = 200;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const messages = [];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toArray(value) {
  if (Array.isArray(value)) return value.map(item => String(item));
  if (value === undefined || value === null || value === '') return [];
  return [String(value)];
}

function extractLocalLinks(message) {
  const text = [message.html_body || '', message.text_body || ''].join('\n');
  const matches = text.match(/http:\/\/localhost:3456[^\s"'<>]*/g) || [];
  return [...new Set(matches.map(link => link.replace(/[),.;]+$/, '')))];
}

function headersToObject(customHeaders) {
  const result = {};
  if (Array.isArray(customHeaders)) {
    for (const header of customHeaders) {
      if (header && typeof header === 'object' && header.header) {
        result[String(header.header)] = String(header.value ?? '');
      }
    }
  } else if (customHeaders && typeof customHeaders === 'object') {
    for (const [key, value] of Object.entries(customHeaders)) {
      result[key] = String(value ?? '');
    }
  }
  return result;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, callback) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  let called = false;
  function done(err, data) {
    if (called) return;
    called = true;
    callback(err, data);
  }
  req.on('data', chunk => {
    if (tooLarge) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) {
      const error = new Error('Request body too large.');
      error.statusCode = 413;
      done(error);
      return;
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (error) {
      done(error);
    }
  });
  req.on('error', error => {
    if (tooLarge) {
      const tooLargeError = new Error('Request body too large.');
      tooLargeError.statusCode = 413;
      done(tooLargeError);
      return;
    }
    done(error);
  });
}

function handleEmailSend(req, res) {
  readJsonBody(req, (error, payload) => {
    if (res.writableEnded || res.destroyed) return;
    if (error) {
      if (error.statusCode === 413) {
        return sendJson(res, 413, { request_id: 'dev-' + randomUUID(), data: { error: 'Request body too large.' } });
      }
      return sendJson(res, 400, {
        request_id: `dev-${randomUUID()}`,
        data: { error: 'Request body was not valid JSON.' },
      });
    }

    const body = payload && typeof payload === 'object' ? payload : {};
    const to = toArray(body.to);
    if (to.length === 0) {
      sendJson(res, 400, {
        request_id: `dev-${randomUUID()}`,
        data: { error: 'At least one email recipient is required.' },
      });
      return;
    }

    const emailId = randomUUID();
    const requestId = `dev-${randomUUID()}`;
    const timestamp = new Date().toISOString();
    const message = {
      email_id: emailId,
      request_id: requestId,
      sender: String(body.sender || ''),
      from: String(body.sender || ''),
      to,
      cc: toArray(body.cc),
      bcc: toArray(body.bcc),
      subject: String(body.subject || ''),
      html_body: body.html_body !== undefined ? String(body.html_body) : null,
      text_body: body.text_body !== undefined ? String(body.text_body) : null,
      custom_headers: body.custom_headers !== undefined ? body.custom_headers : [],
      timestamp,
      date: timestamp,
      received_at: timestamp,
    };

    messages.unshift(message);
    if (messages.length > MAX_MESSAGES) {
      messages.length = MAX_MESSAGES;
    }

    const links = extractLocalLinks(message);
    const magicLink = links.find(link => link.includes('/admin/auth/')) || links[0] || '';
    console.log(
      `[mail-sink] to=${to.join(',')} subject=${JSON.stringify(message.subject)}`
      + (magicLink ? ` link=${magicLink}` : ''),
    );

    sendJson(res, 200, {
      request_id: requestId,
      data: {
        email_id: emailId,
        succeeded: to.length,
        failed: 0,
        failures: [],
      },
    });
  });
}

function messageMatchesActivityFilters(message, filters) {
  const subjectFilter = String(filters.search_subject || filters.subject || '').trim().toLowerCase();
  if (subjectFilter && !String(message.subject || '').toLowerCase().includes(subjectFilter)) {
    return false;
  }

  const senderFilter = String(
    filters.search_sender || filters.sender || filters.from || '',
  ).trim().toLowerCase();
  if (senderFilter && !String(message.sender || '').toLowerCase().includes(senderFilter)) {
    return false;
  }

  const recipientFilter = String(
    filters.search_recipient || filters.recipient || filters.search_email || filters.email || '',
  ).trim().toLowerCase();
  if (recipientFilter) {
    const recipients = [...toArray(message.to), ...toArray(message.cc), ...toArray(message.bcc)];
    if (!recipients.some(recipient => recipient.toLowerCase().includes(recipientFilter))) {
      return false;
    }
  }

  const emailIdFilter = String(filters.search_email_id || filters.email_id || '').trim();
  if (emailIdFilter && message.email_id !== emailIdFilter) {
    return false;
  }

  const headerFilters = toArray(filters.custom_headers).map(value => value.trim().toLowerCase()).filter(Boolean);
  if (headerFilters.length > 0) {
    const available = new Set(
      Object.keys(headersToObject(message.custom_headers)).map(key => key.toLowerCase()),
    );
    if (!headerFilters.some(header => available.has(header))) {
      return false;
    }
  }

  // The app stamps sent_at only after this sink accepts a send, so a
  // captured message can precede start_date (derived from sent_at) by a
  // moment. Allow slack so delivered events are not filtered out by that race.
  const DATE_SLACK_MS = 5 * 60 * 1000;
  const createdAt = Date.parse(message.timestamp);
  if (filters.start_date && !Number.isNaN(createdAt) && createdAt < Date.parse(filters.start_date) - DATE_SLACK_MS) {
    return false;
  }
  if (filters.end_date && !Number.isNaN(createdAt) && createdAt > Date.parse(filters.end_date) + DATE_SLACK_MS) {
    return false;
  }

  return true;
}

function handleActivitySearch(req, res) {
  readJsonBody(req, (error, payload) => {
    if (res.writableEnded || res.destroyed) return;
    if (error) {
      if (error.statusCode === 413) {
        return sendJson(res, 413, { request_id: 'dev-' + randomUUID(), data: { error: 'Request body too large.' } });
      }
      return sendJson(res, 400, {
        request_id: `dev-${randomUUID()}`,
        data: { error: 'Request body was not valid JSON.' },
      });
    }

    const filters = payload && typeof payload === 'object' ? payload : {};
    const events = [];

    for (const message of messages) {
      if (!messageMatchesActivityFilters(message, filters)) continue;

      const recipients = toArray(message.to);
      const customHeaders = headersToObject(message.custom_headers);
      for (const recipient of recipients.length > 0 ? recipients : ['']) {
        events.push({
          email_id: message.email_id,
          recipient,
          sender: message.sender,
          subject: message.subject,
          event: 'delivered',
          date: message.timestamp,
          custom_headers: customHeaders,
        });
      }
    }

    sendJson(res, 200, {
      request_id: `dev-${randomUUID()}`,
      data: {
        events,
        total_count: events.length,
        count: events.length,
      },
    });
  });
}

function renderInbox() {
  const cards = messages.map(message => {
    const links = extractLocalLinks(message);
    const linksHtml = links.length > 0
      ? `<p class="links">${links.map(link => (
        `<a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`
      )).join('<br>')}</p>`
      : '';

    let previewHtml = '';
    if (message.html_body) {
      previewHtml = `<iframe sandbox="" srcdoc="${escapeHtml(message.html_body)}" title="Email preview"></iframe>`;
    } else if (message.text_body) {
      previewHtml = `<pre>${escapeHtml(message.text_body)}</pre>`;
    }

    const recipients = [...toArray(message.to), ...toArray(message.cc), ...toArray(message.bcc)];

    return `
    <article class="message">
      <h2>${escapeHtml(message.subject || '(no subject)')}</h2>
      <p class="meta">From: ${escapeHtml(message.sender)}<br>
      To: ${escapeHtml(recipients.join(', '))}<br>
      ${escapeHtml(message.timestamp)} &middot; id ${escapeHtml(message.email_id)}</p>
      ${linksHtml}
      ${previewHtml}
      ${message.text_body && message.html_body
        ? `<details><summary>Text version</summary><pre>${escapeHtml(message.text_body)}</pre></details>`
        : ''}
    </article>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dunedin Euchre — Local Mail Sink</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 900px; padding: 0 1rem; color: #1e293b; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
  .message { border: 1px solid #cbd5e1; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
  .meta { color: #64748b; font-size: 0.9rem; }
  .links a { font-weight: 700; word-break: break-all; }
  iframe { width: 100%; min-height: 320px; border: 1px solid #e2e8f0; border-radius: 6px; background: #fff; }
  pre { white-space: pre-wrap; word-break: break-word; }
  button { padding: 0.5rem 1rem; border-radius: 6px; border: 1px solid #94a3b8; background: #f8fafc; cursor: pointer; }
</style>
</head>
<body>
<header>
  <h1>Local Mail Sink</h1>
  <form method="POST" action="/clear"><button type="submit">Clear inbox</button></form>
</header>
<p>${messages.length} captured message${messages.length === 1 ? '' : 's'} (newest first). Dev only — nothing was really sent.</p>
${messages.length > 0 ? cards : '<p>No mail captured yet. Request an admin sign-in link at <a href="http://localhost:3456/admin">http://localhost:3456/admin</a>.</p>'}
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    pathname = '/';
  }

  if (req.method === 'GET' && pathname === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && pathname === '/v3/email/send') {
    handleEmailSend(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/v3/activity/search') {
    handleActivitySearch(req, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/messages') {
    sendJson(res, 200, messages);
    return;
  }

  if (req.method === 'POST' && pathname === '/clear') {
    messages.length = 0;
    console.log('[mail-sink] inbox cleared');
    res.writeHead(303, { Location: '/' });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/') {
    const body = renderInbox();
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[mail-sink] fake SMTP2GO sink listening on 0.0.0.0:${PORT}`);
});
