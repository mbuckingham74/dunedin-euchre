'use strict';

const { buildRsvpUrl } = require('./links');
const {
  DEFAULT_NOTIFICATION_COPY,
  renderNotificationCopy
} = require('./notification-copy');

const FROM = process.env.FROM_EMAIL || 'admin@dunedin-euchre.com';
const ROSTER_FROM = process.env.ROSTER_FROM_EMAIL || 'Do_Not_Reply@dunedin-euchre.com';
const ROSTER_EMAIL_NOTICE = DEFAULT_NOTIFICATION_COPY.no_reply_notice;
const REMINDER_DEADLINE_NOTICE = DEFAULT_NOTIFICATION_COPY.reminder_deadline_notice;
const BASE_URL = process.env.BASE_URL || 'https://dunedin-euchre.com';
const SMTP2GO_API_BASE_URL = 'https://api.smtp2go.com/v3';
const SMTP2GO_MAX_RETRIES = parsePositiveInteger(process.env.SMTP2GO_MAX_RETRIES, 3);
const SMTP2GO_RETRY_DELAY_MS = parsePositiveInteger(process.env.SMTP2GO_RETRY_DELAY_MS, 1000);
const SMTP2GO_REQUEST_TIMEOUT_MS = parsePositiveInteger(process.env.SMTP2GO_REQUEST_TIMEOUT_MS, 15000);

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getStatusCode(error) {
  const statusCode = Number(error && (error.statusCode ?? error.status));
  return Number.isInteger(statusCode) ? statusCode : null;
}

function normalizeProviderError(error, provider = 'email') {
  if (error instanceof Error) {
    return error;
  }

  const errorDetails = error && typeof error === 'object' ? error : {};
  const normalized = new Error(
    errorDetails.message || errorDetails.error || `Unable to send email with ${provider}.`
  );
  normalized.name = errorDetails.name || errorDetails.error_code || `${provider}_error`;

  const statusCode = getStatusCode(error);
  if (statusCode) {
    normalized.statusCode = statusCode;
  }

  if (errorDetails.code) {
    normalized.code = errorDetails.code;
  }

  if (Array.isArray(errorDetails.failures)) {
    normalized.failures = errorDetails.failures;
  }

  return normalized;
}

function isRetryableSmtp2goError(error) {
  // SMTP2GO has no idempotency key. An explicit rate-limit response is the
  // only retryable condition because it confirms the request was not accepted.
  return getStatusCode(error) === 429 && !error.ambiguous;
}

function getRetryDelayMs(attempt, error, retryDelayMs = SMTP2GO_RETRY_DELAY_MS) {
  const multiplier = getStatusCode(error) === 429 ? attempt + 1 : 2 ** attempt;
  return retryDelayMs * multiplier;
}

function formatSmtp2goSender(from) {
  const sender = String(from || '').trim();
  if (!sender) {
    throw new Error('An email sender is required.');
  }

  if (sender.includes('<') && sender.includes('>')) {
    return sender;
  }

  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(sender)) {
    throw new Error('The SMTP2GO sender must be an email address or a formatted name and email address.');
  }

  const displayName = /do[_\s-]?not[_\s-]?reply/i.test(sender)
    ? 'Dunedin Euchre No Reply'
    : 'Dunedin Euchre';
  return `${displayName} <${sender}>`;
}

function buildSmtp2goPayload(message = {}) {
  const recipients = Array.isArray(message.to) ? message.to : [message.to];
  const to = recipients.map(value => String(value || '').trim()).filter(Boolean);
  if (to.length === 0) {
    throw new Error('At least one email recipient is required.');
  }

  const payload = {
    sender: formatSmtp2goSender(message.from),
    to
  };

  if (message.subject !== undefined) payload.subject = message.subject;

  const htmlBody = message.html ?? message.html_body;
  const textBody = message.text ?? message.text_body;
  if (htmlBody !== undefined) payload.html_body = htmlBody;
  if (textBody !== undefined) payload.text_body = textBody;

  if (message.scheduledAt || message.schedule) {
    throw new Error('Provider-side scheduling is disabled. Queue email in SQLite and let the worker send it when due.');
  }

  for (const field of [
    'cc',
    'bcc',
    'custom_headers',
    'attachments',
    'inlines',
    'template_id',
    'template_data',
    'fastaccept'
  ]) {
    if (message[field] !== undefined) {
      payload[field] = message[field];
    }
  }

  return payload;
}

function createSmtp2goResponseError(message, options = {}) {
  const error = new Error(message);
  error.name = options.name || 'smtp2go_response_error';
  if (Number.isInteger(options.statusCode)) {
    error.statusCode = options.statusCode;
  }
  if (Array.isArray(options.failures)) {
    error.failures = options.failures;
  }
  error.ambiguous = Boolean(options.ambiguous);
  return error;
}

function getSmtp2goErrorDetails(body) {
  if (!body || typeof body !== 'object') return {};
  const data = body.data && typeof body.data === 'object' ? body.data : body;
  return {
    message: data.error || data.message || body.error || body.message,
    name: data.error_code || data.name || body.error_code || body.name,
    code: data.error_code || body.error_code
  };
}

async function sendWithSmtp2go(message, options = {}) {
  const apiKey = String(options.apiKey || process.env.SMTP2GO_API_KEY || '').trim();
  if (!apiKey) {
    const error = new Error('Missing SMTP2GO_API_KEY.');
    error.name = 'smtp2go_configuration_error';
    throw error;
  }

  const requestBody = buildSmtp2goPayload(message);
  // `apiBaseUrl` is the SMTP2GO API base. A site `baseUrl` option must never
  // override it (callers pass the website URL as `baseUrl` for link building).
  const apiBaseUrl = String(
    options.apiBaseUrl || process.env.SMTP2GO_API_BASE_URL || SMTP2GO_API_BASE_URL
  ).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = parsePositiveInteger(options.timeoutMs, SMTP2GO_REQUEST_TIMEOUT_MS);
  const requestOptions = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Smtp2go-Api-Key': apiKey
    },
    body: JSON.stringify(requestBody)
  };

  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    requestOptions.signal = AbortSignal.timeout(timeoutMs);
  }

  let response;
  try {
    response = await fetchImpl(`${apiBaseUrl}/email/send`, requestOptions);
  } catch (error) {
    const normalized = normalizeProviderError(error, 'smtp2go');
    normalized.ambiguous = true;
    throw normalized;
  }

  let body;
  try {
    body = await response.json();
  } catch (error) {
    throw createSmtp2goResponseError('SMTP2GO returned a response that was not valid JSON.', {
      ambiguous: response.ok || response.status >= 500
    });
  }

  if (!response.ok) {
    const details = getSmtp2goErrorDetails(body);
    const error = createSmtp2goResponseError(
      details.message || `SMTP2GO request failed with status ${response.status}.`,
      {
        name: details.name || 'smtp2go_api_error',
        statusCode: response.status,
        ambiguous: response.status >= 500
      }
    );
    if (details.code) error.code = details.code;
    throw error;
  }

  const data = body && body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw createSmtp2goResponseError('SMTP2GO returned a successful response without a data object.', {
      ambiguous: true
    });
  }

  const failures = Array.isArray(data.failures) ? data.failures : [];
  if (Number(data.failed || 0) > 0) {
    const firstFailure = failures[0];
    const failureMessage = typeof firstFailure === 'string'
      ? firstFailure
      : firstFailure && (firstFailure.error || firstFailure.message);
    throw createSmtp2goResponseError(
      failureMessage || `SMTP2GO reported ${data.failed} failed email${Number(data.failed) === 1 ? '' : 's'}.`,
      {
        name: 'smtp2go_send_error',
        statusCode: 422,
        failures,
        ambiguous: Number(data.succeeded) > 0 || !Number.isFinite(Number(data.succeeded))
      }
    );
  }

  const emailId = data.email_id || null;
  if (!emailId) {
    throw createSmtp2goResponseError(
      'SMTP2GO accepted the email without returning an email_id.',
      { ambiguous: true }
    );
  }

  return {
    data: {
      ...data,
      id: emailId,
      emailId,
      scheduleId: null,
      requestId: body.request_id || null
    },
    error: null
  };
}

async function sendEmail(payload, options = {}) {
  const send = options.send || (message => sendWithSmtp2go(message, options));
  const wait = options.sleep || sleep;
  const maxRetries = options.maxRetries ?? SMTP2GO_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? SMTP2GO_RETRY_DELAY_MS;

  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await send(payload);

      if (!response || !response.error) {
        return response ? response.data : null;
      }

      throw normalizeProviderError(response.error, 'smtp2go');
    } catch (error) {
      const normalizedError = normalizeProviderError(error, 'smtp2go');
      const isRetryable = isRetryableSmtp2goError(normalizedError);
      if (attempt >= maxRetries || !isRetryable) {
        throw normalizedError;
      }

      await wait(getRetryDelayMs(attempt, normalizedError, retryDelayMs));
    }
  }
}

async function sendTrackedEmail(payload, deliveryDetails, options = {}) {
  if (options.trackDelivery === false || !deliveryDetails) {
    return sendEmail(payload, options.emailOptions || {});
  }

  const {
    createDeliveryAttempt,
    markDeliveryAccepted,
    markDeliveryFailed
  } = require('./email-delivery-history');
  const attempt = createDeliveryAttempt(deliveryDetails);
  const existingHeaders = Array.isArray(payload.custom_headers) ? payload.custom_headers : [];
  const customHeaders = existingHeaders.filter(header => (
    String(header && header.header || '').toLowerCase() !== 'x-dunedin-delivery-id'
  ));
  customHeaders.push({ header: 'X-Dunedin-Delivery-ID', value: attempt.deliveryKey });

  let result;
  try {
    result = await sendEmail({ ...payload, custom_headers: customHeaders }, options.emailOptions || {});
  } catch (error) {
    error.deliveryKey = attempt.deliveryKey;
    try {
      markDeliveryFailed(attempt.deliveryKey, error);
    } catch (recordingError) {
      // Keep the original send error; the pending row still blocks an invite retry.
    }
    throw error;
  }

  try {
    markDeliveryAccepted(attempt.deliveryKey, {
      providerMessageId: result && result.id,
      sentAt: new Date().toISOString()
    });
  } catch (error) {
    error.ambiguous = true;
    try {
      markDeliveryFailed(attempt.deliveryKey, error);
    } catch (recordingError) {
      // The original 'sending' row still prevents an unsafe retry.
    }
    throw error;
  }

  return { ...result, deliveryKey: attempt.deliveryKey };
}

function buildMagicLinkEmail(token, options = {}) {
  const link = options.link || `${BASE_URL}/admin/auth/${token}`;
  const copy = getEmailCopy(options);
  const subject = (options.subject || '').trim() || 'Your Dunedin Euchre admin sign-in link';
  const html = `
      <div style="font-family: Georgia, serif; max-width: 480px; margin: 0 auto; padding: 32px; color: #1e293b;">
        <h2 style="margin: 0 0 24px; font-size: 22px;">Dunedin Euchre &mdash; Admin Sign In</h2>
        <p style="font-size: 17px; line-height: 1.6; margin: 0 0 28px;">
          ${formatCopyHtml(copy.magic_link_message)}
        </p>
        <a href="${escapeHtml(link)}" style="display:inline-block; background:#2563eb; color:#fff; font-size:17px; font-weight:600; padding:14px 28px; border-radius:6px; text-decoration:none;">
          Sign In to Dashboard
        </a>
        <p style="font-size: 14px; color: #64748b; margin: 28px 0 0;">
          If you didn't request this link, you can safely ignore this email.
        </p>
        <p style="font-size: 13px; color: #94a3b8; margin: 8px 0 0;">
          ${escapeHtml(link)}
        </p>
      </div>
    `;

  return { subject, html };
}

async function sendMagicLink(toEmail, token, options = {}) {
  const email = buildMagicLinkEmail(token, { copy: getSavedNotificationCopy() });
  return sendTrackedEmail({
    from: FROM,
    to: toEmail,
    subject: email.subject,
    html: email.html
  }, {
    purpose: 'admin_auth',
    recipientEmail: toEmail,
    subject: email.subject
  }, options);
}

function getEmailCopy(options = {}) {
  return {
    ...DEFAULT_NOTIFICATION_COPY,
    ...(options.copy || {})
  };
}

function getSavedNotificationCopy() {
  // Load settings lazily so pure email rendering remains usable without a database.
  return require('./notification-settings').getNotificationCopy();
}

function formatCopyHtml(value, variables = {}) {
  return escapeHtml(renderNotificationCopy(value, variables)).replace(/\n/g, '<br>');
}

function buildRsvpInviteEmail(participant, event, options = {}) {
  const link = buildRsvpUrl(BASE_URL, participant, event);
  const dateStr = formatEventDate(event.event_date);
  const eventTitle = (event.title || '').trim() || `Dunedin Euchre on ${dateStr}`;
  const arrivalNotes = (event.arrival_notes || event.notes || '').trim();
  const copy = getEmailCopy(options);
  const subject = `Dunedin Euchre – RSVP for ${eventTitle}`;
  const html = `
    <div style="font-family: Georgia, serif; max-width: 520px; margin: 0 auto; padding: 32px; color: #1e293b;">
      <p style="font-family: Arial, sans-serif; font-size: 13px; line-height: 1.5; color: #dc2626; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 14px; margin: 0 0 24px;">
        ${formatCopyHtml(copy.no_reply_notice, { eventTitle })}
      </p>
      <h2 style="margin: 0 0 8px; font-size: 24px;">Dunedin Euchre</h2>
      <p style="font-size: 15px; color: #64748b; margin: 0 0 28px;">Monthly Tournament</p>

      <p style="font-size: 17px; line-height: 1.6; margin: 0 0 20px;">
        Hi ${participant.name.split(' ')[0]},
      </p>
      <p style="font-size: 17px; line-height: 1.6; margin: 0 0 24px;">
        ${formatCopyHtml(copy.invite_message, { eventTitle })}
      </p>

      <table style="width:100%; border-collapse:collapse; margin: 0 0 24px; font-size:17px;">
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Event</td>
          <td style="padding: 8px 0; font-weight:600;">${eventTitle}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Date</td>
          <td style="padding: 8px 0; font-weight:600;">${dateStr}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Location</td>
          <td style="padding: 8px 0; font-weight:600;">${event.location_name}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Time</td>
          <td style="padding: 8px 0; font-weight:600;">${formatTime(event.start_time)} – ${formatTime(event.end_time)}</td>
        </tr>
        ${event.location_address ? `
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Address</td>
          <td style="padding: 8px 0;">${event.location_address.replace(/\n/g, '<br>')}</td>
        </tr>` : ''}
        ${arrivalNotes ? `
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Event notes</td>
          <td style="padding: 8px 0;">${arrivalNotes}</td>
        </tr>` : ''}
      </table>

      <a href="${link}" style="display:inline-block; background:#16a34a; color:#fff; font-size:18px; font-weight:600; padding:16px 32px; border-radius:6px; text-decoration:none;">
        RSVP Now &rarr;
      </a>

      <p style="font-size: 15px; color: #64748b; margin: 24px 0 8px;">
        You can see who else is coming right on the RSVP page — no sign-in required.
      </p>
      <p style="font-size: 13px; color: #94a3b8; margin: 4px 0 0;">
        Your personal link: ${link}
      </p>
    </div>
  `;

  return { subject, html };
}

function buildRsvpReminderEmail(participant, event, options = {}) {
  const link = buildRsvpUrl(BASE_URL, participant, event);
  const dateStr = formatEventDate(event.event_date);
  const eventTitle = (event.title || '').trim() || `Dunedin Euchre on ${dateStr}`;
  const arrivalNotes = (event.arrival_notes || event.notes || '').trim();
  const copy = getEmailCopy(options);
  const subject = (options.subject || '').trim() || `Reminder and Last Call for ${eventTitle}`;
  const html = `
    <div style="font-family: Georgia, serif; max-width: 520px; margin: 0 auto; padding: 32px; color: #1e293b;">
      <p style="font-family: Arial, sans-serif; font-size: 16px; font-weight: 700; line-height: 1.5; color: #dc2626; margin: 0 0 20px;">
        <strong>${formatCopyHtml(copy.reminder_deadline_notice, { eventTitle })}</strong>
      </p>
      <p style="font-family: Arial, sans-serif; font-size: 13px; line-height: 1.5; color: #dc2626; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 14px; margin: 0 0 24px;">
        ${formatCopyHtml(copy.no_reply_notice, { eventTitle })}
      </p>
      <h2 style="margin: 0 0 8px; font-size: 24px;">Dunedin Euchre</h2>
      <p style="font-size: 15px; color: #64748b; margin: 0 0 28px;">Reminder and Last Call</p>

      <p style="font-size: 17px; line-height: 1.6; margin: 0 0 20px;">
        Hi ${participant.name.split(' ')[0]},
      </p>
      <p style="font-size: 17px; line-height: 1.6; margin: 0 0 24px;">
        ${formatCopyHtml(copy.reminder_message, { eventTitle })}
      </p>

      <table style="width:100%; border-collapse:collapse; margin: 0 0 24px; font-size:17px;">
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Event</td>
          <td style="padding: 8px 0; font-weight:600;">${eventTitle}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Date</td>
          <td style="padding: 8px 0; font-weight:600;">${dateStr}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Location</td>
          <td style="padding: 8px 0; font-weight:600;">${event.location_name}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Time</td>
          <td style="padding: 8px 0; font-weight:600;">${formatTime(event.start_time)} – ${formatTime(event.end_time)}</td>
        </tr>
        ${event.location_address ? `
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Address</td>
          <td style="padding: 8px 0;">${event.location_address.replace(/\n/g, '<br>')}</td>
        </tr>` : ''}
        ${arrivalNotes ? `
        <tr>
          <td style="padding: 8px 12px 8px 0; color:#64748b; white-space:nowrap; vertical-align:top;">Event notes</td>
          <td style="padding: 8px 0;">${arrivalNotes}</td>
        </tr>` : ''}
      </table>

      <a href="${link}" style="display:inline-block; background:#ea580c; color:#fff; font-size:18px; font-weight:600; padding:16px 32px; border-radius:6px; text-decoration:none;">
        RSVP Now &rarr;
      </a>

      <p style="font-size: 15px; color: #64748b; margin: 24px 0 8px;">
        If you've already replied, you can use the same link to update your RSVP before the event starts.
      </p>
      <p style="font-size: 13px; color: #94a3b8; margin: 4px 0 0;">
        Your personal link: ${link}
      </p>
    </div>
  `;

  return { subject, html };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSummaryPeople(roster, propertyName) {
  const people = [];

  for (const entry of Array.isArray(roster) ? roster : []) {
    for (const name of entry[propertyName] || []) {
      people.push({
        name,
        comment: (entry.comment || '').trim()
      });
    }
  }

  return people.sort((left, right) => left.name.localeCompare(right.name));
}

function buildSummaryTable(title, people, colors) {
  const rows = people.length > 0
    ? people.map((person, index) => `
        <tr>
          <td style="padding:12px 14px; border-bottom:1px solid #e2e8f0; font-weight:600; color:#0f172a; background:${index % 2 === 0 ? '#ffffff' : '#f8fafc'};">${escapeHtml(person.name)}</td>
          <td style="padding:12px 14px; border-bottom:1px solid #e2e8f0; color:#475569; background:${index % 2 === 0 ? '#ffffff' : '#f8fafc'};">${person.comment ? escapeHtml(person.comment) : '&mdash;'}</td>
        </tr>
      `).join('')
    : `
        <tr>
          <td colspan="2" style="padding:18px 14px; color:#64748b; background:#ffffff;">No one is listed.</td>
        </tr>
      `;

  return `
    <h3 style="margin:28px 0 10px; font-size:20px; color:${colors.text};">${escapeHtml(title)} (${people.length})</h3>
    <table role="presentation" style="width:100%; border-collapse:collapse; border:1px solid #cbd5e1; border-radius:6px; overflow:hidden; font-family:Arial, sans-serif; font-size:16px;">
      <thead>
        <tr>
          <th align="left" style="width:42%; padding:12px 14px; background:${colors.background}; color:${colors.text}; border-bottom:1px solid ${colors.border};">Name</th>
          <th align="left" style="padding:12px 14px; background:${colors.background}; color:${colors.text}; border-bottom:1px solid ${colors.border};">Note</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function buildRsvpSummaryEmail(event, roster, options = {}) {
  const dateStr = formatEventDate(event.event_date);
  const eventTitle = (event.title || '').trim() || `Dunedin Euchre on ${dateStr}`;
  const copy = getEmailCopy(options);
  const subject = (options.subject || '').trim() || `RSVP list for ${eventTitle}`;
  const coming = getSummaryPeople(roster, 'attendeeNames');
  const declined = getSummaryPeople(roster, 'declinedNames');
  const maybeCount = (Array.isArray(roster) ? roster : [])
    .reduce((count, entry) => count + (entry.maybeNames || []).length, 0);
  const pendingCount = (Array.isArray(roster) ? roster : [])
    .reduce((count, entry) => count + (entry.pendingNames || []).length, 0);
  const location = (event.location_name || '').trim();

  const html = `
    <div style="font-family:Arial, sans-serif; max-width:680px; margin:0 auto; padding:28px; color:#1e293b; background:#ffffff;">
      <p style="margin:0 0 8px; color:#64748b; font-size:14px; font-weight:700; letter-spacing:.06em; text-transform:uppercase;">Dunedin Euchre</p>
      <h1 style="margin:0 0 8px; color:#0f172a; font-size:26px; line-height:1.25;">Event-day RSVP list</h1>
      <p style="margin:0 0 24px; color:#475569; font-size:17px; line-height:1.5;">
        <strong>${escapeHtml(eventTitle)}</strong><br>
        ${escapeHtml(dateStr)}${location ? ` &bull; ${escapeHtml(location)}` : ''}${event.start_time ? ` &bull; ${escapeHtml(formatTime(event.start_time))}` : ''}
      </p>

      <p style="margin:0 0 22px; color:#334155; font-size:16px; line-height:1.6;">${formatCopyHtml(copy.summary_message, { eventTitle })}</p>

      <table role="presentation" style="width:100%; border-collapse:separate; border-spacing:8px 0; margin:0 -8px 6px; font-family:Arial, sans-serif;">
        <tr>
          <td style="width:50%; padding:14px; border-radius:6px; background:#dcfce7; color:#166534; font-size:16px;"><strong style="font-size:24px;">${coming.length}</strong><br>Coming</td>
          <td style="width:50%; padding:14px; border-radius:6px; background:#fee2e2; color:#991b1b; font-size:16px;"><strong style="font-size:24px;">${declined.length}</strong><br>Declined</td>
        </tr>
      </table>

      ${buildSummaryTable('Coming', coming, { background: '#dcfce7', text: '#166534', border: '#86efac' })}
      ${buildSummaryTable('Declined', declined, { background: '#fee2e2', text: '#991b1b', border: '#fca5a5' })}

      ${(maybeCount > 0 || pendingCount > 0) ? `
        <p style="margin:24px 0 0; padding:12px 14px; border-radius:6px; background:#f8fafc; color:#475569; font-size:14px; line-height:1.5;">
          Also on the invite list: <strong>${maybeCount}</strong> maybe and <strong>${pendingCount}</strong> with no response.
        </p>
      ` : ''}
      <p style="margin:24px 0 0; color:#94a3b8; font-size:12px; line-height:1.5;">This automatic summary reflects the RSVP list at the time it was sent.</p>
    </div>
  `;

  return { subject, html };
}

async function sendRsvpInvite(participant, event, options = {}) {
  const invite = buildRsvpInviteEmail(participant, event, {
    ...options,
    copy: options.copy || getSavedNotificationCopy()
  });

  const payload = {
    from: ROSTER_FROM,
    to: participant.email,
    subject: invite.subject,
    html: invite.html
  };
  const hasDeliveryIdentity = Number.isInteger(Number(participant.id))
    && Number(participant.id) > 0
    && Number.isInteger(Number(event.id))
    && Number(event.id) > 0;
  return sendTrackedEmail(payload, hasDeliveryIdentity ? {
    purpose: 'invitation',
    eventId: Number(event.id),
    participantId: Number(participant.id),
    recipientEmail: participant.email,
    subject: invite.subject
  } : null, options);
}

async function sendRsvpReminder(participant, event, options = {}) {
  const reminder = buildRsvpReminderEmail(participant, event, {
    ...options,
    copy: options.copy || getSavedNotificationCopy()
  });

  return sendTrackedEmail({
    from: ROSTER_FROM,
    to: participant.email,
    subject: reminder.subject,
    html: reminder.html
  }, {
    purpose: 'reminder',
    eventId: Number(event.id) || null,
    participantId: Number(participant.id) || null,
    recipientEmail: participant.email,
    subject: reminder.subject
  }, options);
}

async function sendRsvpSummary(toEmail, event, roster, options = {}) {
  const summary = buildRsvpSummaryEmail(event, roster, {
    ...options,
    copy: options.copy || getSavedNotificationCopy()
  });

  return sendTrackedEmail({
    from: FROM,
    to: toEmail,
    subject: summary.subject,
    html: summary.html
  }, {
    purpose: 'rsvp_summary',
    eventId: Number(event.id) || null,
    recipientEmail: toEmail,
    subject: summary.subject
  });
}

function formatEventDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

function formatShortEventDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  if (Number.isNaN(d.getTime())) return dateStr || '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr));
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
      return dateStr;
    }
  }
  return d.toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}

function formatTime(t) {
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 || 12;
  return m === 0 ? `${hour} ${suffix}` : `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
}

module.exports = {
  buildMagicLinkEmail,
  buildRsvpSummaryEmail,
  buildRsvpReminderEmail,
  buildRsvpInviteEmail,
  sendEmail,
  sendMagicLink,
  sendRsvpInvite,
  sendRsvpReminder,
  sendRsvpSummary,
  FROM,
  ROSTER_FROM,
  ROSTER_EMAIL_NOTICE,
  REMINDER_DEADLINE_NOTICE,
  formatEventDate,
  formatShortEventDate,
  formatTime,
  __test__: {
    buildSmtp2goPayload,
    formatSmtp2goSender,
    getRetryDelayMs,
    isRetryableSmtp2goError,
    normalizeProviderError,
    sendEmail,
    sendTrackedEmail,
    sendWithSmtp2go,
    sleep
  }
};
