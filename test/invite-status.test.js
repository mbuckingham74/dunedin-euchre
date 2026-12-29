'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunedin-invite-status-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');
process.env.NODE_ENV = 'test';

const db = require('../db/database');
const { createDeliveryAttempt, markDeliveryAccepted } = require('../services/email-delivery-history');
const {
  formatInviteDeliveryLabel,
  getEventInviteDeliveryStatus,
  getInviteDeliveryGroup
} = require('../services/invite-status');

test.after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function createInviteRecord(participant, event, messageId, purpose = 'invitation') {
  const attempt = createDeliveryAttempt({
    purpose,
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for Dunedin Euchre Night'
  });
  markDeliveryAccepted(attempt.deliveryKey, {
    providerMessageId: messageId,
    sentAt: '2026-04-22T23:41:49.000Z'
  });
  return attempt.deliveryKey;
}

test('invite status uses SQLite message IDs and refreshes matching SMTP2GO activity', async () => {
  const participant = { id: 66, name: 'Alice Example', email: 'alice@example.com' };
  const event = { id: 4, title: 'Dunedin Euchre Night' };
  createInviteRecord(participant, event, 'smtp-invite-66');
  createInviteRecord(participant, { id: 3 }, 'smtp-wrong-event');

  let queryCount = 0;
  const delivery = await getEventInviteDeliveryStatus([participant], event, {
    apiKey: 'smtp-test-key',
    searchActivity: async filters => {
      queryCount += 1;
      assert.equal(filters.search_subject, 'Dunedin Euchre – RSVP for Dunedin Euchre Night');
      assert.equal(filters.search_sender, 'Do_Not_Reply@dunedin-euchre.com');
      assert.deepEqual(filters.custom_headers, ['X-Dunedin-Delivery-ID']);
      return {
        events: [
          {
            email_id: 'smtp-invite-66',
            event: 'delivered',
            date: '2026-04-23T01:00:00.000Z',
            recipient: 'alice@example.com'
          },
          {
            email_id: 'smtp-wrong-event',
            event: 'hard-bounced',
            recipient: 'alice@example.com'
          }
        ],
        continue_token: null
      };
    }
  });

  assert.equal(queryCount, 1);
  assert.equal(delivery.available, true);
  assert.equal(delivery.refreshFailed, false);
  assert.equal(delivery.lastRefreshedAt, delivery.checkedAt);
  assert.ok(delivery.checkedAt);
  assert.deepEqual(delivery.summary, { delivered: 1, pending: 0, issue: 0, unknown: 0, missing: 0 });
  assert.equal(delivery.statuses[0].emailId, 'smtp-invite-66');
  assert.equal(delivery.statuses[0].group, 'delivered');
  assert.equal(delivery.statuses[0].label, 'Delivered');
  assert.equal(delivery.statuses[0].sentAt, '2026-04-22T23:41:49.000Z');
});

test('ambiguous invitation sends remain visible and do not appear missing', async () => {
  const participant = { id: 52, name: 'Carol Example', email: 'carol@example.com' };
  const event = { id: 6, title: 'June Euchre' };
  const attempt = createDeliveryAttempt({
    purpose: 'invitation',
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for June Euchre'
  });
  const ambiguous = new Error('Connection closed before response.');
  ambiguous.ambiguous = true;
  db.prepare(`
    UPDATE email_delivery_history
    SET delivery_status = 'ambiguous', last_error = ?
    WHERE delivery_key = ?
  `).run(ambiguous.message, attempt.deliveryKey);

  const delivery = await getEventInviteDeliveryStatus([participant], event, {
    apiKey: 'smtp-test-key',
    searchActivity: async () => ({ events: [], continue_token: null })
  });

  assert.equal(delivery.summary.unknown, 1);
  assert.equal(delivery.summary.pending, 0);
  assert.equal(delivery.summary.missing, 0);
  assert.equal(delivery.statuses[0].group, 'unknown');
  assert.equal(delivery.statuses[0].emailId, null);
  assert.equal(delivery.statuses[0].label, 'Delivery Unknown');
});

test('sending invitation sends are grouped as unknown, not pending', async () => {
  const participant = { id: 53, name: 'Sally Example', email: 'sally@example.com' };
  const event = { id: 9, title: 'Sending Euchre' };
  createDeliveryAttempt({
    purpose: 'invitation',
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for Sending Euchre'
  });

  const delivery = await getEventInviteDeliveryStatus([participant], event, {
    apiKey: 'smtp-test-key',
    searchActivity: async () => ({ events: [], continue_token: null })
  });

  assert.equal(delivery.summary.unknown, 1);
  assert.equal(delivery.summary.pending, 0);
  assert.equal(delivery.statuses[0].group, 'unknown');
  assert.equal(delivery.statuses[0].label, 'Delivery Unknown');
  assert.equal(delivery.statuses[0].emailId, null);
});

test('getInviteDeliveryGroup keeps delivered, pending, issue, and unknown distinct', () => {
  assert.equal(getInviteDeliveryGroup('delivered'), 'delivered');
  assert.equal(getInviteDeliveryGroup('opened'), 'delivered');
  assert.equal(getInviteDeliveryGroup('accepted'), 'pending');
  assert.equal(getInviteDeliveryGroup('processed'), 'pending');
  assert.equal(getInviteDeliveryGroup(null, 'accepted'), 'pending');
  assert.equal(getInviteDeliveryGroup('hard-bounced'), 'issue');
  assert.equal(getInviteDeliveryGroup('rejected'), 'issue');
  assert.equal(getInviteDeliveryGroup('spam'), 'issue');
  assert.equal(getInviteDeliveryGroup('failed'), 'issue');
  assert.equal(getInviteDeliveryGroup(null, 'failed'), 'issue');
  assert.equal(getInviteDeliveryGroup('ambiguous'), 'unknown');
  assert.equal(getInviteDeliveryGroup(null, 'ambiguous'), 'unknown');
  assert.equal(getInviteDeliveryGroup('sending'), 'unknown');
  assert.equal(getInviteDeliveryGroup(null, 'sending'), 'unknown');
});

test('cached delivery status remains visible when SMTP2GO activity is temporarily unavailable', async () => {
  const participant = { id: 58, name: 'Jamie Example', email: 'jamie@example.com' };
  const event = { id: 7, title: 'July Euchre' };
  createInviteRecord(participant, event, 'smtp-cached');

  const delivery = await getEventInviteDeliveryStatus([participant], event, {
    apiKey: 'smtp-test-key',
    searchActivity: async () => { throw new Error('SMTP2GO activity unavailable.'); }
  });

  assert.equal(delivery.available, true);
  assert.equal(delivery.error, 'SMTP2GO activity unavailable.');
  assert.equal(delivery.refreshFailed, true);
  assert.equal(delivery.lastRefreshedAt, null);
  assert.ok(delivery.checkedAt);
  assert.equal(delivery.statuses[0].emailId, 'smtp-cached');
  assert.equal(delivery.statuses[0].label, 'Accepted');
  assert.equal(delivery.statuses[0].group, 'pending');
  assert.deepEqual(delivery.summary, { delivered: 0, pending: 1, issue: 0, unknown: 0, missing: 0 });
});

test('invite status marks participants missing without a stored invitation', async () => {
  const participant = { id: 61, name: 'Taylor Example', email: 'taylor@example.com' };
  const delivery = await getEventInviteDeliveryStatus([participant], { id: 8 });

  assert.deepEqual(delivery.summary, { delivered: 0, pending: 0, issue: 0, unknown: 0, missing: 1 });
  assert.equal(delivery.refreshFailed, false);
  assert.equal(delivery.statuses[0].group, 'missing');
  assert.equal(delivery.statuses[0].sentAt, null);
});

function recordingActivityFetch(calls, events) {
  return async url => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: { events, continue_token: null } })
    };
  };
}

function deliveredActivity(participant, messageId) {
  return [{
    email_id: messageId,
    event: 'delivered',
    date: '2026-04-23T01:00:00.000Z',
    recipient: participant.email
  }];
}

test('invite status activity lookup ignores a site baseUrl and uses the SMTP2GO API base', async () => {
  const participant = { id: 71, name: 'Site Url', email: 'site-url@example.com' };
  const event = { id: 21, title: 'Site Url Event' };
  createInviteRecord(participant, event, 'smtp-site-url-71');
  const calls = [];
  const previousApiBase = process.env.SMTP2GO_API_BASE_URL;
  delete process.env.SMTP2GO_API_BASE_URL;

  try {
    const delivery = await getEventInviteDeliveryStatus([participant], event, {
      baseUrl: 'https://dunedin-euchre.com',
      apiKey: 'test-key',
      fetchImpl: recordingActivityFetch(calls, deliveredActivity(participant, 'smtp-site-url-71'))
    });

    assert.deepEqual(calls, ['https://api.smtp2go.com/v3/activity/search']);
    assert.equal(delivery.refreshFailed, false);
    assert.equal(delivery.statuses[0].group, 'delivered');
    assert.equal(delivery.statuses[0].label, 'Delivered');
  } finally {
    if (previousApiBase === undefined) delete process.env.SMTP2GO_API_BASE_URL;
    else process.env.SMTP2GO_API_BASE_URL = previousApiBase;
  }
});

test('invite status activity lookup honours apiBaseUrl over a site baseUrl', async () => {
  const participant = { id: 72, name: 'Api Url', email: 'api-url@example.com' };
  const event = { id: 22, title: 'Api Url Event' };
  createInviteRecord(participant, event, 'smtp-api-url-72');
  const calls = [];

  const delivery = await getEventInviteDeliveryStatus([participant], event, {
    baseUrl: 'https://dunedin-euchre.com',
    apiBaseUrl: 'https://api.example.test/v3/',
    apiKey: 'test-key',
    fetchImpl: recordingActivityFetch(calls, deliveredActivity(participant, 'smtp-api-url-72'))
  });

  assert.deepEqual(calls, ['https://api.example.test/v3/activity/search']);
  assert.equal(delivery.refreshFailed, false);
  assert.equal(delivery.statuses[0].group, 'delivered');
});

test('invite status activity lookup honours the SMTP2GO_API_BASE_URL env override', async () => {
  const participant = { id: 73, name: 'Env Url', email: 'env-url@example.com' };
  const event = { id: 23, title: 'Env Url Event' };
  createInviteRecord(participant, event, 'smtp-env-url-73');
  const calls = [];
  const previousApiBase = process.env.SMTP2GO_API_BASE_URL;
  process.env.SMTP2GO_API_BASE_URL = 'https://env-api.example.test/v3';

  try {
    const delivery = await getEventInviteDeliveryStatus([participant], event, {
      baseUrl: 'https://dunedin-euchre.com',
      apiKey: 'test-key',
      fetchImpl: recordingActivityFetch(calls, deliveredActivity(participant, 'smtp-env-url-73'))
    });

    assert.deepEqual(calls, ['https://env-api.example.test/v3/activity/search']);
    assert.equal(delivery.refreshFailed, false);
    assert.equal(delivery.statuses[0].group, 'delivered');
  } finally {
    if (previousApiBase === undefined) delete process.env.SMTP2GO_API_BASE_URL;
    else process.env.SMTP2GO_API_BASE_URL = previousApiBase;
  }
});

test('formatInviteDeliveryLabel formats events and unresolved sends for display', () => {
  assert.equal(formatInviteDeliveryLabel('delivered', true), 'Delivered');
  assert.equal(formatInviteDeliveryLabel('hard-bounced', true), 'Hard Bounced');
  assert.equal(formatInviteDeliveryLabel(null, true, 'ambiguous'), 'Delivery Unknown');
  assert.equal(formatInviteDeliveryLabel(null, false), 'Missing');
});
