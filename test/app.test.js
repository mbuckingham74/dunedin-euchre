'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const vm = require('node:vm');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunedin-euchre-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');
process.env.UPLOADS_DIR = path.join(tempDir, 'uploads');
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
process.env.ADMIN_EMAIL = 'admin@example.com,second-admin@example.com';
process.env.FROM_EMAIL = 'admin@dunedin-euchre.com';
process.env.ROSTER_FROM_EMAIL = 'Do_Not_Reply@dunedin-euchre.com';
process.env.EVENT_RSVP_SUMMARY_EMAIL = 'summary@example.com';
process.env.EVENT_RSVP_SUMMARY_TIMEZONE = 'America/New_York';
process.env.EVENT_RSVP_SUMMARY_HOUR = '16';
process.env.BASE_URL = 'http://127.0.0.1';

const emailServicePath = require.resolve('../services/email');
delete require.cache[emailServicePath];
const emailService = require(emailServicePath);
emailService.sendMagicLink = async () => {};
const sentRsvpInvites = [];
const sentNotificationEmails = [];
const inviteSendOutcomes = new Map();
async function recordRsvpInviteSend(participant, event) {
  const outcome = inviteSendOutcomes.get(participant.email);
  if (outcome === 'ambiguous') {
    const error = new Error('Connection closed before response.');
    error.ambiguous = true;
    error.deliveryKey = 'test-ambiguous-delivery-key';
    throw error;
  }
  if (outcome === 'ambiguous-blocked') {
    const error = new Error('The previous invitation result is uncertain. Check delivery status before sending it again.');
    error.name = 'email_delivery_ambiguous_error';
    error.deliveryKey = 'test-ambiguous-delivery-key';
    throw error;
  }
  if (outcome === 'failed') {
    const error = new Error('SMTP2GO rejected the message.');
    error.statusCode = 422;
    throw error;
  }
  sentRsvpInvites.push({
    participant: { ...participant },
    event: { ...event }
  });
}
emailService.sendRsvpInvite = recordRsvpInviteSend;
emailService.sendEmail = async payload => {
  sentNotificationEmails.push({ ...payload });
  return { id: `notification-test-${sentNotificationEmails.length}` };
};
require.cache[emailServicePath].exports = emailService;

const inviteStatusServicePath = require.resolve('../services/invite-status');
delete require.cache[inviteStatusServicePath];
const inviteStatusService = require(inviteStatusServicePath);
const realGetEventInviteDeliveryStatus = inviteStatusService.getEventInviteDeliveryStatus;
let mockInviteDeliveryStatus;
inviteStatusService.getEventInviteDeliveryStatus = async (participants, event, options) => (
  mockInviteDeliveryStatus
    ? mockInviteDeliveryStatus(participants, event, options)
    : {
      available: true,
      checkedAt: '2999-04-15T12:00:00.000Z',
      lastRefreshedAt: '2999-04-15T12:00:00.000Z',
      refreshFailed: false,
      summary: {
        delivered: participants.length,
        pending: 0,
        issue: 0,
        unknown: 0,
        missing: 0
      },
      statuses: participants.map(participant => ({
        participant,
        sentAt: '2999-04-15T12:00:00.000Z',
        emailId: `email-${participant.id}`,
        lastEvent: 'delivered',
        group: 'delivered',
        label: 'Delivered'
      })),
      error: null
    }
);
require.cache[inviteStatusServicePath].exports = inviteStatusService;

const serverModulePath = require.resolve('../server');
delete require.cache[serverModulePath];
const { app } = require('../server');
const db = require('../db/database');
const { createDeliveryAttempt, markDeliveryAccepted } = require('../services/email-delivery-history');
const { buildRsvpPath } = require('../services/links');
const {
  buildLocationMapEmbedUrl,
  buildLocationMapLinkUrl
} = require('../services/locations');
const { getFourthSaturdayDateKey } = require('../services/events');
const {
  buildParticipantDisplayName,
  getParticipantPartyMembers
} = require('../services/party');

let server;
let baseUrl;
const nativeFetch = global.fetch.bind(global);

function getHeaderValue(headers, name) {
  if (!headers) return '';

  if (typeof headers.get === 'function') {
    return headers.get(name) || '';
  }

  const headerName = Object.keys(headers).find(key => key.toLowerCase() === String(name).toLowerCase());
  return headerName ? headers[headerName] : '';
}

function withHeader(headers, name, value) {
  const nextHeaders = headers instanceof Headers
    ? new Headers(headers)
    : new Headers(headers || {});
  nextHeaders.set(name, value);
  return nextHeaders;
}

async function fetchAdminCsrfToken(cookie) {
  const response = await nativeFetch(getSafeTestUrl(cookie ? '/admin/dashboard' : '/admin'), {
    headers: cookie ? { cookie } : {},
    redirect: 'follow'
  });
  const body = await response.text();
  const responseCookies = response.headers.getSetCookie();

  return {
    token: extractCsrfToken(body),
    cookie: responseCookies.length > 0
      ? responseCookies[0].split(';', 1)[0]
      : cookie
  };
}

function getSafeTestUrl(input) {
  const requestUrl = typeof input === 'string' ? input : input.url;
  if (!baseUrl || !requestUrl) {
    throw new Error('Test requests require a configured local server URL.');
  }

  const parsedUrl = new URL(requestUrl, baseUrl);
  const expectedOrigin = new URL(baseUrl);
  if (parsedUrl.origin !== expectedOrigin.origin || parsedUrl.hostname !== '127.0.0.1') {
    throw new Error(`Refusing test request outside the local server: ${parsedUrl.origin}`);
  }
  return parsedUrl.href;
}

function getNextScheduledDateKey() {
  const today = new Date();
  const todayKey = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0')
  ].join('-');

  for (let monthOffset = 0; monthOffset < 12; monthOffset += 1) {
    const month = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
    const dateKey = getFourthSaturdayDateKey(month.getFullYear(), month.getMonth());
    if (dateKey >= todayKey) return dateKey;
  }

  throw new Error('Could not determine an upcoming scheduled date for the test.');
}

async function request(input, init = undefined) {
  const requestUrl = getSafeTestUrl(input);
  const requestInit = init ? { ...init } : {};
  const requestHeaders = requestInit.headers || (typeof input === 'string' ? undefined : input.headers);
  const method = String(requestInit.method || (typeof input === 'string' ? 'GET' : input.method || 'GET')).toUpperCase();

  if (
    !baseUrl ||
    !requestUrl ||
    !requestUrl.startsWith(`${baseUrl}/admin/`) ||
    ['GET', 'HEAD', 'OPTIONS'].includes(method) ||
    getHeaderValue(requestHeaders, 'x-csrf-token')
  ) {
    return nativeFetch(requestUrl, init);
  }

  const existingCookie = getHeaderValue(requestHeaders, 'cookie');
  const csrfSession = await fetchAdminCsrfToken(existingCookie);
  requestInit.headers = withHeader(requestHeaders, 'x-csrf-token', csrfSession.token);
  if (!existingCookie && csrfSession.cookie) {
    requestInit.headers = withHeader(requestInit.headers, 'cookie', csrfSession.cookie);
  }

  return nativeFetch(requestUrl, requestInit);
}

global.fetch = request;

function resetUploadsDirectory() {
  fs.rmSync(process.env.UPLOADS_DIR, { recursive: true, force: true });
  fs.mkdirSync(process.env.UPLOADS_DIR, { recursive: true });
}

function resetDatabase() {
  db.exec(`
    DELETE FROM notification_settings;
    DELETE FROM scheduled_rsvp_summaries;
    DELETE FROM scheduled_reminders;
    DELETE FROM responses;
    DELETE FROM participants;
    DELETE FROM event_public_slugs;
    DELETE FROM events;
    DELETE FROM locations;
    DELETE FROM admin_tokens;
    DELETE FROM sessions;
  `);
}

function insertParticipant(overrides = {}) {
  const participant = {
    name: 'Alice Example',
    email: 'alice@example.com',
    rsvp_token: 'participant-token',
    active: 1,
    ...overrides
  };
  if (!Object.prototype.hasOwnProperty.call(participant, 'party_members')) {
    participant.party_members = JSON.stringify([participant.name]);
  }

  db.prepare(`
    INSERT INTO participants (name, email, rsvp_token, active, party_members)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    participant.name,
    participant.email,
    participant.rsvp_token,
    participant.active,
    participant.party_members
  );

  return db.prepare('SELECT * FROM participants WHERE email = ?').get(participant.email);
}

function insertEvent(overrides = {}) {
  const event = {
    title: 'Dunedin Euchre Night',
    public_slug: null,
    event_date: '2026-04-15',
    location_id: null,
    location_name: 'Dunedin Community Center',
    location_address: null,
    location_image: null,
    map_image: null,
    map_embed_url: null,
    map_link_url: null,
    start_time: '18:00',
    end_time: '21:00',
    notes: null,
    arrival_notes: null,
    is_published: 0,
    show_public_roster: 0,
    ...overrides
  };

  const result = db.prepare(`
    INSERT INTO events (
      title,
      public_slug,
      event_date,
      location_id,
      location_name,
      location_address,
      location_image,
      map_image,
      map_embed_url,
      map_link_url,
      start_time,
      end_time,
      notes,
      arrival_notes,
      is_published,
      show_public_roster
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.title,
    event.public_slug,
    event.event_date,
    event.location_id,
    event.location_name,
    event.location_address,
    event.location_image,
    event.map_image,
    event.map_embed_url,
    event.map_link_url,
    event.start_time,
    event.end_time,
    event.notes,
    event.arrival_notes,
    event.is_published,
    event.show_public_roster
  );

  if (event.public_slug) {
    db.prepare(`
      INSERT INTO event_public_slugs (event_id, slug, is_current)
      VALUES (?, ?, 1)
    `).run(result.lastInsertRowid, event.public_slug);
  }

  return db.prepare('SELECT * FROM events WHERE id = ?').get(result.lastInsertRowid);
}

function insertLocation(overrides = {}) {
  const location = {
    name: 'Dunedin Community Center',
    address: '123 Main St\nDunedin, FL 34698',
    location_image: null,
    map_embed_url: null,
    map_link_url: null,
    ...overrides
  };

  const address = location.address || '';
  const mapEmbedUrl = location.map_embed_url || buildLocationMapEmbedUrl(address);
  const mapLinkUrl = location.map_link_url || buildLocationMapLinkUrl(address);

  const result = db.prepare(`
    INSERT INTO locations (
      name,
      address,
      location_image,
      map_embed_url,
      map_link_url
    )
    VALUES (?, ?, ?, ?, ?)
  `).run(
    location.name,
    address,
    location.location_image,
    mapEmbedUrl,
    mapLinkUrl
  );

  return db.prepare('SELECT * FROM locations WHERE id = ?').get(result.lastInsertRowid);
}

function insertResponse(participantId, eventId, overrides = {}) {
  const response = {
    status: 'yes',
    comment: null,
    change_count: 1,
    ...overrides
  };

  db.prepare(`
    INSERT INTO responses (participant_id, event_id, status, comment, attendee_names, change_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    participantId,
    eventId,
    response.status,
    response.comment,
    Object.prototype.hasOwnProperty.call(response, 'attendee_names') ? response.attendee_names : null,
    response.change_count
  );
}

// UX-10 fixture: one two-person household (Alice attending, Bob declining)
// plus three single players who have not replied = 4 addresses / 5 people.
function insertStage2Fixture() {
  const household = insertParticipant({
    name: 'Alice and Bob',
    email: 'alice-bob@example.com',
    rsvp_token: 'alice-bob-token',
    party_members: JSON.stringify(['Alice', 'Bob'])
  });
  const carol = insertParticipant({
    name: 'Carol',
    email: 'carol@example.com',
    rsvp_token: 'carol-token'
  });
  const dan = insertParticipant({
    name: 'Dan',
    email: 'dan@example.com',
    rsvp_token: 'dan-token'
  });
  const eve = insertParticipant({
    name: 'Eve',
    email: 'eve@example.com',
    rsvp_token: 'eve-token'
  });
  const event = insertEvent({
    title: 'Stage 2 Units Event',
    event_date: '2999-04-15'
  });
  insertResponse(household.id, event.id, {
    status: 'yes',
    attendee_names: JSON.stringify(['Alice'])
  });

  return { household, carol, dan, eve, event };
}

async function signInAsAdmin() {
  const adminCredential = crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO admin_tokens (token, expires_at, used) VALUES (?, ?, 0)').run(adminCredential, expiresAt);

  const response = await request(`${baseUrl}/admin/auth/${adminCredential}`, {
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.length > 0);
  return cookies[0].split(';', 1)[0];
}

function getSessionCookie(response) {
  const cookies = response.headers.getSetCookie();
  return cookies.length > 0
    ? cookies[0].split(';', 1)[0]
    : '';
}

function extractCsrfToken(html) {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, 'expected CSRF token in page HTML');
  return match[1];
}

test.before(async () => {
  server = app.listen(0);
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.beforeEach(() => {
  resetDatabase();
  resetUploadsDirectory();
  sentRsvpInvites.length = 0;
  sentNotificationEmails.length = 0;
  inviteSendOutcomes.clear();
  emailService.sendRsvpInvite = recordRsvpInviteSend;
  mockInviteDeliveryStatus = null;
});

test('root shows the landing page instead of redirecting to admin', async () => {
  const response = await request(`${baseUrl}/`, {
    redirect: 'manual'
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Request an Invite/);
  assert.match(body, /mailto:michael\.buckingham74@gmail\.com/);
});

test.after(async () => {
  if (server) {
    await new Promise(resolve => server.close(resolve));
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('health endpoint returns ok', async () => {
  const response = await request(`${baseUrl}/healthz`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test('event-scoped RSVP submissions write to the invited event', async () => {
  const participant = insertParticipant();
  const olderEvent = insertEvent({ event_date: '2999-04-15' });
  insertEvent({ event_date: '2999-05-15' });

  const response = await request(`${baseUrl}${buildRsvpPath(participant, olderEvent)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'yes', comment: 'See you there' })
  });

  assert.equal(response.status, 200);
  const saved = db.prepare(`
    SELECT event_id, status, comment
    FROM responses
    WHERE participant_id = ?
  `).get(participant.id);

  assert.deepEqual(saved, {
    event_id: olderEvent.id,
    status: 'yes',
    comment: 'See you there'
  });
});

test('rsvp page explains auto-save and renders the confirmation modal shell', async () => {
  const participant = insertParticipant();
  const event = insertEvent({ event_date: '2999-04-15' });

  const response = await request(`${baseUrl}${buildRsvpPath(participant, event)}`);
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Your RSVP saves automatically when you choose an option\./);
  assert.match(body, /id="rsvp-confirmation-modal"/);
  assert.doesNotMatch(body, /Save RSVP/);
});

test('party invite responses can confirm one attendee or both attendees for the same event', async () => {
  const participant = insertParticipant({
    name: 'Pam & Charlie',
    email: 'pam.charlie@example.com',
    rsvp_token: 'pam-charlie-token',
    party_members: JSON.stringify(['Pam', 'Charlie'])
  });
  const event = insertEvent({
    title: 'Shared Invite Night',
    public_slug: 'shared-invite-night',
    event_date: '2999-04-15',
    is_published: 1,
    show_public_roster: 1
  });

  const invitePageResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`);
  const invitePageHtml = await invitePageResponse.text();

  assert.equal(invitePageResponse.status, 200);
  assert.match(invitePageHtml, /We&#39;ll both attend/);
  assert.match(invitePageHtml, /Pam will attend/);
  assert.match(invitePageHtml, /Charlie will attend/);
  assert.match(invitePageHtml, /None of us can attend/);

  const firstResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'yes',
      comment: 'Pam can make it.',
      attendeeNames: ['Pam']
    })
  });

  assert.equal(firstResponse.status, 200);
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment, attendee_names
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, event.id),
    {
      status: 'yes',
      comment: 'Pam can make it.',
      attendee_names: '["Pam"]'
    }
  );

  const firstInviteResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`);
  const inviteCookie = getSessionCookie(firstInviteResponse);
  const firstEventResponse = await request(`${baseUrl}/e/${event.public_slug}`, {
    headers: { cookie: inviteCookie }
  });
  const firstBody = await firstEventResponse.text();

  assert.equal(firstEventResponse.status, 200);
  assert.match(firstBody, />1 Yes</);
  assert.match(firstBody, />0 Maybe</);
  assert.match(firstBody, />1 No</);
  assert.match(firstBody, />0 Pending</);
  assert.match(firstBody, /Pam/);
  assert.match(firstBody, /Charlie/);
  assert.match(firstBody, /Coming: Pam\. Not attending: Charlie\./);

  const secondResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'yes',
      comment: 'Both are in.',
      attendeeNames: ['Pam', 'Charlie']
    })
  });

  assert.equal(secondResponse.status, 200);
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment, attendee_names
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, event.id),
    {
      status: 'yes',
      comment: 'Both are in.',
      attendee_names: '["Pam","Charlie"]'
    }
  );

  const eventResponse = await request(`${baseUrl}/e/${event.public_slug}`, {
    headers: { cookie: inviteCookie }
  });
  const body = await eventResponse.text();

  assert.equal(eventResponse.status, 200);
  assert.match(body, />2 Yes</);
  assert.match(body, />0 Maybe</);
  assert.match(body, />0 No</);
  assert.match(body, />0 Pending</);
  assert.match(body, /Pam/);
  assert.match(body, /Charlie/);
});

test('legacy combined household names expand into separate invitees', () => {
  const participant = {
    name: 'Charlotte and Chuck Skene',
    party_members: JSON.stringify(['Charlotte and Chuck Skene'])
  };

  assert.deepEqual(
    getParticipantPartyMembers(participant),
    ['Charlotte Skene', 'Chuck Skene']
  );
  assert.equal(
    buildParticipantDisplayName(getParticipantPartyMembers(participant)),
    'Charlotte and Chuck Skene'
  );
});

test('RSVP updates are blocked after the event start time', async () => {
  const participant = insertParticipant();
  const event = insertEvent({
    title: 'Past Event',
    event_date: '2000-01-01',
    start_time: '18:00',
    end_time: '21:00'
  });

  const response = await request(`${baseUrl}${buildRsvpPath(participant, event)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'yes', attendeeNames: ['Alice Example'] })
  });
  const payload = await response.json();

  assert.equal(response.status, 409);
  assert.match(payload.error, /RSVP changes closed/i);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE participant_id = ? AND event_id = ?')
      .get(participant.id, event.id).count,
    0
  );
});

test('each participant and event gets a distinct RSVP URL', () => {
  const alice = insertParticipant();
  const bob = insertParticipant({
    name: 'Bob Example',
    email: 'bob@example.com',
    rsvp_token: 'bob-token'
  });
  const springEvent = insertEvent({ event_date: '2026-04-15' });
  const summerEvent = insertEvent({ event_date: '2026-05-15' });

  assert.notEqual(buildRsvpPath(alice, springEvent), buildRsvpPath(bob, springEvent));
  assert.notEqual(buildRsvpPath(alice, springEvent), buildRsvpPath(alice, summerEvent));
});

test('published event pages require invite access and /event/:id stays as a gated fallback', async () => {
  const yesParticipant = insertParticipant();
  const noParticipant = insertParticipant({
    name: 'Bob Example',
    email: 'bob@example.com',
    rsvp_token: 'bob-token'
  });
  insertParticipant({
    name: 'Cara Pending',
    email: 'cara@example.com',
    rsvp_token: 'cara-token'
  });
  const event = insertEvent({
    title: 'Spring Euchre Social',
    public_slug: 'spring-euchre-social',
    location_name: 'Harbor Hall',
    location_address: '123 Main St\nDunedin, FL 34698',
    location_image: 'venue-photo.png',
    map_image: 'map-shot.png',
    arrival_notes: 'Use the west entrance and park beside the tennis courts.',
    notes: 'Use the west entrance and park beside the tennis courts.',
    is_published: 1,
    show_public_roster: 1
  });

  insertResponse(yesParticipant.id, event.id, { status: 'yes', comment: 'I can bring snacks.' });
  insertResponse(noParticipant.id, event.id, { status: 'no', comment: 'Out of town.' });

  const anonymousResponse = await request(`${baseUrl}/e/${event.public_slug}`);
  const rsvpResponse = await request(`${baseUrl}${buildRsvpPath(yesParticipant, event)}`);
  const inviteCookie = getSessionCookie(rsvpResponse);
  const response = await request(`${baseUrl}/e/${event.public_slug}`, {
    headers: { cookie: inviteCookie }
  });
  const body = await response.text();
  const fallbackResponse = await request(`${baseUrl}/event/${event.id}`, {
    headers: { cookie: inviteCookie }
  });

  assert.equal(anonymousResponse.status, 404);
  assert.equal(rsvpResponse.status, 200);
  assert.ok(inviteCookie);
  assert.equal(response.status, 200);
  assert.equal(fallbackResponse.status, 200);
  assert.match(body, /Spring Euchre Social/);
  assert.match(body, /Harbor Hall/);
  assert.match(body, /123 Main St/);
  assert.match(body, /Dunedin, FL 34698/);
  assert.match(body, /Use the west entrance and park beside the tennis courts\./);
  assert.match(body, /\/uploads\/venue-photo\.png/);
  assert.match(body, /\/uploads\/map-shot\.png/);
  assert.match(body, />1 Yes</);
  assert.match(body, />0 Maybe</);
  assert.match(body, />1 No</);
  assert.match(body, />1 Pending</);
  assert.match(body, /Alice Example/);
  assert.match(body, /Bob Example/);
  assert.doesNotMatch(body, /Cara Pending/);
});

test('unpublished events are not publicly accessible', async () => {
  const event = insertEvent({ is_published: 0 });

  const response = await request(`${baseUrl}/event/${event.id}`);

  assert.equal(response.status, 404);
});

test('invite-only event page does not expose freeform RSVP comments', async () => {
  const participant = insertParticipant();
  const event = insertEvent({
    title: 'Private Comment Test',
    is_published: 1,
    show_public_roster: 1
  });

  insertResponse(participant.id, event.id, {
    status: 'yes',
    comment: 'Please save me the quiet corner table.'
  });

  const inviteResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`);
  const inviteCookie = getSessionCookie(inviteResponse);
  const response = await request(`${baseUrl}/event/${event.id}`, {
    headers: { cookie: inviteCookie }
  });
  const body = await response.text();

  assert.equal(inviteResponse.status, 200);
  assert.equal(response.status, 200);
  assert.doesNotMatch(body, /Please save me the quiet corner table\./);
});

test('invite-only event page can hide attendee names while still showing RSVP summary counts', async () => {
  const yesParticipant = insertParticipant();
  const maybeParticipant = insertParticipant({
    name: 'Bob Example',
    email: 'bob@example.com',
    rsvp_token: 'bob-token'
  });
  const event = insertEvent({
    title: 'Hidden Roster Night',
    public_slug: 'hidden-roster-night',
    is_published: 1,
    show_public_roster: 0
  });

  insertResponse(yesParticipant.id, event.id, {
    status: 'yes',
    comment: 'Count me in.'
  });
  insertResponse(maybeParticipant.id, event.id, {
    status: 'maybe',
    comment: 'I need to confirm with my ride.'
  });

  const inviteResponse = await request(`${baseUrl}${buildRsvpPath(yesParticipant, event)}`);
  const inviteCookie = getSessionCookie(inviteResponse);
  const response = await request(`${baseUrl}/e/${event.public_slug}`, {
    headers: { cookie: inviteCookie }
  });
  const body = await response.text();

  assert.equal(inviteResponse.status, 200);
  assert.equal(response.status, 200);
  assert.match(body, />1 Yes</);
  assert.match(body, />1 Maybe</);
  assert.match(body, />0 No</);
  assert.match(body, /Attendee names are hidden for this event/);
  assert.doesNotMatch(body, /Alice Example/);
  assert.doesNotMatch(body, /Bob Example/);
  assert.doesNotMatch(body, /Count me in\./);
  assert.doesNotMatch(body, /I need to confirm with my ride\./);
});

test('legacy participant-wide RSVP links are rejected', async () => {
  const participant = insertParticipant();
  insertEvent({ event_date: '2026-04-15' });
  insertEvent({ event_date: '2026-05-15' });

  const response = await request(`${baseUrl}/rsvp/${participant.rsvp_token}`, {
    redirect: 'manual'
  });

  assert.equal(response.status, 410);
  const body = await response.text();
  assert.match(body, /out of date/i);
});

test('legacy participant-wide RSVP links cannot open an event directly anymore', async () => {
  const participant = insertParticipant();
  const event = insertEvent({ event_date: '2026-04-15' });

  const response = await request(`${baseUrl}/rsvp/${participant.rsvp_token}/${event.id}`, {
    redirect: 'manual'
  });
  const body = await response.text();

  assert.equal(response.status, 410);
  assert.match(body, /out of date/i);
  assert.doesNotMatch(body, /Dunedin Community Center/);
});

test('RSVP and event pages send no-referrer headers and RSVP pages use no-referrer map embeds', async () => {
  const participant = insertParticipant();
  const event = insertEvent({
    title: 'Header Test Night',
    public_slug: 'header-test-night',
    location_address: '123 Main St\nDunedin, FL 34698',
    map_embed_url: buildLocationMapEmbedUrl('123 Main St\nDunedin, FL 34698'),
    map_link_url: buildLocationMapLinkUrl('123 Main St\nDunedin, FL 34698'),
    is_published: 1
  });

  const rsvpResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`);
  const rsvpBody = await rsvpResponse.text();
  const inviteCookie = getSessionCookie(rsvpResponse);
  const eventResponse = await request(`${baseUrl}/e/${event.public_slug}`, {
    headers: { cookie: inviteCookie }
  });

  assert.equal(rsvpResponse.status, 200);
  assert.equal(rsvpResponse.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(rsvpResponse.headers.get('cache-control'), 'private, no-store, max-age=0');
  assert.match(rsvpBody, /referrerpolicy="no-referrer"/);
  assert.match(rsvpBody, /src="\/js\/rsvp\.js\?v=/);
  assert.equal(eventResponse.status, 200);
  assert.equal(eventResponse.headers.get('referrer-policy'), 'no-referrer');
});

test('admin dashboard disables caching and uses versioned asset URLs', async () => {
  const event = insertEvent({ event_date: '2999-04-15' });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store, private, max-age=0');
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(response.headers.get('expires'), '0');
  assert.match(body, /href="\/css\/styles\.css\?v=/);
  assert.match(body, /src="\/js\/admin\.js\?v=/);
});

test('requesting a magic link does not invalidate another outstanding token', async () => {
  const existingToken = 'still-valid-token';
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO admin_tokens (token, expires_at, used) VALUES (?, ?, 0)')
    .run(existingToken, expiresAt);

  const response = await request(`${baseUrl}/admin/request-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'admin@example.com' })
  });

  assert.equal(response.status, 200);
  const existing = db.prepare('SELECT used FROM admin_tokens WHERE token = ?').get(existingToken);
  assert.equal(existing.used, 0);
  const tokenCount = db.prepare('SELECT COUNT(*) AS count FROM admin_tokens').get().count;
  assert.equal(tokenCount, 2);
});

test('participant create route reactivates instead of duplicating an existing email', async () => {
  insertParticipant({ name: 'Old Name', active: 0 });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/participants`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      name: 'New Name',
      email: 'alice@example.com'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const participants = db.prepare(`
    SELECT name, email, active
    FROM participants
    ORDER BY id
  `).all();

  assert.deepEqual(participants, [{
    name: 'New Name',
    email: 'alice@example.com',
    active: 1
  }]);
});

test('Global Roster page offers confirmed deletion for active and removed shared invites', async () => {
  const active = insertParticipant({ name: "Pat O'Brien and Jo", party_members: '["Pat O\'Brien","Jo"]' });
  const removed = insertParticipant({ name: 'Removed Person', email: 'removed@example.com', rsvp_token: 'removed-token', active: 0 });
  const cookie = await signInAsAdmin();
  const response = await request(`${baseUrl}/admin/roster`, { headers: { cookie } });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /id="add-member"/);
  assert.match(body, /Add Player/);
  assert.match(body, /id="edit-party-member-composer"/);
  assert.match(body, /data-confirm="Remove \(deactivate\)/);
  assert.match(body, /data-confirm="Reactivate Removed Person/);
  for (const participant of [active, removed]) {
    assert.match(body, new RegExp(`action="/admin/participants/${participant.id}/permanent-delete"`));
  }
  assert.match(body, /data-confirm="Permanently delete Pat O&#39;Brien and Jo/);
  assert.match(body, /This cannot be undone\./);
  assert.match(body, /Delete permanently erases the shared invite and its RSVP history for all events\./);
  assert.doesNotMatch(body, /Viewing RSVPs & links for:/);
  assert.doesNotMatch(body, /Edit RSVP for/);
  assert.doesNotMatch(body, /preview\?participantId=/);
});

test('roster confirmation cancels deletion and safely displays names containing quotes', () => {
  const message = `Permanently delete Pat O'Brien and "Jo"?`;
  let submit;
  let confirmedMessage;
  let accepted = false;
  const form = {
    dataset: { confirm: message },
    addEventListener(type, handler) {
      assert.equal(type, 'submit');
      submit = handler;
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/admin.js'), 'utf8'), {
    document: { querySelectorAll: selector => selector === 'form[data-confirm]' ? [form] : [] },
    window: { location: { hash: '' }, confirm: value => { confirmedMessage = value; return accepted; } }
  });
  let prevented = false;
  submit({ preventDefault: () => { prevented = true; } });
  assert.equal(confirmedMessage, message);
  assert.equal(prevented, true);
  accepted = true;
  prevented = false;
  submit({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false);
});

for (const active of [1, 0]) {
  test(`admin can permanently delete an ${active ? 'active' : 'inactive'} participant and only their related records`, async () => {
    const participant = insertParticipant({ active });
    const other = insertParticipant({ name: 'Other Person', email: 'other@example.com', rsvp_token: 'other-token' });
    const event = insertEvent({ is_published: 1 });
    const anotherEvent = insertEvent({ event_date: '2999-05-15' });
    insertResponse(participant.id, event.id);
    insertResponse(participant.id, anotherEvent.id);
    insertResponse(other.id, event.id);
    const insertReminder = db.prepare(`
      INSERT INTO scheduled_reminders (event_id, participant_id, kind, send_at, subject)
      VALUES (?, ?, 'reminder', '2999-04-14T12:00:00.000Z', 'Reminder')
    `);
    insertReminder.run(event.id, participant.id);
    insertReminder.run(event.id, other.id);
    const cookie = await signInAsAdmin();

    const response = await request(`${baseUrl}/admin/participants/${participant.id}/permanent-delete`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ selected_event_id: String(event.id) }),
      redirect: 'manual'
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), `/admin/participants?eventId=${event.id}`);
    assert.equal(db.prepare('SELECT * FROM participants WHERE id = ?').get(participant.id), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM responses WHERE participant_id = ?').get(participant.id).count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scheduled_reminders WHERE participant_id = ?').get(participant.id).count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM participants').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM responses').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scheduled_reminders').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 2);
    const page = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, { headers: { cookie } });
    const body = await page.text();
    assert.match(body, /Alice Example permanently deleted from the roster\./);
    assert.doesNotMatch(body, new RegExp(`id="participant-${participant.id}"`));
    assert.equal((await request(`${baseUrl}${buildRsvpPath(participant, event)}`)).status, 404);
  });
}

test('permanent participant deletion requires an admin session and valid CSRF token', async () => {
  const participant = insertParticipant();
  const url = `${baseUrl}/admin/participants/${participant.id}/permanent-delete`;
  const anonymous = await request(url, { method: 'POST', redirect: 'manual' });
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), '/admin');

  const cookie = await signInAsAdmin();
  const missingCsrf = await nativeFetch(url, { method: 'POST', headers: { cookie }, redirect: 'manual' });
  assert.equal(missingCsrf.status, 403);
  assert.ok(db.prepare('SELECT * FROM participants WHERE id = ?').get(participant.id));
});

test('permanent participant deletion handles missing and invalid IDs without deleting anyone', async () => {
  const participant = insertParticipant();
  const cookie = await signInAsAdmin();
  for (const id of ['999999', 'invalid']) {
    const response = await request(`${baseUrl}/admin/participants/${id}/permanent-delete`, {
      method: 'POST', headers: { cookie }, redirect: 'manual'
    });
    assert.equal(response.status, 302);
    const page = await request(`${baseUrl}/admin/participants`, { headers: { cookie } });
    assert.match(await page.text(), /Participant not found\./);
  }
  assert.ok(db.prepare('SELECT * FROM participants WHERE id = ?').get(participant.id));
});

test('participant create route stores party member names for shared invites', async () => {
  const cookie = await signInAsAdmin();
  const body = new URLSearchParams();
  body.append('email', 'pam.charlie@example.com');
  body.append('party_member_names', 'Pam');
  body.append('party_member_names', 'Charlie');

  const response = await request(`${baseUrl}/admin/participants`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.deepEqual(
    db.prepare('SELECT name, email, party_members FROM participants WHERE email = ?')
      .get('pam.charlie@example.com'),
    {
      name: 'Pam and Charlie',
      email: 'pam.charlie@example.com',
      party_members: '["Pam","Charlie"]'
    }
  );
});

test('admin can manually update a participant RSVP for a selected event after invitee editing closes', async () => {
  const participant = insertParticipant({
    name: 'Pam and Charlie',
    email: 'pam.charlie@example.com',
    rsvp_token: 'pam-charlie-token',
    party_members: JSON.stringify(['Pam', 'Charlie'])
  });
  const event = insertEvent({
    title: 'Call-In Override Night',
    event_date: '2000-01-01',
    start_time: '18:00',
    end_time: '21:00'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const responseBody = new URLSearchParams();
  responseBody.set('_csrf', csrfToken);
  responseBody.set('selected_event_id', String(event.id));
  responseBody.set('status', 'yes');
  responseBody.set('comment', 'Pam called mom.');
  responseBody.append('attendee_names', 'Pam');

  const response = await request(`${baseUrl}/admin/participants/${participant.id}/response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: responseBody,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/participants?eventId=${event.id}#participant-${participant.id}`);
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment, attendee_names
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, event.id),
    {
      status: 'yes',
      comment: 'Pam called mom.',
      attendee_names: '["Pam"]'
    }
  );
});

test('admin can clear a participant RSVP back to no response', async () => {
  const participant = insertParticipant();
  const event = insertEvent({
    title: 'Resettable RSVP Night',
    event_date: '2999-04-15'
  });
  insertResponse(participant.id, event.id, {
    status: 'maybe',
    comment: 'Needs to check a ride.',
    change_count: 2
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const response = await request(`${baseUrl}/admin/participants/${participant.id}/response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      _csrf: csrfToken,
      selected_event_id: String(event.id),
      status: ''
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/participants?eventId=${event.id}#participant-${participant.id}`);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE participant_id = ? AND event_id = ?')
      .get(participant.id, event.id).count,
    0
  );
});

test('admin RSVP override shows a validation error when no valid attendee is selected for a yes response', async () => {
  const participant = insertParticipant({
    name: 'Pam and Charlie',
    email: 'pam.charlie@example.com',
    rsvp_token: 'pam-charlie-token',
    party_members: JSON.stringify(['Pam', 'Charlie'])
  });
  const event = insertEvent({
    title: 'Validation Night',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const responseBody = new URLSearchParams();
  responseBody.set('_csrf', csrfToken);
  responseBody.set('selected_event_id', String(event.id));
  responseBody.set('status', 'yes');
  responseBody.append('attendee_names', 'Someone Else');

  const response = await request(`${baseUrl}/admin/participants/${participant.id}/response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: responseBody,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/participants?eventId=${event.id}#participant-${participant.id}`);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE participant_id = ? AND event_id = ?')
      .get(participant.id, event.id).count,
    0
  );

  const redirectedResponse = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, {
    headers: { cookie }
  });
  const redirectedBody = await redirectedResponse.text();

  assert.equal(redirectedResponse.status, 200);
  assert.match(redirectedBody, /Choose who is coming before saving this RSVP\./);
});

test('Dashboard View attendees and Add a player links preserve the later selected event (UX-04)', async () => {
  insertParticipant();
  const earlier = insertEvent({ title: 'Earlier Euchre Night', event_date: '2999-04-15' });
  const later = insertEvent({ title: 'Later Euchre Night', event_date: '2999-05-15' });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${later.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, new RegExp(`href="/admin/participants\\?eventId=${later.id}"[^>]*>View attendees / record reply</a>`));
  assert.match(
    body,
    /href="\/admin\/roster#add-member"[^>]*>Add a player<\/a>/
  );
  assert.doesNotMatch(body, /href="\/admin\/participants"/);
  assert.doesNotMatch(body, /href="\/admin\/participants#add-member"/);
  assert.doesNotMatch(body, new RegExp(`href="/admin/participants\\?eventId=${earlier.id}`));
});

test('admin nav renders three primary tabs plus a More menu and marks More active on locations', async () => {
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /<a href="\/admin\/dashboard" class="admin-nav-brand">Dunedin Euchre<\/a>/);
  assert.match(body, /href="\/admin\/dashboard" class="nav-link nav-active">Next Game<\/a>/);
  assert.match(body, /href="\/admin\/events" class="nav-link">Schedule<\/a>/);
  assert.match(body, /href="\/admin\/roster" class="nav-link">Roster<\/a>/);
  assert.match(body, /<button type="button" class="nav-link nav-more-toggle" aria-expanded="false" aria-controls="admin-nav-more-menu" data-nav-menu-toggle>More<\/button>/);
  assert.match(body, /<div id="admin-nav-more-menu" class="admin-nav-menu" hidden data-nav-menu>/);
  assert.match(body, /href="\/admin\/locations" class="admin-nav-menu-link">Locations<\/a>/);
  assert.match(body, /href="\/admin\/notifications" class="admin-nav-menu-link">Email wording &amp; tests<\/a>/);
  assert.match(body, /href="\/admin\/stats" class="admin-nav-menu-link">Stats<\/a>/);
  assert.match(body, /href="\/admin\/testing" class="admin-nav-menu-link">Practice \/ Testing<\/a>/);
  assert.match(body, /<div class="admin-nav-menu-divider" role="separator"><\/div>/);
  assert.match(body, /href="\/admin\/logout" class="admin-nav-menu-link nav-menu-logout">Sign out<\/a>/);

  const locationsResponse = await request(`${baseUrl}/admin/locations`, {
    headers: { cookie }
  });
  const locationsBody = await locationsResponse.text();

  assert.equal(locationsResponse.status, 200);
  assert.match(locationsBody, /class="nav-link nav-more-toggle nav-active"/);
  assert.match(locationsBody, /href="\/admin\/locations" class="admin-nav-menu-link nav-menu-active">Locations<\/a>/);
  assert.match(locationsBody, /href="\/admin\/roster" class="nav-link">Roster<\/a>/);

  const participantsResponse = await request(`${baseUrl}/admin/participants`, {
    headers: { cookie }
  });
  const participantsBody = await participantsResponse.text();
  assert.match(participantsBody, /href="\/admin\/dashboard" class="nav-link nav-active">Next Game<\/a>/);
  assert.match(participantsBody, /href="\/admin\/roster" class="nav-link">Roster<\/a>/);

  const rosterResponse = await request(`${baseUrl}/admin/roster`, {
    headers: { cookie }
  });
  const rosterBody = await rosterResponse.text();
  assert.equal(rosterResponse.status, 200);
  assert.match(rosterBody, /href="\/admin\/roster" class="nav-link nav-active">Roster<\/a>/);
  assert.match(rosterBody, /href="\/admin\/dashboard" class="nav-link">Next Game<\/a>/);
});

test('Event Attendees page for a later event shows that event only, with no global roster controls (UX-04)', async () => {
  insertParticipant();
  const earlier = insertEvent({ title: 'Earlier Euchre Night', event_date: '2999-04-15' });
  const later = insertEvent({ title: 'Later Euchre Night', event_date: '2999-05-15' });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/participants?eventId=${later.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Viewing RSVPs & links for:/);
  assert.match(body, /Later Euchre Night/);
  assert.match(body, new RegExp(`Edit RSVP for ${later.event_date}`));
  assert.match(body, new RegExp(`value="${later.id}"[^>]*selected`));
  assert.doesNotMatch(body, new RegExp(`value="${earlier.id}"[^>]*selected`));
  assert.match(body, /This event only/);
  assert.match(body, /Updates here apply to this event only\. Need to add, edit, or remove a player from all games\?/);
  assert.match(body, /<a href="\/admin\/roster">Manage Global Roster<\/a>/);
  assert.doesNotMatch(body, /All events \(shared directory\)/);
  assert.match(
    body,
    new RegExp(`href="/admin/dashboard\\?eventId=${later.id}"[^>]*>Back to Dashboard`)
  );
  assert.doesNotMatch(body, /Add Participant/);
  assert.doesNotMatch(body, /id="add-member"/);
  assert.doesNotMatch(body, /Edit member \(all events\)/);
  assert.doesNotMatch(body, /Remove \(all events\)/);
  assert.doesNotMatch(body, /Delete permanently \(all events\)/);
  assert.doesNotMatch(body, /permanent-delete/);
  assert.doesNotMatch(body, /More actions for/);
  assert.doesNotMatch(body, /id="edit-modal"/);
  assert.doesNotMatch(body, /data-confirm="Permanently delete Alice Example/);
  assert.match(body, /Save RSVP for this event/);
  assert.match(body, /This override applies to this event only/);
  assert.match(body, new RegExp(`/admin/event/${later.id}/preview\\?participantId=`));
  const eventIdInputs = body.match(new RegExp(`name="event_id" value="${later.id}"`, 'g')) || [];
  assert.ok(eventIdInputs.length >= 1, `expected event_id hidden inputs on participant forms, saw ${eventIdInputs.length}`);
});

test('Saving an RSVP override for the later event only changes that event and redirects back to it (UX-04)', async () => {
  const participant = insertParticipant({
    name: 'Pam and Charlie',
    email: 'pam.charlie@example.com',
    rsvp_token: 'pam-charlie-token',
    party_members: JSON.stringify(['Pam', 'Charlie'])
  });
  const earlier = insertEvent({ title: 'Earlier Euchre Night', event_date: '2999-04-15' });
  const later = insertEvent({ title: 'Later Euchre Night', event_date: '2999-05-15' });
  insertResponse(participant.id, earlier.id, {
    status: 'no',
    comment: 'Earlier only note.',
    attendee_names: null
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/participants?eventId=${later.id}`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const responseBody = new URLSearchParams();
  responseBody.set('_csrf', csrfToken);
  responseBody.set('event_id', String(later.id));
  responseBody.set('status', 'yes');
  responseBody.set('comment', 'Later call-in.');
  responseBody.append('attendee_names', 'Pam');

  const response = await request(`${baseUrl}/admin/participants/${participant.id}/response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: responseBody,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get('location'),
    `/admin/participants?eventId=${later.id}#participant-${participant.id}`
  );
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment, attendee_names
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, later.id),
    {
      status: 'yes',
      comment: 'Later call-in.',
      attendee_names: '["Pam"]'
    }
  );
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, earlier.id),
    { status: 'no', comment: 'Earlier only note.' }
  );

  const invalidBody = new URLSearchParams();
  invalidBody.set('_csrf', csrfToken);
  invalidBody.set('event_id', String(later.id));
  invalidBody.set('status', 'yes');
  invalidBody.append('attendee_names', 'Someone Else');

  const invalidResponse = await request(`${baseUrl}/admin/participants/${participant.id}/response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: invalidBody,
    redirect: 'manual'
  });

  assert.equal(invalidResponse.status, 302);
  assert.equal(
    invalidResponse.headers.get('location'),
    `/admin/participants?eventId=${later.id}#participant-${participant.id}`
  );
  assert.equal(
    db.prepare(`
      SELECT comment FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, later.id).comment,
    'Later call-in.'
  );
});

test('Adding and updating a participant while viewing the later event keeps eventId on redirect (UX-04)', async () => {
  const existing = insertParticipant({
    name: 'Existing Person',
    email: 'existing@example.com',
    rsvp_token: 'existing-token'
  });
  insertParticipant({
    name: 'Clash Person',
    email: 'clash@example.com',
    rsvp_token: 'clash-token'
  });
  insertEvent({ title: 'Earlier Euchre Night', event_date: '2999-04-15' });
  const later = insertEvent({ title: 'Later Euchre Night', event_date: '2999-05-15' });
  const cookie = await signInAsAdmin();
  const expectedLocation = `/admin/participants?eventId=${later.id}`;

  const addResponse = await request(`${baseUrl}/admin/participants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({
      event_id: String(later.id),
      email: 'new.person@example.com',
      party_member_names: 'New Person'
    }),
    redirect: 'manual'
  });
  assert.equal(addResponse.status, 302);
  assert.equal(addResponse.headers.get('location'), expectedLocation);
  assert.ok(db.prepare('SELECT * FROM participants WHERE email = ?').get('new.person@example.com'));

  const invalidAddResponse = await request(`${baseUrl}/admin/participants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({
      event_id: String(later.id),
      email: '',
      party_member_names: ''
    }),
    redirect: 'manual'
  });
  assert.equal(invalidAddResponse.status, 302);
  assert.equal(invalidAddResponse.headers.get('location'), expectedLocation);

  const updateResponse = await request(`${baseUrl}/admin/participants/${existing.id}/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({
      event_id: String(later.id),
      email: 'renamed@example.com',
      party_member_names: 'Renamed Person'
    }),
    redirect: 'manual'
  });
  assert.equal(updateResponse.status, 302);
  assert.equal(updateResponse.headers.get('location'), expectedLocation);
  assert.equal(
    db.prepare('SELECT email FROM participants WHERE id = ?').get(existing.id).email,
    'renamed@example.com'
  );

  const conflictResponse = await request(`${baseUrl}/admin/participants/${existing.id}/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({
      event_id: String(later.id),
      email: 'clash@example.com',
      party_member_names: 'Renamed Person'
    }),
    redirect: 'manual'
  });
  assert.equal(conflictResponse.status, 302);
  assert.equal(conflictResponse.headers.get('location'), expectedLocation);
});

test('Deactivating, reactivating, and permanently deleting while viewing the later event keeps eventId on redirect (UX-04)', async () => {
  const participant = insertParticipant();
  const inactive = insertParticipant({
    name: 'Inactive Person',
    email: 'inactive.person@example.com',
    rsvp_token: 'inactive-person-token',
    active: 0
  });
  insertEvent({ title: 'Earlier Euchre Night', event_date: '2999-04-15' });
  const later = insertEvent({ title: 'Later Euchre Night', event_date: '2999-05-15' });
  const cookie = await signInAsAdmin();
  const expectedLocation = `/admin/participants?eventId=${later.id}`;

  const deleteResponse = await request(`${baseUrl}/admin/participants/${participant.id}/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ event_id: String(later.id) }),
    redirect: 'manual'
  });
  assert.equal(deleteResponse.status, 302);
  assert.equal(deleteResponse.headers.get('location'), expectedLocation);
  assert.equal(db.prepare('SELECT active FROM participants WHERE id = ?').get(participant.id).active, 0);

  const reactivateResponse = await request(`${baseUrl}/admin/participants/${participant.id}/reactivate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ event_id: String(later.id) }),
    redirect: 'manual'
  });
  assert.equal(reactivateResponse.status, 302);
  assert.equal(reactivateResponse.headers.get('location'), expectedLocation);
  assert.equal(db.prepare('SELECT active FROM participants WHERE id = ?').get(participant.id).active, 1);

  const permanentResponse = await request(`${baseUrl}/admin/participants/${inactive.id}/permanent-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ event_id: String(later.id) }),
    redirect: 'manual'
  });
  assert.equal(permanentResponse.status, 302);
  assert.equal(permanentResponse.headers.get('location'), expectedLocation);
  assert.equal(db.prepare('SELECT * FROM participants WHERE id = ?').get(inactive.id), undefined);
});

test('Global roster mutations with return_to=roster redirect to /admin/roster, while posts without it keep the participants redirect', async () => {
  const existing = insertParticipant({
    name: 'Existing Person',
    email: 'existing-roster@example.com',
    rsvp_token: 'existing-roster-token'
  });
  const inactive = insertParticipant({
    name: 'Inactive Roster Person',
    email: 'inactive-roster@example.com',
    rsvp_token: 'inactive-roster-token',
    active: 0
  });
  const later = insertEvent({ title: 'Later Euchre Night', event_date: '2999-05-15' });
  const cookie = await signInAsAdmin();

  async function postToRoster(url, params) {
    const response = await request(`${baseUrl}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams(params),
      redirect: 'manual'
    });
    assert.equal(response.status, 302, url);
    assert.equal(response.headers.get('location'), '/admin/roster', url);
    return response;
  }

  await postToRoster('/admin/participants', {
    return_to: 'roster',
    event_id: String(later.id),
    email: 'roster-added@example.com',
    party_member_names: 'Roster Added'
  });
  const added = db.prepare('SELECT * FROM participants WHERE email = ?').get('roster-added@example.com');
  assert.ok(added);

  await postToRoster(`/admin/participants/${existing.id}/update`, {
    return_to: 'roster',
    email: 'roster-updated@example.com',
    party_member_names: 'Roster Updated'
  });
  assert.equal(
    db.prepare('SELECT email FROM participants WHERE id = ?').get(existing.id).email,
    'roster-updated@example.com'
  );

  await postToRoster(`/admin/participants/${added.id}/delete`, { return_to: 'roster' });
  assert.equal(db.prepare('SELECT active FROM participants WHERE id = ?').get(added.id).active, 0);

  await postToRoster(`/admin/participants/${added.id}/reactivate`, { return_to: 'roster' });
  assert.equal(db.prepare('SELECT active FROM participants WHERE id = ?').get(added.id).active, 1);

  await postToRoster(`/admin/participants/${inactive.id}/permanent-delete`, { return_to: 'roster' });
  assert.equal(db.prepare('SELECT * FROM participants WHERE id = ?').get(inactive.id), undefined);

  const scopedResponse = await request(`${baseUrl}/admin/participants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({
      event_id: String(later.id),
      email: 'scoped-added@example.com',
      party_member_names: 'Scoped Added'
    }),
    redirect: 'manual'
  });
  assert.equal(scopedResponse.status, 302);
  assert.equal(scopedResponse.headers.get('location'), `/admin/participants?eventId=${later.id}`);
});

test('Participants page with an explicit invalid eventId does not silently fall back to another event (UX-04)', async () => {
  const earlier = insertEvent({ title: 'Earlier Euchre Night', event_date: '2999-04-15' });
  const cookie = await signInAsAdmin();

  for (const query of ['eventId=999999', 'eventId=abc']) {
    const response = await request(`${baseUrl}/admin/participants?${query}`, {
      headers: { cookie }
    });
    const body = await response.text();
    assert.equal(response.status, 404, query);
    assert.match(body, /Event not found\./);
    assert.doesNotMatch(body, /Viewing RSVPs/);
  }

  const validResponse = await request(`${baseUrl}/admin/participants?eventId=${earlier.id}`, {
    headers: { cookie }
  });
  assert.equal(validResponse.status, 200);
  assert.match(await validResponse.text(), /Viewing RSVPs & links for:/);
});

test('UX-04 scope changes introduce no inline handlers and keep confirm/modal wiring', () => {
  const participants = fs.readFileSync(path.join(__dirname, '../views/admin/participants.ejs'), 'utf8');
  const dashboard = fs.readFileSync(path.join(__dirname, '../views/admin/dashboard.ejs'), 'utf8');
  const roster = fs.readFileSync(path.join(__dirname, '../views/admin/roster.ejs'), 'utf8');

  for (const [label, source] of [['participants', participants], ['dashboard', dashboard], ['roster', roster]]) {
    assert.doesNotMatch(source, /\son[a-z]+\s*=/i, `${label} should not contain inline handlers`);
  }
  assert.doesNotMatch(participants, /data-confirm="Permanently delete/);
  assert.doesNotMatch(participants, /data-confirm="Reactivate/);
  assert.doesNotMatch(participants, /data-confirm="Remove \(deactivate\)/);
  assert.doesNotMatch(participants, /data-modal-backdrop="edit-modal"/);
  assert.match(participants, /data-modal-backdrop="response-modal"/);
  assert.doesNotMatch(participants, /data-close-modal="edit-modal"/);
  assert.match(participants, /data-close-modal="response-modal"/);
  assert.match(participants, /name="event_id"/);
  assert.match(participants, /preview\?participantId=/);
  assert.match(dashboard, /participants\?eventId=/);
  assert.match(dashboard, /roster#add-member/);
  assert.match(roster, /data-confirm="Permanently delete/);
  assert.match(roster, /data-confirm="Reactivate/);
  assert.match(roster, /data-confirm="Remove \(deactivate\)/);
  assert.match(roster, /data-modal-backdrop="edit-modal"/);
  assert.match(roster, /data-close-modal="edit-modal"/);
  assert.doesNotMatch(roster, /data-modal-backdrop="response-modal"/);
  assert.match(roster, /id="add-member"/);
  assert.match(roster, /id="edit-party-member-composer"/);
  assert.match(roster, /name="return_to" value="roster"/);
  assert.match(roster, /Adds a player or household to the global roster for every future event\./);
  assert.match(roster, /Global Roster/);
});

test('admin preview route renders the guest RSVP page in isolated preview mode', async () => {
  const participant = insertParticipant({
    name: 'Pam and Charlie',
    email: 'preview@example.com',
    rsvp_token: 'preview-token',
    party_members: JSON.stringify(['Pam', 'Charlie'])
  });
  const event = insertEvent({
    title: 'Preview Event',
    event_date: '2999-04-15',
    is_published: 1
  });
  insertResponse(participant.id, event.id, {
    status: 'yes',
    comment: 'Pam called in advance.',
    attendee_names: JSON.stringify(['Pam'])
  });
  const responseBefore = db.prepare(`
    SELECT status, comment, attendee_names, change_count
    FROM responses
    WHERE participant_id = ? AND event_id = ?
  `).get(participant.id, event.id);
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/preview?participantId=${participant.id}`, {
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('location'), null);
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  const body = await response.text();
  assert.match(body, /Preview only — changes here are not saved\./);
  assert.match(body, /data-preview-mode="true"/);
  assert.match(body, /const PREVIEW_MODE = true;/);
  assert.match(body, /const RSVP_POST_PATH = "";/);
  assert.ok(!body.includes(buildRsvpPath(participant, event)));
  assert.doesNotMatch(body, /RSVP_POST_PATH = "\/rsvp\//);
  assert.doesNotMatch(body, /action="\/rsvp\//);
  // Exact guest layout/state is mirrored for the organizer.
  assert.match(body, /Pam and Charlie/);
  assert.match(body, /Preview Event/);
  assert.match(body, /We&#39;ll both attend/);
  assert.match(body, /Pam will attend/);
  assert.match(body, /Charlie will attend/);
  assert.match(body, /Coming: Pam\. Not attending: Charlie\./);
  assert.match(body, /Pam called in advance\./);
  // Previewing must not modify the real RSVP.
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment, attendee_names, change_count
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, event.id),
    responseBefore
  );
});

test('admin preview route defaults to the first active participant when none is selected', async () => {
  const participant = insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  insertParticipant({
    name: 'Second Person',
    email: 'second@example.com',
    rsvp_token: 'second-token'
  });
  const event = insertEvent({
    title: 'Preview Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/preview`, {
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Preview only — changes here are not saved\./);
  assert.match(body, /Preview Person/);
  assert.match(body, /data-preview-mode="true"/);
  assert.ok(!body.includes(buildRsvpPath(participant, event)));
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE participant_id = ? AND event_id = ?')
      .get(participant.id, event.id).count,
    0
  );
});

test('admin preview route requires admin auth', async () => {
  const participant = insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  const event = insertEvent({
    title: 'Preview Event',
    event_date: '2999-04-15'
  });

  const response = await request(`${baseUrl}/admin/event/${event.id}/preview?participantId=${participant.id}`, {
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin');
});

test('guest RSVP save and admin RSVP override still work after previewing', async () => {
  const participant = insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  const event = insertEvent({
    title: 'Preview Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const previewResponse = await request(`${baseUrl}/admin/event/${event.id}/preview?participantId=${participant.id}`, {
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(previewResponse.status, 200);
  await previewResponse.text();
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE participant_id = ? AND event_id = ?')
      .get(participant.id, event.id).count,
    0
  );

  const guestResponse = await request(`${baseUrl}${buildRsvpPath(participant, event)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'yes', comment: 'Guest saved this.' })
  });
  assert.equal(guestResponse.status, 200);
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, event.id),
    { status: 'yes', comment: 'Guest saved this.' }
  );

  const pageResponse = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());
  const overrideBody = new URLSearchParams();
  overrideBody.set('_csrf', csrfToken);
  overrideBody.set('selected_event_id', String(event.id));
  overrideBody.set('status', 'maybe');
  overrideBody.set('comment', 'Admin override note.');

  const overrideResponse = await request(`${baseUrl}/admin/participants/${participant.id}/response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: overrideBody,
    redirect: 'manual'
  });

  assert.equal(overrideResponse.status, 302);
  assert.deepEqual(
    db.prepare(`
      SELECT status, comment
      FROM responses
      WHERE participant_id = ? AND event_id = ?
    `).get(participant.id, event.id),
    { status: 'maybe', comment: 'Admin override note.' }
  );
});

test('rsvp autosave script blocks every save in preview mode', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/rsvp.js'), 'utf8');

  assert.match(source, /data-preview-mode="true"/);
  assert.match(source, /isPreviewMode/);
  assert.match(source, /handlePreviewLocalSave/);
  assert.ok(source.indexOf('isPreviewMode') < source.indexOf('sameOriginFetch(rsvpPostUrl'));
});

test('invite preview page shows the invitee view with the final send action', async () => {
  const participant = insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  insertParticipant({
    name: 'Second Person',
    email: 'second@example.com',
    rsvp_token: 'second-token'
  });
  const event = insertEvent({
    title: 'Workflow Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/invite-preview?participantId=${participant.id}`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Invite Preview/);
  assert.match(body, /Confirm and send RSVP to 2 addresses \(2 people\)/);
  assert.match(body, /data-confirm="Send RSVP emails now to 2 email addresses representing 2 people\?"/);
  assert.match(body, /Queue Day-Before Reminder/);
  assert.match(body, /id="reminder" class="dashboard-note admin-anchor-section"/);
  assert.match(body, /9:00 AM EDT/);
  assert.match(body, /Invite Delivery/);
  assert.ok(body.includes(`src="/admin/event/${event.id}/preview?participantId=${participant.id}"`));
  assert.ok(!body.includes(`src="${buildRsvpPath(participant, event)}"`));
  assert.match(body, /Back to Edit Event/);
  assert.match(body, new RegExp(`/admin/event/${event.id}/edit`));
});

test('dashboard RSVP snapshot separates people counts from household address replies (UX-10 fixture)', async () => {
  const { event } = insertStage2Fixture();
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();

  // People-level boxes: Alice coming, Bob declined, nobody maybe, 3 no reply.
  assert.match(body, /1<\/span><span class="count-lbl">Coming<\/span>/);
  assert.match(body, /1<\/span><span class="count-lbl">Can't come<\/span>/);
  assert.match(body, /0<\/span><span class="count-lbl">Maybe<\/span>/);
  assert.match(body, /3<\/span><span class="count-lbl">No reply yet<\/span>/);

  // The split household is not summed as a bare "2 responded": people and
  // replied addresses are both named.
  assert.match(
    body,
    /1 coming, 1 declined, 0 maybe, 3 no reply — 5 people on today's active list \(4 addresses\)\. 2 people accounted for \(1 of 4 addresses replied\)\./
  );
  assert.match(body, /2 people accounted for \(1 of 4 addresses replied\)/);
  // formatPeopleSummary already includes the address-reply sentence; it must appear only once.
  assert.equal(body.split('people accounted for').length - 1, 1);
  assert.doesNotMatch(body, /\b2 responded\b/);
  assert.doesNotMatch(body, /invited players/);
  assert.match(body, /class="dashboard-summary-line"/);

  // The old dashboard roster preview card is gone; the summary above carries
  // the same active-list units in plain words.
  assert.doesNotMatch(body, /Open Full Roster/);
  assert.match(body, /Who's coming/);
  // The split household has replied, so Recent replies is rendered.
  assert.match(body, /Recent replies/);
  assert.match(body, /Alice and Bob/);
});

test('invite preview shows addresses and people in the send button and confirm text (UX-10 fixture)', async () => {
  const { household, event } = insertStage2Fixture();
  const cookie = await signInAsAdmin();

  const response = await request(
    `${baseUrl}/admin/event/${event.id}/invite-preview?participantId=${household.id}`,
    { headers: { cookie } }
  );

  assert.equal(response.status, 200);
  const body = await response.text();

  assert.match(body, /Confirm and send RSVP to 4 addresses \(5 people\)/);
  assert.match(body, /data-confirm="Send RSVP emails now to 4 email addresses representing 5 people\?"/);
  assert.match(body, /This send goes to <strong>4 email addresses representing 5 people<\/strong>/);
  assert.doesNotMatch(body, /Send RSVP emails now to all 4 active invitees/);
});

test('invite preview uses singular address and people labels', async () => {
  const household = insertParticipant({
    name: 'Alice and Bob',
    email: 'alice-bob@example.com',
    rsvp_token: 'alice-bob-token',
    party_members: JSON.stringify(['Alice', 'Bob'])
  });
  const householdEvent = insertEvent({
    title: 'Singular Household Event',
    event_date: '2999-04-15'
  });
  let cookie = await signInAsAdmin();

  let response = await request(
    `${baseUrl}/admin/event/${householdEvent.id}/invite-preview?participantId=${household.id}`,
    { headers: { cookie } }
  );

  assert.equal(response.status, 200);
  let body = await response.text();
  assert.match(body, /Confirm and send RSVP to 1 address \(2 people\)/);
  assert.match(body, /data-confirm="Send RSVP emails now to 1 email address representing 2 people\?"/);

  resetDatabase();
  const single = insertParticipant({
    name: 'Alice',
    email: 'alice@example.com',
    rsvp_token: 'alice-token'
  });
  const singleEvent = insertEvent({
    title: 'Singular Person Event',
    event_date: '2999-04-15'
  });
  cookie = await signInAsAdmin();

  response = await request(
    `${baseUrl}/admin/event/${singleEvent.id}/invite-preview?participantId=${single.id}`,
    { headers: { cookie } }
  );

  assert.equal(response.status, 200);
  body = await response.text();
  assert.match(body, /Confirm and send RSVP to 1 address \(1 person\)/);
  assert.match(body, /data-confirm="Send RSVP emails now to 1 email address representing 1 person\?"/);
});

test('invite delivery labels counts as addresses representing people (UX-10 fixture)', async () => {
  const { household, event } = insertStage2Fixture();
  mockInviteDeliveryStatus = participants => ({
    available: true,
    checkedAt: '2999-04-15T12:00:00.000Z',
    lastRefreshedAt: '2999-04-15T12:00:00.000Z',
    refreshFailed: false,
    summary: {
      delivered: 1,
      pending: 0,
      issue: 0,
      unknown: 0,
      missing: participants.length - 1
    },
    statuses: participants.map(participant => ({
      participant,
      sentAt: participant.id === household.id ? '2999-04-15T12:00:00.000Z' : null,
      emailId: participant.id === household.id ? 'email-household' : null,
      lastEvent: participant.id === household.id ? 'delivered' : null,
      group: participant.id === household.id ? 'delivered' : 'missing',
      label: participant.id === household.id ? 'Delivered' : 'Missing'
    })),
    error: null
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();

  assert.match(body, /1<\/span><span class="count-lbl">Delivered \(addresses\)/);
  assert.match(body, /3<\/span><span class="count-lbl">Not sent \(addresses\)/);
  assert.match(body, /active addresses show confirmed delivery — 4 addresses \(5 people\) in total\./);
  assert.match(body, /Each row below is one email address \(one household invite\), not necessarily one person\./);
  assert.match(body, /2 people on this address/);
  assert.match(body, /1 person on this address/);
});

test('participants and roster pages show active addresses and total people (UX-10 fixture)', async () => {
  const { event } = insertStage2Fixture();
  const cookie = await signInAsAdmin();

  const participantsResponse = await request(`${baseUrl}/admin/participants?eventId=${event.id}`, {
    headers: { cookie }
  });

  assert.equal(participantsResponse.status, 200);
  const participantsBody = await participantsResponse.text();
  assert.match(participantsBody, /\(4 active addresses · 5 people\)/);
  assert.match(participantsBody, /2 people on this address/);
  assert.match(participantsBody, /1 person on this address/);

  const rosterResponse = await request(`${baseUrl}/admin/roster`, {
    headers: { cookie }
  });

  assert.equal(rosterResponse.status, 200);
  const rosterBody = await rosterResponse.text();
  assert.match(rosterBody, /\(4 active addresses · 5 people\)/);
  assert.match(rosterBody, /participant-people-badge">2 people<\/span>/);
  assert.match(rosterBody, /2 people on this address/);
});

test('admin can queue the default day-before reminder for invite recipients', async () => {
  const participant = insertParticipant({
    name: 'Reminder Person',
    email: 'reminder@example.com',
    rsvp_token: 'reminder-token'
  });
  const event = insertEvent({
    title: 'Workflow Event',
    event_date: '2999-04-25'
  });
  mockInviteDeliveryStatus = async participants => ({
    available: true,
    checkedAt: '2999-04-22T12:00:00.000Z',
    lastRefreshedAt: '2999-04-22T12:00:00.000Z',
    refreshFailed: false,
    summary: {
      delivered: participants.length,
      pending: 0,
      issue: 0,
      unknown: 0,
      missing: 0
    },
    statuses: participants.map(entry => ({
      participant: entry,
      sentAt: '2999-04-22T12:00:00.000Z',
      emailId: `invite-${entry.id}`,
      lastEvent: 'delivered',
      group: 'delivered',
      label: 'Delivered'
    })),
    error: null
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/schedule-reminder`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/invite-preview`);

  const reminders = db.prepare(`
    SELECT event_id, participant_id, kind, send_at, subject, status
    FROM scheduled_reminders
    ORDER BY id ASC
  `).all();

  assert.deepEqual(reminders, [{
    event_id: event.id,
    participant_id: participant.id,
    kind: 'day_before_9am_pacific',
    send_at: '2999-04-24T13:00:00.000Z',
    subject: 'Reminder and Last Call for Workflow Event',
    status: 'pending'
  }]);
});

test('dashboard renders the plain-English 2-step checklist for the selected game', async () => {
  insertParticipant();
  const event = insertEvent({
    title: 'Dunedin Euchre Night',
    event_date: '2027-01-23',
    is_published: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Saturday, January 23, 2027/);
  assert.match(body, /Dunedin Euchre Night/);
  assert.match(body, /<label for="dashboard-event-select" class="sr-only">Switch month<\/label>/);
  assert.match(body, /<select id="dashboard-event-select" name="eventId" class="form-input dashboard-switch-select" data-auto-submit>/);
  assert.match(body, /<noscript><button type="submit" class="btn-secondary btn-sm">Load<\/button><\/noscript>/);
  assert.match(body, /Sat, Jan 23, 2027 · Dunedin Euchre Night/);
  assert.doesNotMatch(body, /class="btn-secondary dashboard-selector-btn">Load<\/a>/);
  assert.doesNotMatch(body, /dashboard-selector-btn/);
  assert.match(body, /href="\/admin\/event\/\d+\/edit" class="btn-secondary dashboard-edit-btn">Edit game<\/a>/);
  assert.match(body, /class="card admin-card dashboard-single-card"/);
  assert.doesNotMatch(body, /dashboard-hero-card|dashboard-checklist-card|dashboard-rsvp-card/);
  assert.doesNotMatch(body, /dashboard-kicker|Selected game/);
  assert.match(body, /class="dashboard-meta-line"/);
  assert.match(body, /6 PM – 9 PM · Dunedin Community Center/);

  assert.match(body, /Your 2 steps for this game/);
  assert.doesNotMatch(body, /Your 3 steps for this game/);
  assert.match(body, /<h1 class="dashboard-hero-date">Saturday, January 23, 2027<\/h1>/);
  assert.doesNotMatch(body, /Publish the game page/);
  assert.doesNotMatch(body, />Publish game page</);
  assert.doesNotMatch(body, new RegExp(`<form method="POST" action="/admin/event/${event.id}/publish">`));
  assert.doesNotMatch(body, />View game page</);

  assert.match(body, /dashboard-step-badge">1</);
  assert.match(body, /Send invitations/);
  assert.match(body, /1 household · 1 person\. Sending automatically makes the game page live\./);
  assert.match(body, new RegExp(`href="/admin/event/${event.id}/invite-preview" class="btn-primary dashboard-step-btn">Preview &amp; send invites</a>`));

  assert.match(body, /dashboard-step-badge">2</);
  assert.doesNotMatch(body, /dashboard-step-badge">3</);
  assert.match(body, /Day-before reminder/);
  assert.match(body, /Available after you send invitations\./);
  assert.doesNotMatch(body, />Queue reminder</);

  assert.match(body, /Who's coming/);
  assert.match(body, /<span class="count-lbl">Coming<\/span>/);
  assert.match(body, /<span class="count-lbl">Maybe<\/span>/);
  assert.match(body, /<span class="count-lbl">Can't come<\/span>/);
  assert.match(body, /<span class="count-lbl">No reply yet<\/span>/);
  assert.match(body, new RegExp(`href="/admin/participants\\?eventId=${event.id}"[^>]*>View attendees / record reply</a>`));
  assert.match(body, /href="\/admin\/roster#add-member"[^>]*>Add a player<\/a>/);
  // With no replies yet the Recent replies section is not rendered at all.
  assert.doesNotMatch(body, /Recent replies/);
  assert.doesNotMatch(body, /No replies yet\./);
  assert.match(body, /href="\/admin\/events" class="btn-secondary">Full schedule<\/a>/);
  assert.match(body, /href="\/admin\/roster" class="btn-secondary">Manage roster<\/a>/);

  assert.doesNotMatch(body, /Quick Actions/);
  assert.doesNotMatch(body, /Upcoming Schedule/);
  assert.doesNotMatch(body, /Open Testing/);
  assert.doesNotMatch(body, /Delete event/);
  assert.doesNotMatch(body, /Active slug/);
  assert.doesNotMatch(body, /Older event page URLs/);
});

test('POST /admin/event/:id/publish publishes a real event without sending email and redirects test events to testing', async () => {
  const event = insertEvent({
    title: 'Publish Me Event',
    event_date: '2999-04-15',
    is_published: 0
  });
  const testEvent = insertEvent({
    title: '[TEST] Publish Redirect Event',
    event_date: '2999-04-16',
    is_published: 0
  });
  const cookie = await signInAsAdmin();
  const publishUrl = `${baseUrl}/admin/event/${event.id}/publish`;

  const anonymous = await request(publishUrl, {
    method: 'POST',
    redirect: 'manual'
  });
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), '/admin');
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 0);

  const missingCsrf = await nativeFetch(publishUrl, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 0);

  const missing = await request(`${baseUrl}/admin/event/999999/publish`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(missing.status, 404);

  const response = await request(publishUrl, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/dashboard?eventId=${event.id}`);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 1);

  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const dashboardBody = await dashboardResponse.text();
  assert.match(dashboardBody, /Game page published\. Invited guests who opened their personal RSVP link can now view it\. No emails were sent\./);
  assert.match(dashboardBody, new RegExp(`href="/event/${event.id}"[^>]*>View game page</a>`));
  assert.doesNotMatch(dashboardBody, /Publish the game page/);
  assert.doesNotMatch(dashboardBody, />Publish game page</);
  assert.doesNotMatch(dashboardBody, />View page</);

  const testResponse = await request(`${baseUrl}/admin/event/${testEvent.id}/publish`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(testResponse.status, 302);
  assert.equal(testResponse.headers.get('location'), `/admin/testing?eventId=${testEvent.id}`);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(testEvent.id).is_published, 0);
});

test('draft event stays draft when POST /admin/event/:id/notify fails for everyone', async () => {
  insertParticipant({
    name: 'Notify Failed Person',
    email: 'notify-failed@example.com',
    rsvp_token: 'notify-failed-token'
  });
  const event = insertEvent({
    title: 'Notify Failed Event',
    event_date: '2999-04-15',
    is_published: 0
  });
  inviteSendOutcomes.set('notify-failed@example.com', 'failed');
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/notify`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/dashboard?eventId=${event.id}`);
  assert.equal(sentRsvpInvites.length, 0);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 0);

  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await dashboardResponse.text();
  assert.doesNotMatch(body, /The game page is now live for invited guests\./);
});

test('draft event automatically publishes on POST /admin/event/:id/notify when an invite is accepted', async () => {
  insertParticipant({
    name: 'Notify Accepted Person',
    email: 'notify-accepted@example.com',
    rsvp_token: 'notify-accepted-token'
  });
  const event = insertEvent({
    title: 'Notify Accepted Event',
    event_date: '2999-04-15',
    is_published: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/notify`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/dashboard?eventId=${event.id}`);
  assert.equal(sentRsvpInvites.length, 1);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 1);

  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await dashboardResponse.text();
  assert.match(body, /Invites processed: 1 accepted by provider\. The game page is now live for invited guests\./);
});

test('draft event automatically publishes on POST /admin/event/:id/send-invite when accepted', async () => {
  const participant = insertParticipant({
    name: 'Single Auto Publish Person',
    email: 'single-auto-publish@example.com',
    rsvp_token: 'single-auto-publish-token'
  });
  const event = insertEvent({
    title: 'Single Auto Publish Event',
    event_date: '2999-04-15',
    is_published: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/send-invite`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({ participant_id: String(participant.id) }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/invite-status`);
  assert.equal(sentRsvpInvites.length, 1);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 1);

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
    headers: { cookie }
  });
  const body = await pageResponse.text();
  assert.match(body, /Invite accepted by provider for single-auto-publish@example\.com \(Single Auto Publish Person\)\. The game page is now live for invited guests\./);
});

test('draft event automatically publishes on POST /admin/event/:id/send-selected-invites when accepted', async () => {
  const participant = insertParticipant({
    name: 'Selected Auto Publish Person',
    email: 'selected-auto-publish@example.com',
    rsvp_token: 'selected-auto-publish-token'
  });
  const event = insertEvent({
    title: 'Selected Auto Publish Event',
    event_date: '2999-04-15',
    is_published: 0
  });
  const cookie = await signInAsAdmin();
  const form = new URLSearchParams();
  form.append('participant_ids', String(participant.id));

  const response = await request(`${baseUrl}/admin/event/${event.id}/send-selected-invites`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: form,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit#quick-invite`);
  assert.equal(sentRsvpInvites.length, 1);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 1);

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const body = await pageResponse.text();
  assert.match(body, /Invite accepted by provider for Selected Auto Publish Person\. The game page is now live for invited guests\./);
});

test('dashboard shows 2 steps without Publish game page and shows View game page once published', async () => {
  insertParticipant({
    name: 'Two Step Person',
    email: 'two-step@example.com',
    rsvp_token: 'two-step-token'
  });
  const event = insertEvent({
    title: 'Two Step Event',
    event_date: '2999-04-15',
    is_published: 0
  });
  const cookie = await signInAsAdmin();

  const draftResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const draftBody = await draftResponse.text();

  assert.equal(draftResponse.status, 200);
  assert.match(draftBody, /Your 2 steps for this game/);
  assert.doesNotMatch(draftBody, /Your 3 steps for this game/);
  assert.doesNotMatch(draftBody, /Publish the game page/);
  assert.doesNotMatch(draftBody, />Publish game page</);
  assert.doesNotMatch(draftBody, />View game page</);
  assert.match(draftBody, /dashboard-step-badge">1</);
  assert.match(draftBody, /Send invitations/);
  assert.match(draftBody, /1 household · 1 person\. Sending automatically makes the game page live\./);
  assert.match(draftBody, /dashboard-step-badge">2</);
  assert.doesNotMatch(draftBody, /dashboard-step-badge">3</);
  assert.match(draftBody, /Day-before reminder/);

  const previewResponse = await request(`${baseUrl}/admin/event/${event.id}/invite-preview`, {
    headers: { cookie }
  });
  const previewBody = await previewResponse.text();
  assert.match(previewBody, /Sending invites automatically publishes the game page for invited guests\./);

  const publishResponse = await request(`${baseUrl}/admin/event/${event.id}/publish`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(publishResponse.status, 302);
  assert.equal(db.prepare('SELECT is_published FROM events WHERE id = ?').get(event.id).is_published, 1);

  const publishedResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const publishedBody = await publishedResponse.text();

  assert.match(publishedBody, /Your 2 steps for this game/);
  assert.doesNotMatch(publishedBody, /Publish the game page/);
  assert.doesNotMatch(publishedBody, />Publish game page</);
  assert.match(publishedBody, new RegExp(`href="/event/${event.id}"[^>]*>View game page</a>`));
  assert.match(publishedBody, /Send invitations/);
  assert.match(publishedBody, /Day-before reminder/);

  const publishedPreviewResponse = await request(`${baseUrl}/admin/event/${event.id}/invite-preview`, {
    headers: { cookie }
  });
  const publishedPreviewBody = await publishedPreviewResponse.text();
  assert.doesNotMatch(publishedPreviewBody, /Sending invites automatically publishes the game page for invited guests\./);
});

test('POST /admin/event/:id/schedule-reminder with return_to=dashboard redirects back to the dashboard', async () => {
  const participant = insertParticipant({
    name: 'Dashboard Reminder Person',
    email: 'dashboard-reminder@example.com',
    rsvp_token: 'dashboard-reminder-token'
  });
  const event = insertEvent({
    title: 'Dashboard Reminder Event',
    event_date: '2999-04-25'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/schedule-reminder`, {
    method: 'POST',
    headers: {
      cookie,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ return_to: 'dashboard' }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/dashboard?eventId=${event.id}`);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM scheduled_reminders WHERE event_id = ? AND participant_id = ?').get(event.id, participant.id).count,
    1
  );

  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const dashboardBody = await dashboardResponse.text();
  assert.match(dashboardBody, /Reminder batch queued\./);
  assert.match(dashboardBody, new RegExp(`href="/admin/event/${event.id}/invite-preview#reminder"[^>]*>View details</a>`));
  assert.doesNotMatch(dashboardBody, />Queue reminder</);

  const pendingStep2Start = dashboardBody.indexOf('Day-before reminder');
  const pendingStep2 = dashboardBody.slice(
    dashboardBody.lastIndexOf('<li class="dashboard-step">', pendingStep2Start),
    dashboardBody.indexOf('</li>', pendingStep2Start)
  );
  assert.match(pendingStep2, /dashboard-step-badge-complete" aria-label="Done">✓</);
});

test('dashboard Step 1 uses truthful recorded wording and reveals Queue reminder after an invitation is recorded', async () => {
  const participant = insertParticipant({
    name: 'Recorded Invite Person',
    email: 'recorded-invite@example.com',
    rsvp_token: 'recorded-invite-token'
  });
  const event = insertEvent({
    title: 'Recorded Invite Event',
    event_date: '2999-04-25'
  });
  const attempt = createDeliveryAttempt({
    purpose: 'invitation',
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for Recorded Invite Event'
  });
  markDeliveryAccepted(attempt.deliveryKey, {
    providerMessageId: 'smtp-recorded-invite-1',
    sentAt: '2999-04-20T12:00:00.000Z'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Invitations recorded for 1 household\./);
  assert.doesNotMatch(body, /delivered to/i);
  assert.match(body, new RegExp(`href="/admin/event/${event.id}/invite-status"[^>]*>Check delivery</a>`));
  assert.match(body, new RegExp(`href="/admin/event/${event.id}/invite-preview"[^>]*>Preview / send again</a>`));
  assert.match(body, new RegExp(`<form method="POST" action="/admin/event/${event.id}/schedule-reminder">`));
  assert.match(body, /<input type="hidden" name="return_to" value="dashboard">/);
  assert.match(body, />Queue reminder</);
  assert.match(body, /Sends .+ to households with a sent invite\./);
});

test('dashboard Step 2 shows ! and Review reminder (not done) for a failed-only reminder', async () => {
  const participant = insertParticipant({
    name: 'Failed Reminder Person',
    email: 'failed-reminder@example.com',
    rsvp_token: 'failed-reminder-token'
  });
  const event = insertEvent({
    title: 'Failed Reminder Event',
    event_date: '2999-04-25'
  });
  db.prepare(`
    INSERT INTO scheduled_reminders (event_id, participant_id, kind, send_at, subject, status)
    VALUES (?, ?, 'day_before_9am_pacific', '2999-04-24T13:00:00.000Z', 'Reminder', 'failed')
  `).run(event.id, participant.id);
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  const step2Start = body.indexOf('Day-before reminder');
  const step2 = body.slice(
    body.lastIndexOf('<li class="dashboard-step">', step2Start),
    body.indexOf('</li>', step2Start)
  );
  assert.match(step2, /dashboard-step-badge-warning[^>]*>!</);
  assert.doesNotMatch(step2, /✓/);
  assert.match(step2, /Reminder batch needs attention\./);
  assert.match(step2, new RegExp(`href="/admin/event/${event.id}/invite-preview#reminder"[^>]*>Review reminder</a>`));
  assert.doesNotMatch(step2, />Queue reminder</);
});

test('dashboard Step 2 shows ! and Review reminder (not done) for a mixed sent + failed reminder', async () => {
  const sentParticipant = insertParticipant({
    name: 'Mixed Sent Reminder Person',
    email: 'mixed-sent-reminder@example.com',
    rsvp_token: 'mixed-sent-reminder-token'
  });
  const failedParticipant = insertParticipant({
    name: 'Mixed Failed Reminder Person',
    email: 'mixed-failed-reminder@example.com',
    rsvp_token: 'mixed-failed-reminder-token'
  });
  const event = insertEvent({
    title: 'Mixed Reminder Event',
    event_date: '2999-04-25'
  });
  const insertReminder = db.prepare(`
    INSERT INTO scheduled_reminders (event_id, participant_id, kind, send_at, subject, status)
    VALUES (?, ?, 'day_before_9am_pacific', '2999-04-24T13:00:00.000Z', 'Reminder', ?)
  `);
  insertReminder.run(event.id, sentParticipant.id, 'sent');
  insertReminder.run(event.id, failedParticipant.id, 'failed');
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  const step2Start = body.indexOf('Day-before reminder');
  const step2 = body.slice(
    body.lastIndexOf('<li class="dashboard-step">', step2Start),
    body.indexOf('</li>', step2Start)
  );
  assert.match(step2, /dashboard-step-badge-warning[^>]*>!/);
  assert.doesNotMatch(step2, /✓/);
  assert.match(step2, /Reminder batch needs attention\./);
  assert.match(step2, new RegExp(`href="/admin/event/${event.id}/invite-preview#reminder"[^>]*>Review reminder</a>`));
  assert.doesNotMatch(step2, />Queue reminder</);
  assert.doesNotMatch(step2, />View details</);
});

test('dashboard Step 2 does not show a checkmark for a canceled-only reminder', async () => {
  const participant = insertParticipant({
    name: 'Canceled Reminder Person',
    email: 'canceled-reminder@example.com',
    rsvp_token: 'canceled-reminder-token'
  });
  const event = insertEvent({
    title: 'Canceled Reminder Event',
    event_date: '2999-04-25'
  });
  const attempt = createDeliveryAttempt({
    purpose: 'invitation',
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for Canceled Reminder Event'
  });
  markDeliveryAccepted(attempt.deliveryKey, {
    providerMessageId: 'smtp-canceled-reminder-invite-1',
    sentAt: '2999-04-20T12:00:00.000Z'
  });
  db.prepare(`
    INSERT INTO scheduled_reminders (event_id, participant_id, kind, send_at, subject, status)
    VALUES (?, ?, 'day_before_9am_pacific', '2999-04-24T13:00:00.000Z', 'Reminder', 'canceled')
  `).run(event.id, participant.id);
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  const step2Start = body.indexOf('Day-before reminder');
  const step2 = body.slice(
    body.lastIndexOf('<li class="dashboard-step">', step2Start),
    body.indexOf('</li>', step2Start)
  );
  assert.match(step2, /dashboard-step-badge">2</);
  assert.doesNotMatch(step2, /✓/);
  assert.match(step2, />Queue reminder</);
  assert.doesNotMatch(step2, />View details</);
  assert.doesNotMatch(step2, />Review reminder</);
});

test('dashboard Step 2 shows a checkmark for a sent reminder', async () => {
  const participant = insertParticipant({
    name: 'Sent Reminder Person',
    email: 'sent-reminder@example.com',
    rsvp_token: 'sent-reminder-token'
  });
  const event = insertEvent({
    title: 'Sent Reminder Event',
    event_date: '2999-04-25'
  });
  db.prepare(`
    INSERT INTO scheduled_reminders (event_id, participant_id, kind, send_at, subject, status)
    VALUES (?, ?, 'day_before_9am_pacific', '2999-04-24T13:00:00.000Z', 'Reminder', 'sent')
  `).run(event.id, participant.id);
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  const step2Start = body.indexOf('Day-before reminder');
  const step2 = body.slice(
    body.lastIndexOf('<li class="dashboard-step">', step2Start),
    body.indexOf('</li>', step2Start)
  );
  assert.match(step2, /dashboard-step-badge-complete" aria-label="Done">✓</);
  assert.match(step2, /Reminder batch already sent\./);
  assert.match(step2, new RegExp(`href="/admin/event/${event.id}/invite-preview#reminder"[^>]*>View details</a>`));
  assert.doesNotMatch(step2, />Queue reminder</);
});

test('dashboard Step 2 hides Queue reminder when the reminder window has passed', async () => {
  const participant = insertParticipant({
    name: 'Past Reminder Person',
    email: 'past-reminder@example.com',
    rsvp_token: 'past-reminder-token'
  });
  const event = insertEvent({
    title: 'Past Reminder Event',
    event_date: '2020-01-15'
  });
  const attempt = createDeliveryAttempt({
    purpose: 'invitation',
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for Past Reminder Event'
  });
  markDeliveryAccepted(attempt.deliveryKey, {
    providerMessageId: 'smtp-past-reminder-invite-1',
    sentAt: '2020-01-10T12:00:00.000Z'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  const step2Start = body.indexOf('Day-before reminder');
  const step2 = body.slice(
    body.lastIndexOf('<li class="dashboard-step">', step2Start),
    body.indexOf('</li>', step2Start)
  );
  assert.match(step2, /dashboard-step-badge">2</);
  assert.doesNotMatch(step2, /✓/);
  assert.match(step2, /The reminder window for this game has passed\./);
  assert.doesNotMatch(step2, />Queue reminder</);
});

test('dashboard edit links point to the dedicated event editor', async () => {
  insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  const event = insertEvent({
    title: 'Workflow Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Edit game/);
  assert.match(body, new RegExp(`/admin/event/${event.id}/edit`));
  assert.match(body, /href="\/admin\/event\/\d+\/invite-preview"/);
  assert.match(body, />Preview &amp; send invites</);
  assert.doesNotMatch(body, />Publish game page</);
  assert.doesNotMatch(body, /Publish the game page/);
  assert.doesNotMatch(body, />View game page</);
  assert.doesNotMatch(body, /Confirm and send RSVP to 1 address/);
  assert.doesNotMatch(body, /Delete event/);
});

test('event edit page includes the invitee list and preview workflow actions', async () => {
  const participant = insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  const event = insertEvent({
    title: 'Workflow Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Edit Event/);
  assert.match(body, /People Invited To This Event/);
  assert.match(body, /Manage Invitees/);
  assert.match(body, /Quick Invite/);
  assert.match(body, /Add And Send Invite/);
  assert.match(body, /Send To 1-2 People/);
  assert.match(body, new RegExp(`/admin/participants\\?eventId=${event.id}`));
  assert.match(body, new RegExp(`/admin/event/${event.id}/quick-add-participant`));
  assert.match(body, new RegExp(`/admin/event/${event.id}/send-selected-invites`));
  assert.match(body, /name="next_action" value="preview"/);
  assert.match(body, new RegExp(`/admin/event/${event.id}/invite-preview`));
  assert.match(body, new RegExp(`/admin/event/${event.id}/invite-status`));
  assert.match(body, new RegExp(participant.email));
});

test('admin can add a participant from the event edit page and immediately send the invite', async () => {
  const event = insertEvent({
    title: 'Quick Invite Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const body = new URLSearchParams();
  body.set('_csrf', csrfToken);
  body.set('email', 'pam.charlie@example.com');
  body.append('party_member_names', 'Pam');
  body.append('party_member_names', 'Charlie');
  body.set('quick_invite_action', 'add-and-send');

  const response = await request(`${baseUrl}/admin/event/${event.id}/quick-add-participant`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit#quick-invite`);
  assert.deepEqual(
    db.prepare('SELECT name, email, party_members, active FROM participants WHERE email = ?')
      .get('pam.charlie@example.com'),
    {
      name: 'Pam and Charlie',
      email: 'pam.charlie@example.com',
      party_members: '["Pam","Charlie"]',
      active: 1
    }
  );
  assert.equal(sentRsvpInvites.length, 1);
  assert.deepEqual(
    {
      name: sentRsvpInvites[0].participant.name,
      email: sentRsvpInvites[0].participant.email,
      party_members: sentRsvpInvites[0].participant.party_members,
      eventId: sentRsvpInvites[0].event.id
    },
    {
      name: 'Pam and Charlie',
      email: 'pam.charlie@example.com',
      party_members: '["Pam","Charlie"]',
      eventId: event.id
    }
  );
});

test('admin can add a participant from the event edit page without sending an invite', async () => {
  const event = insertEvent({
    title: 'Quick Invite Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const body = new URLSearchParams();
  body.set('_csrf', csrfToken);
  body.set('email', 'new.invitee@example.com');
  body.append('party_member_names', 'New Invitee');
  body.set('quick_invite_action', 'add-only');

  const response = await request(`${baseUrl}/admin/event/${event.id}/quick-add-participant`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit#quick-invite`);
  assert.deepEqual(
    db.prepare('SELECT name, email, party_members, active FROM participants WHERE email = ?')
      .get('new.invitee@example.com'),
    {
      name: 'New Invitee',
      email: 'new.invitee@example.com',
      party_members: '["New Invitee"]',
      active: 1
    }
  );
  assert.equal(sentRsvpInvites.length, 0);
});

test('admin can send an existing event invite to two selected participants from the event edit page', async () => {
  const firstParticipant = insertParticipant({
    name: 'First Invitee',
    email: 'first.invitee@example.com',
    rsvp_token: 'first-invitee-token'
  });
  const secondParticipant = insertParticipant({
    name: 'Second Invitee',
    email: 'second.invitee@example.com',
    rsvp_token: 'second-invitee-token'
  });
  insertParticipant({
    name: 'Third Invitee',
    email: 'third.invitee@example.com',
    rsvp_token: 'third-invitee-token'
  });
  const event = insertEvent({
    title: 'Quick Send Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const body = new URLSearchParams();
  body.set('_csrf', csrfToken);
  body.append('participant_ids', String(firstParticipant.id));
  body.append('participant_ids', String(secondParticipant.id));

  const response = await request(`${baseUrl}/admin/event/${event.id}/send-selected-invites`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit#quick-invite`);
  assert.equal(sentRsvpInvites.length, 2);
  assert.deepEqual(
    sentRsvpInvites.map(entry => ({
      participantId: entry.participant.id,
      email: entry.participant.email,
      eventId: entry.event.id
    })),
    [
      {
        participantId: firstParticipant.id,
        email: 'first.invitee@example.com',
        eventId: event.id
      },
      {
        participantId: secondParticipant.id,
        email: 'second.invitee@example.com',
        eventId: event.id
      }
    ]
  );
});

test('event edit quick invite rejects more than two selected participants', async () => {
  const firstParticipant = insertParticipant({
    name: 'First Invitee',
    email: 'first.invitee@example.com',
    rsvp_token: 'first-invitee-token'
  });
  const secondParticipant = insertParticipant({
    name: 'Second Invitee',
    email: 'second.invitee@example.com',
    rsvp_token: 'second-invitee-token'
  });
  const thirdParticipant = insertParticipant({
    name: 'Third Invitee',
    email: 'third.invitee@example.com',
    rsvp_token: 'third-invitee-token'
  });
  const event = insertEvent({
    title: 'Quick Send Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const csrfToken = extractCsrfToken(await pageResponse.text());

  const body = new URLSearchParams();
  body.set('_csrf', csrfToken);
  body.append('participant_ids', String(firstParticipant.id));
  body.append('participant_ids', String(secondParticipant.id));
  body.append('participant_ids', String(thirdParticipant.id));

  const response = await request(`${baseUrl}/admin/event/${event.id}/send-selected-invites`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit#quick-invite`);
  assert.equal(sentRsvpInvites.length, 0);

  const redirectedResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const redirectedBody = await redirectedResponse.text();

  assert.equal(redirectedResponse.status, 200);
  assert.match(redirectedBody, /Choose no more than 2 active participants at a time\./);
});

test('legacy dashboard edit query redirects to the dedicated event editor', async () => {
  const event = insertEvent({
    title: 'Workflow Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}&edit=1`, {
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit`);
});

test('edit event preview action saves changes and redirects to invite preview', async () => {
  insertParticipant({
    name: 'Preview Person',
    email: 'preview@example.com',
    rsvp_token: 'preview-token'
  });
  const event = insertEvent({
    title: 'Original Event',
    event_date: '2999-04-15',
    location_name: 'Manatee Recreation Center'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Updated Event',
      public_slug: '',
      event_date: '2999-04-15',
      location_id: '',
      location_name: 'Manatee Recreation Center',
      location_address: '',
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Bring a snack.',
      next_action: 'preview'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/invite-preview`);

  const updatedEvent = db.prepare('SELECT title, arrival_notes FROM events WHERE id = ?').get(event.id);
  assert.deepEqual(updatedEvent, {
    title: 'Updated Event',
    arrival_notes: 'Bring a snack.'
  });
});

test('admin can send a single test invite without notifying the full roster', async () => {
  const participant = insertParticipant({
    name: 'Test Invite Person',
    email: 'real-roster@example.com',
    rsvp_token: 'test-invite-token'
  });
  const event = insertEvent({
    title: 'Test Invite Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/test-invite`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      participant_id: String(participant.id),
      test_email: 'me@example.com'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/dashboard?eventId=${event.id}`);
  assert.equal(sentRsvpInvites.length, 1);
  assert.deepEqual(
    {
      id: sentRsvpInvites[0].participant.id,
      name: sentRsvpInvites[0].participant.name,
      email: sentRsvpInvites[0].participant.email,
      eventId: sentRsvpInvites[0].event.id
    },
    {
      id: participant.id,
      name: participant.name,
      email: 'me@example.com',
      eventId: event.id
    }
  );
});

test('invite delivery page shows live status for each participant', async () => {
  const deliveredParticipant = insertParticipant({
    name: 'Delivered Person',
    email: 'delivered@example.com',
    rsvp_token: 'delivered-token'
  });
  const missingParticipant = insertParticipant({
    name: 'Missing Person',
    email: 'missing@example.com',
    rsvp_token: 'missing-token'
  });
  const event = insertEvent({
    title: 'Delivery Check Event',
    event_date: '2999-04-15'
  });
  mockInviteDeliveryStatus = participants => ({
    available: true,
    checkedAt: '2999-04-15T12:00:00.000Z',
    lastRefreshedAt: '2999-04-15T12:00:00.000Z',
    refreshFailed: false,
    summary: {
      delivered: 1,
      pending: 0,
      issue: 0,
      unknown: 0,
      missing: 1
    },
    statuses: participants.map(participant => ({
      participant,
      sentAt: participant.id === deliveredParticipant.id ? '2999-04-15T12:00:00.000Z' : null,
      emailId: participant.id === deliveredParticipant.id ? 'email-delivered' : null,
      lastEvent: participant.id === deliveredParticipant.id ? 'delivered' : null,
      group: participant.id === deliveredParticipant.id ? 'delivered' : 'missing',
      label: participant.id === deliveredParticipant.id ? 'Delivered' : 'Missing'
    })),
    error: null
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Invite Delivery/);
  assert.match(body, /Delivered Person/);
  assert.match(body, /Missing Person/);
  assert.match(body, /No action needed/);
  assert.match(body, /Send Now/);
  assert.match(body, /1<\/span><span class="count-lbl">Delivered/);
  assert.match(body, /0<\/span><span class="count-lbl">Awaiting confirmation/);
  assert.match(body, /0<\/span><span class="count-lbl">Unknown/);
  assert.match(body, /0<\/span><span class="count-lbl">Needs attention/);
  assert.match(body, /1<\/span><span class="count-lbl">Not sent/);
  assert.doesNotMatch(body, /In flight/);
  assert.match(body, /active addresses show confirmed delivery/);
});

test('invite delivery page warns on provider activity outage and keeps saved unknown rows without a blind resend', async () => {
  const participant = insertParticipant({
    name: 'Unknown Person',
    email: 'unknown-delivery@example.com',
    rsvp_token: 'unknown-delivery-token'
  });
  const event = insertEvent({
    title: 'Delivery Outage Event',
    event_date: '2999-04-15'
  });
  mockInviteDeliveryStatus = participants => ({
    available: true,
    checkedAt: '2999-04-15T12:00:00.000Z',
    lastRefreshedAt: null,
    refreshFailed: true,
    summary: {
      delivered: 0,
      pending: 0,
      issue: 0,
      unknown: 1,
      missing: 0
    },
    statuses: participants.map(entry => ({
      participant: entry,
      sentAt: entry.id === participant.id ? '2999-04-15T12:00:00.000Z' : null,
      emailId: null,
      lastEvent: 'ambiguous',
      group: 'unknown',
      label: 'Delivery Unknown'
    })),
    error: 'SMTP2GO activity unavailable <script>alert(1)</script>.'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Live provider activity could not be refreshed right now/);
  assert.match(body, /showing saved delivery records below/i);
  assert.match(body, /Activity check unavailable \(showing saved records\)/);
  assert.doesNotMatch(body, /Last checked:/);
  assert.match(body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(body, /<script>alert\(1\)<\/script>/);
  assert.match(body, /Unknown Person/);
  assert.match(body, /unknown-delivery@example\.com/);
  assert.match(body, /Delivery Unknown/);
  assert.match(body, /1<\/span><span class="count-lbl">Unknown/);
  assert.match(body, /Check provider activity before resending/);
  assert.doesNotMatch(body, /No action needed/);
  assert.doesNotMatch(body, /Send Now/);
});

test('invite delivery page shows awaiting confirmation guidance for pending rows', async () => {
  const pendingParticipant = insertParticipant({
    name: 'Pending Person',
    email: 'pending-delivery@example.com',
    rsvp_token: 'pending-delivery-token'
  });
  const deliveredParticipant = insertParticipant({
    name: 'Confirmed Person',
    email: 'confirmed-delivery@example.com',
    rsvp_token: 'confirmed-delivery-token'
  });
  const event = insertEvent({
    title: 'Pending Delivery Event',
    event_date: '2999-04-15'
  });
  mockInviteDeliveryStatus = participants => ({
    available: true,
    checkedAt: '2999-04-15T12:00:00.000Z',
    lastRefreshedAt: '2999-04-15T12:00:00.000Z',
    refreshFailed: false,
    summary: {
      delivered: 1,
      pending: 1,
      issue: 0,
      unknown: 0,
      missing: 0
    },
    statuses: participants.map(entry => ({
      participant: entry,
      sentAt: '2999-04-15T12:00:00.000Z',
      emailId: `email-${entry.id}`,
      lastEvent: entry.id === pendingParticipant.id ? 'accepted' : 'delivered',
      group: entry.id === pendingParticipant.id ? 'pending' : 'delivered',
      label: entry.id === pendingParticipant.id ? 'Accepted' : 'Delivered'
    })),
    error: null
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Awaiting delivery confirmation/);
  assert.match(body, /1<\/span><span class="count-lbl">Awaiting confirmation/);
  assert.doesNotMatch(body, /In flight/);
  assert.match(body, /active addresses show confirmed delivery/);
  assert.doesNotMatch(body, /Send Now/);
});

test('invite-status page refreshes live activity via the SMTP2GO API base, never the site baseUrl', async () => {
  const participant = insertParticipant({
    name: 'Live Activity Person',
    email: 'live-activity@example.com',
    rsvp_token: 'live-activity-token'
  });
  const event = insertEvent({
    title: 'Live Activity Event',
    event_date: '2999-04-15'
  });
  const attempt = createDeliveryAttempt({
    purpose: 'invitation',
    eventId: event.id,
    participantId: participant.id,
    recipientEmail: participant.email,
    subject: 'Dunedin Euchre – RSVP for Live Activity Event'
  });
  markDeliveryAccepted(attempt.deliveryKey, {
    providerMessageId: 'smtp-live-activity-1',
    sentAt: '2026-04-22T23:41:49.000Z'
  });

  // Delegate to the real service implementation (captured before the mock
  // above was installed) with whatever options the route passes through.
  mockInviteDeliveryStatus = (participants, evt, options) => (
    realGetEventInviteDeliveryStatus(participants, evt, options)
  );
  const cookie = await signInAsAdmin();

  const activityCalls = [];
  const previousApiKey = process.env.SMTP2GO_API_KEY;
  const previousApiBase = process.env.SMTP2GO_API_BASE_URL;
  const previousFetch = global.fetch;
  process.env.SMTP2GO_API_KEY = crypto.randomBytes(16).toString('hex');
  delete process.env.SMTP2GO_API_BASE_URL;
  global.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('/activity/search')) {
      activityCalls.push(target);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            events: [{
              email_id: 'smtp-live-activity-1',
              event: 'delivered',
              date: '2026-04-23T01:00:00.000Z',
              recipient: participant.email
            }],
            continue_token: null
          }
        })
      };
    }
    return nativeFetch(url, init);
  };

  try {
    const response = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
      headers: { cookie }
    });

    assert.equal(response.status, 200);
    const body = await response.text();
    assert.deepEqual(activityCalls, ['https://api.smtp2go.com/v3/activity/search']);
    assert.match(body, /Live Activity Person/);
    assert.match(body, /Delivered/);
    assert.match(body, /1<\/span><span class="count-lbl">Delivered/);
    assert.doesNotMatch(body, /Live provider activity could not be refreshed/);
  } finally {
    global.fetch = previousFetch;
    if (previousApiKey === undefined) delete process.env.SMTP2GO_API_KEY;
    else process.env.SMTP2GO_API_KEY = previousApiKey;
    if (previousApiBase === undefined) delete process.env.SMTP2GO_API_BASE_URL;
    else process.env.SMTP2GO_API_BASE_URL = previousApiBase;
  }
});

test('bulk notify receipt says accepted and distinguishes unknown from failed', async () => {
  insertParticipant({
    name: 'Accepted Person',
    email: 'bulk-accepted@example.com',
    rsvp_token: 'bulk-accepted-token'
  });
  insertParticipant({
    name: 'Unknown Person',
    email: 'bulk-unknown@example.com',
    rsvp_token: 'bulk-unknown-token'
  });
  insertParticipant({
    name: 'Failed Person',
    email: 'bulk-failed@example.com',
    rsvp_token: 'bulk-failed-token'
  });
  const event = insertEvent({
    title: 'Bulk Notify Event',
    event_date: '2999-04-15'
  });
  inviteSendOutcomes.set('bulk-unknown@example.com', 'ambiguous');
  inviteSendOutcomes.set('bulk-failed@example.com', 'failed');
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/notify`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/dashboard?eventId=${event.id}`);
  assert.equal(sentRsvpInvites.length, 1);

  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await dashboardResponse.text();
  assert.match(
    body,
    /Invites processed: 1 accepted by provider, 1 outcome unknown \(check Invite Delivery before resending\), 1 failed\./
  );
  assert.doesNotMatch(body, /delivered/);
});

test('single send-invite receipt distinguishes accepted, failed, and outcome unknown', async () => {
  const unknownParticipant = insertParticipant({
    name: 'Single Unknown',
    email: 'single-unknown@example.com',
    rsvp_token: 'single-unknown-token'
  });
  const failedParticipant = insertParticipant({
    name: 'Single Failed',
    email: 'single-failed@example.com',
    rsvp_token: 'single-failed-token'
  });
  const acceptedParticipant = insertParticipant({
    name: 'Single Accepted',
    email: 'single-accepted@example.com',
    rsvp_token: 'single-accepted-token'
  });
  const event = insertEvent({
    title: 'Single Send Event',
    event_date: '2999-04-15'
  });
  inviteSendOutcomes.set('single-unknown@example.com', 'ambiguous');
  inviteSendOutcomes.set('single-failed@example.com', 'failed');
  const cookie = await signInAsAdmin();

  async function sendAndReadFlash(participantId) {
    const sendResponse = await request(`${baseUrl}/admin/event/${event.id}/send-invite`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        cookie
      },
      body: new URLSearchParams({ participant_id: String(participantId) }),
      redirect: 'manual'
    });
    assert.equal(sendResponse.status, 302);
    assert.equal(sendResponse.headers.get('location'), `/admin/event/${event.id}/invite-status`);

    const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/invite-status`, {
      headers: { cookie }
    });
    return pageResponse.text();
  }

  let body = await sendAndReadFlash(acceptedParticipant.id);
  assert.match(body, /Invite accepted by provider for single-accepted@example\.com \(Single Accepted\)\./);
  assert.doesNotMatch(body, /Invite sent to single-accepted@example\.com/);

  body = await sendAndReadFlash(unknownParticipant.id);
  assert.match(body, /Invite outcome unknown for single-unknown@example\.com \(Single Unknown\) — check Invite Delivery before resending\./);

  body = await sendAndReadFlash(failedParticipant.id);
  assert.match(body, /Invite failed for single-failed@example\.com \(Single Failed\)/);
  assert.equal(sentRsvpInvites.length, 1);
});

test('quick send selected invites distinguishes accepted from outcome unknown', async () => {
  const acceptedParticipant = insertParticipant({
    name: 'Quick Accepted',
    email: 'quick-accepted@example.com',
    rsvp_token: 'quick-accepted-token'
  });
  const unknownParticipant = insertParticipant({
    name: 'Quick Unknown',
    email: 'quick-unknown@example.com',
    rsvp_token: 'quick-unknown-token'
  });
  const event = insertEvent({
    title: 'Quick Unknown Event',
    event_date: '2999-04-15'
  });
  inviteSendOutcomes.set('quick-unknown@example.com', 'ambiguous-blocked');
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/send-selected-invites`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: (() => {
      const form = new URLSearchParams();
      form.append('participant_ids', String(acceptedParticipant.id));
      form.append('participant_ids', String(unknownParticipant.id));
      return form;
    })(),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit#quick-invite`);
  assert.equal(sentRsvpInvites.length, 1);

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const body = await pageResponse.text();
  assert.match(body, /Invite accepted by provider for Quick Accepted\./);
  assert.match(body, /Outcome unknown for Quick Unknown — check Invite Delivery before resending\./);
  assert.doesNotMatch(body, /delivered/);
});

test('admin can send a single live invite from the invite delivery page', async () => {
  const participant = insertParticipant({
    name: 'Invitation Test Person',
    email: 'invitation-test@example.com',
    rsvp_token: 'invitation-test-token'
  });
  const event = insertEvent({
    title: 'Delivery Check Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/send-invite`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      participant_id: String(participant.id)
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/invite-status`);
  assert.equal(sentRsvpInvites.length, 1);
  assert.deepEqual(
    {
      id: sentRsvpInvites[0].participant.id,
      name: sentRsvpInvites[0].participant.name,
      email: sentRsvpInvites[0].participant.email,
      eventId: sentRsvpInvites[0].event.id
    },
    {
      id: participant.id,
      name: participant.name,
      email: participant.email,
      eventId: event.id
    }
  );
});

test('dashboard shows a calm empty state and simple nav when no event is selected', async () => {
  insertParticipant({
    name: 'Alice Invitee',
    email: 'alice.invitee@example.com',
    rsvp_token: 'alice-invitee-token'
  });
  insertParticipant({
    name: 'Bob Invitee',
    email: 'bob.invitee@example.com',
    rsvp_token: 'bob-invitee-token'
  });
  insertParticipant({
    name: 'Inactive Invitee',
    email: 'inactive.invitee@example.com',
    rsvp_token: 'inactive-invitee-token',
    active: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /No events scheduled yet\./);
  assert.match(body, /href="\/admin\/events\?year=\d+#bulk-schedule" class="btn-primary">Build \d+ schedule<\/a>/);
  assert.match(body, />\+ Add a single game<\/button>/);
  assert.match(body, /data-form-toggle="create-form" aria-controls="create-form"/);

  // The simple top navigation still reaches every admin area.
  assert.match(body, /href="\/admin\/dashboard" class="[^"]*">Next Game<\/a>/);
  assert.match(body, /href="\/admin\/events" class="[^"]*">Schedule<\/a>/);
  assert.match(body, /href="\/admin\/roster" class="[^"]*">Roster<\/a>/);
  assert.match(body, /data-nav-menu-toggle>More<\/button>/);
  assert.match(body, /href="\/admin\/locations"/);
  assert.match(body, /href="\/admin\/notifications"/);
  assert.match(body, /Email wording &amp; tests/);
  assert.match(body, /href="\/admin\/testing"/);
  assert.match(body, /Practice \/ Testing/);
  assert.match(body, /href="\/admin\/logout"[^>]*>Sign out<\/a>/);

  // The removed dashboard clutter stays gone, including the roster preview.
  assert.doesNotMatch(body, /Quick Actions/);
  assert.doesNotMatch(body, /Upcoming Schedule/);
  assert.doesNotMatch(body, /Open Testing/);
  assert.doesNotMatch(body, /id="roster"/);
  assert.doesNotMatch(body, /Alice Invitee/);
  assert.doesNotMatch(body, /alice\.invitee@example\.com/);
  assert.doesNotMatch(body, /Bob Invitee/);
  assert.doesNotMatch(body, /bob\.invitee@example\.com/);
  assert.doesNotMatch(body, /Inactive Invitee/);
  assert.doesNotMatch(body, /inactive\.invitee@example\.com/);
});

test('notifications page explains every email schedule and saves editable copy', async () => {
  const cookie = await signInAsAdmin();
  const pageResponse = await request(`${baseUrl}/admin/notifications`, {
    headers: { cookie }
  });
  const pageBody = await pageResponse.text();

  assert.equal(pageResponse.status, 200);
  assert.match(pageBody, /Email Notifications/);
  assert.match(pageBody, /Admin sign-in link/);
  assert.match(pageBody, /RSVP invitation/);
  assert.match(pageBody, /RSVP reminder/);
  assert.match(pageBody, /Event-day RSVP summary/);
  assert.match(pageBody, /admin@dunedin-euchre\.com/);
  assert.match(pageBody, /Do_Not_Reply@dunedin-euchre\.com/);
  assert.match(pageBody, /9:00 AM Eastern Time, the day before the event/);
  assert.match(pageBody, /4:00 PM Eastern Time, on the event day/);
  assert.match(pageBody, /summary@example\.com/);
  assert.match(pageBody, /\{\{eventTitle\}\}/);
  assert.equal((pageBody.match(/data-notification-edit-toggle/g) || []).length, 4);
  assert.equal((pageBody.match(/data-notification-test-action/g) || []).length, 4);
  assert.equal((pageBody.match(/Send Test Message/g) || []).length, 4);
  assert.ok(
    pageBody.indexOf('data-notification-test-action') < pageBody.indexOf('id="notification-editor-sign-in"'),
    'the test action should be visible outside the collapsed editor'
  );

  const customCopy = {
    notification_type: 'invite',
    no_reply_notice: 'Please call Pam with any questions.',
    invite_message: 'Please join us for {{eventTitle}} & bring your smile.'
  };
  const saveResponse = await request(`${baseUrl}/admin/notifications/copy`, {
    method: 'POST',
    headers: {
      cookie,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams(customCopy),
    redirect: 'manual'
  });

  assert.equal(saveResponse.status, 302);
  assert.equal(saveResponse.headers.get('location'), '/admin/notifications#notification-invite');

  const savedResponse = await request(`${baseUrl}/admin/notifications`, {
    headers: { cookie }
  });
  const savedBody = await savedResponse.text();
  assert.match(savedBody, /RSVP invitation wording updated/);
  assert.match(savedBody, /Please call Pam with any questions\./);
  assert.match(savedBody, /Please join us for \{\{eventTitle\}\} &amp; bring your smile\./);

  const savedSettings = db.prepare(`
    SELECT key, value
    FROM notification_settings
    ORDER BY key ASC
  `).all();
  assert.equal(savedSettings.length, 2);
  assert.equal(
    savedSettings.find(row => row.key === 'invite_message').value,
    customCopy.invite_message
  );

  const resetResponse = await request(`${baseUrl}/admin/notifications/reset-copy`, {
    method: 'POST',
    headers: {
      cookie,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ notification_type: 'invite' }),
    redirect: 'manual'
  });
  assert.equal(resetResponse.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM notification_settings').get().count, 0);
});

test('notification tests are sent on demand to configured admins only', async () => {
  const participant = insertParticipant({
    name: 'Alice Invitee',
    email: 'alice@example.com',
    rsvp_token: 'alice-notification-test-token'
  });
  const event = insertEvent({
    title: 'Notification Test Event',
    event_date: '2999-04-25',
    is_published: 1
  });
  insertResponse(participant.id, event.id, {
    status: 'yes',
    attendee_names: JSON.stringify(['Alice Invitee'])
  });
  const cookie = await signInAsAdmin();

  assert.equal(sentNotificationEmails.length, 0);
  const response = await request(`${baseUrl}/admin/notifications/invite/test`, {
    method: 'POST',
    headers: {
      cookie,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams(),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/notifications#notification-invite');
  assert.equal(sentNotificationEmails.length, 1);
  assert.deepEqual(sentNotificationEmails[0].to, [
    'admin@example.com',
    'second-admin@example.com'
  ]);
  assert.equal(sentNotificationEmails[0].from, 'Do_Not_Reply@dunedin-euchre.com');
  assert.match(sentNotificationEmails[0].subject, /^\[TEST\] Dunedin Euchre/);
  assert.match(sentNotificationEmails[0].html, /TEST MESSAGE/);
  assert.doesNotMatch(JSON.stringify(sentNotificationEmails[0].to), /alice@example\.com/);
});

test('dashboard can delete an event and return to the empty state', async () => {
  const participant = insertParticipant();
  const event = insertEvent({
    title: 'Temporary Test Event',
    public_slug: 'temporary-test-event',
    location_image: 'temporary-venue.png',
    map_image: 'temporary-map.png'
  });
  const venueImagePath = path.join(process.env.UPLOADS_DIR, event.location_image);
  const mapImagePath = path.join(process.env.UPLOADS_DIR, event.map_image);
  fs.writeFileSync(venueImagePath, 'temporary venue image');
  fs.writeFileSync(mapImagePath, 'temporary map image');
  insertResponse(participant.id, event.id, {
    status: 'yes',
    comment: 'I can make it.'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/delete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({}),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/dashboard');
  assert.equal(db.prepare('SELECT * FROM events WHERE id = ?').get(event.id), undefined);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE event_id = ?').get(event.id).count,
    0
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM event_public_slugs WHERE event_id = ?').get(event.id).count,
    0
  );
  assert.equal(fs.existsSync(venueImagePath), false);
  assert.equal(fs.existsSync(mapImagePath), false);

  const dashboardResponse = await request(`${baseUrl}/admin/dashboard`, {
    headers: { cookie }
  });
  const body = await dashboardResponse.text();

  assert.equal(dashboardResponse.status, 200);
  assert.match(body, /No events scheduled yet\./);
  assert.match(body, /\+ Add a single game/);
  assert.match(body, /class="btn-primary">Build \d+ schedule<\/a>/);
  assert.doesNotMatch(body, /Delete event/);
});

test('roster page shows the global invite list from the database', async () => {
  insertParticipant({
    name: 'Alice Invitee',
    email: 'alice.invitee@example.com',
    rsvp_token: 'alice-invitee-token'
  });
  insertParticipant({
    name: 'Bob Invitee',
    email: 'bob.invitee@example.com',
    rsvp_token: 'bob-invitee-token'
  });
  insertParticipant({
    name: 'Inactive Invitee',
    email: 'inactive.invitee@example.com',
    rsvp_token: 'inactive-invitee-token',
    active: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/roster`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Global Roster/);
  assert.match(body, /Adds a player or household to the global roster for every future event\./);
  assert.doesNotMatch(body, /Everyone currently signed up to receive RSVP invitations\./);
  assert.doesNotMatch(body, /Manage Roster/);
  assert.doesNotMatch(body, /Add Member To Roster/);
  assert.doesNotMatch(body, /href="\/admin\/participants#add-member"/);
  assert.match(body, /\(2 active addresses · 2 people\)/);
  assert.match(body, /Alice Invitee/);
  assert.match(body, /alice\.invitee@example\.com/);
  assert.match(body, /Bob Invitee/);
  assert.match(body, /bob\.invitee@example\.com/);
  assert.match(body, /Inactive Invitee/);
  assert.match(body, /inactive\.invitee@example\.com/);
  assert.match(body, /Removed/);
  assert.match(body, /Reactivate/);
  assert.doesNotMatch(body, /Viewing RSVPs & links for:/);
  assert.doesNotMatch(body, /Edit RSVP for/);
});

test('Event Attendees page has no add-member anchor, while Global Roster exposes it', async () => {
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/participants`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /id="add-member"/);
  assert.doesNotMatch(body, /Add Participant/);
  assert.doesNotMatch(body, /data-party-open="edit"/);
  assert.doesNotMatch(body, /id="edit-party-member-composer"/);
  assert.doesNotMatch(body, /placeholder="Person name"/);

  const rosterResponse = await request(`${baseUrl}/admin/roster`, {
    headers: { cookie }
  });

  assert.equal(rosterResponse.status, 200);
  const rosterBody = await rosterResponse.text();
  assert.match(rosterBody, /id="add-member"/);
  assert.match(rosterBody, /Add Player/);
  assert.match(rosterBody, /data-party-open="add"/);
  assert.match(rosterBody, /data-party-open="edit"/);
  assert.match(rosterBody, /id="edit-party-member-composer"/);
  assert.match(rosterBody, /placeholder="Person name"/);
});

test('testing workspace is available from admin and shows the end-to-end tools', async () => {
  const participant = insertParticipant({
    name: 'Testing Person',
    email: 'testing.person@example.com',
    rsvp_token: 'testing-person-token'
  });
  insertLocation({
    name: 'Testing Hall',
    address: '123 Main St\nDunedin, FL 34698'
  });
  insertEvent({
    title: 'Real Event Source',
    event_date: '2999-04-01',
    is_published: 1
  });
  const event = insertEvent({
    title: '[TEST] Testing Workspace Event',
    event_date: '2999-04-15',
    is_published: 1
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/testing?eventId=${event.id}&participantId=${participant.id}`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /class="nav-link nav-more-toggle nav-active"/);
  assert.match(body, /href="\/admin\/testing" class="admin-nav-menu-link nav-menu-active">Practice \/ Testing<\/a>/);
  assert.match(body, /Testing Workspace/);
  assert.match(body, /Create Standalone \[TEST\] Event/);
  assert.match(body, /Clone From Real Event/);
  assert.match(body, /Open Invitee Preview/);
  assert.match(body, /Send One Test Invite/);
  assert.match(body, /Reset Responses For This \[TEST\] Event/);
});

test('testing workspace defaults to Mike Buckingham when he is on the active roster', async () => {
  insertParticipant({
    name: 'Alice Example',
    email: 'alice@example.com',
    rsvp_token: 'alice-example-token'
  });
  const mike = insertParticipant({
    name: 'Mike Buckingham',
    email: 'mikebuckingham@gmail.com',
    rsvp_token: 'mike-buckingham-token'
  });
  insertLocation({
    name: 'Testing Hall',
    address: '123 Main St\nDunedin, FL 34698'
  });
  const event = insertEvent({
    title: '[TEST] Testing Workspace Event',
    event_date: '2999-04-15',
    is_published: 1
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/testing?eventId=${event.id}`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Selected participant[\s\S]*Mike Buckingham/);
  assert.match(
    body,
    new RegExp(`<option value="${mike.id}" selected>\\s*Mike Buckingham · mikebuckingham@gmail\\.com`)
  );
});

test('testing workspace can create a standalone test event without any real event records', async () => {
  const participant = insertParticipant({
    name: 'Standalone Creator',
    email: 'standalone.creator@example.com',
    rsvp_token: 'standalone-creator-token'
  });
  const location = insertLocation({
    name: 'Standalone Hall',
    address: '456 Sunset Ave\nDunedin, FL 34698'
  });
  const cookie = await signInAsAdmin();

  const pageResponse = await request(`${baseUrl}/admin/testing`, {
    headers: { cookie }
  });
  const pageBody = await pageResponse.text();

  assert.equal(pageResponse.status, 200);
  assert.match(pageBody, /Create Standalone \[TEST\] Event/);
  assert.match(pageBody, /This does <strong>not<\/strong> create a live event\./);
  assert.doesNotMatch(pageBody, /Create a regular event first/);

  const response = await request(`${baseUrl}/admin/testing/create-event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      location_id: String(location.id),
      participant_id: String(participant.id)
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const created = db.prepare(`
    SELECT title, public_slug, location_id, location_name, start_time, end_time, is_published, show_public_roster
    FROM events
    ORDER BY id DESC
    LIMIT 1
  `).get();

  assert.deepEqual(created, {
    title: '[TEST] Dunedin Euchre Night',
    public_slug: null,
    location_id: location.id,
    location_name: 'Standalone Hall',
    start_time: '18:00',
    end_time: '21:00',
    is_published: 1,
    show_public_roster: 1
  });
});

test('testing workspace can clone an event into a fresh test copy', async () => {
  const participant = insertParticipant({
    name: 'Clone Target',
    email: 'clone.target@example.com',
    rsvp_token: 'clone-target-token'
  });
  const sourceEvent = insertEvent({
    title: 'Spring Social',
    event_date: '2999-04-15',
    location_name: 'Harbor Hall',
    location_address: '123 Main St\nDunedin, FL 34698',
    start_time: '18:30',
    end_time: '21:30',
    arrival_notes: 'Use the side door.',
    notes: 'Use the side door.',
    is_published: 0,
    show_public_roster: 1
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/testing/create-event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      source_event_id: String(sourceEvent.id),
      participant_id: String(participant.id)
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const created = db.prepare(`
    SELECT title, public_slug, event_date, location_name, start_time, end_time, arrival_notes, is_published, show_public_roster
    FROM events
    WHERE id != ?
    ORDER BY id DESC
    LIMIT 1
  `).get(sourceEvent.id);

  assert.deepEqual(created, {
    title: '[TEST] Spring Social',
    public_slug: null,
    event_date: '2999-04-15',
    location_name: 'Harbor Hall',
    start_time: '18:30',
    end_time: '21:30',
    arrival_notes: 'Use the side door.',
    is_published: 1,
    show_public_roster: 1
  });

  const createdId = db.prepare(`
    SELECT id
    FROM events
    WHERE title = ?
    ORDER BY id DESC
    LIMIT 1
  `).get('[TEST] Spring Social').id;

  assert.equal(
    response.headers.get('location'),
    `/admin/testing?eventId=${createdId}&participantId=${participant.id}`
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE event_id = ?').get(createdId).count,
    0
  );
});

test('testing workspace can reset responses for a test event only', async () => {
  const participant = insertParticipant({
    name: 'Reset Person',
    email: 'reset.person@example.com',
    rsvp_token: 'reset-person-token'
  });
  const event = insertEvent({
    title: '[TEST] Resettable Event',
    event_date: '2999-04-15',
    is_published: 1
  });
  insertResponse(participant.id, event.id, {
    status: 'yes',
    attendee_names: '["Reset Person"]'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/testing/reset-event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      event_id: String(event.id),
      participant_id: String(participant.id)
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/testing?eventId=${event.id}&participantId=${participant.id}`);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM responses WHERE event_id = ?').get(event.id).count,
    0
  );
});

test('dashboard redirects test events back to the testing workspace', async () => {
  const event = insertEvent({
    title: '[TEST] Dashboard Redirect Event',
    event_date: '2999-04-15'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/testing?eventId=${event.id}`);
});

test('events schedule hides test events from the normal admin workflow', async () => {
  insertEvent({
    title: 'Real Schedule Event',
    event_date: '2026-04-25'
  });
  insertEvent({
    title: '[TEST] Hidden Test Event',
    event_date: '2026-04-25'
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/events`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /Real Schedule Event/);
  assert.doesNotMatch(body, /\[TEST\] Hidden Test Event/);
});

test('admin event create and update routes persist slug settings and keep old slug links working after removal', async () => {
  const cookie = await signInAsAdmin();

  const createResponse = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Summer Social',
      public_slug: ' Summer Social 2026 ',
      event_date: '2026-06-20',
      location_name: 'Legion Hall',
      location_address: '456 Sunset Ave',
      start_time: '18:30',
      end_time: '21:30',
      arrival_notes: 'Use the side door.',
      is_published: '1',
      show_public_roster: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(createResponse.status, 302);
  const created = db.prepare(`
    SELECT public_slug, show_public_roster
    FROM events
    WHERE title = ?
  `).get('Summer Social');

  assert.deepEqual(created, {
    public_slug: 'summer-social-2026',
    show_public_roster: 1
  });

  const eventId = db.prepare('SELECT id FROM events WHERE title = ?').get('Summer Social').id;
  const updateResponse = await request(`${baseUrl}/admin/event/${eventId}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Summer Social',
      public_slug: '',
      event_date: '2026-06-20',
      location_name: 'Legion Hall',
      location_address: '456 Sunset Ave',
      start_time: '18:30',
      end_time: '21:30',
      arrival_notes: 'Use the side door.',
      is_published: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(updateResponse.status, 302);
  const updated = db.prepare(`
    SELECT public_slug, show_public_roster
    FROM events
    WHERE id = ?
  `).get(eventId);

  assert.deepEqual(updated, {
    public_slug: null,
    show_public_roster: 0
  });

  const oldSlugResponse = await request(`${baseUrl}/e/summer-social-2026`, {
    headers: { cookie },
    redirect: 'manual'
  });
  const editResponse = await request(`${baseUrl}/admin/event/${eventId}/edit`, {
    headers: { cookie }
  });
  const editBody = await editResponse.text();
  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${eventId}`, {
    headers: { cookie }
  });
  const dashboardBody = await dashboardResponse.text();

  assert.equal(oldSlugResponse.status, 302);
  assert.equal(oldSlugResponse.headers.get('location'), `/event/${eventId}`);
  assert.equal(editResponse.status, 200);
  assert.match(editBody, /No active slug\. The event ID fallback URL is in use\./);
  assert.match(editBody, /Older Event URLs/);
  assert.match(editBody, /http:\/\/127\.0\.0\.1\/e\/summer-social-2026/);
  assert.equal(dashboardResponse.status, 200);
  assert.doesNotMatch(dashboardBody, /Active slug/);
  assert.doesNotMatch(dashboardBody, /Older event page URLs/);
});

test('changing a slug keeps older public slug links working via redirect', async () => {
  const cookie = await signInAsAdmin();
  const event = insertEvent({
    title: 'Slug Redirect Event',
    public_slug: 'spring-social',
    is_published: 1,
    show_public_roster: 1
  });

  const updateResponse = await request(`${baseUrl}/admin/event/${event.id}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: event.title,
      public_slug: 'summer-social',
      event_date: event.event_date,
      location_name: event.location_name,
      location_address: event.location_address || '',
      start_time: event.start_time,
      end_time: event.end_time,
      arrival_notes: event.arrival_notes || '',
      is_published: '1',
      show_public_roster: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(updateResponse.status, 302);

  const oldSlugResponse = await request(`${baseUrl}/e/spring-social`, {
    headers: { cookie },
    redirect: 'manual'
  });
  const currentSlugResponse = await request(`${baseUrl}/e/summer-social`, {
    headers: { cookie }
  });
  const editResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const editBody = await editResponse.text();
  const dashboardResponse = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const dashboardBody = await dashboardResponse.text();

  assert.equal(oldSlugResponse.status, 302);
  assert.equal(oldSlugResponse.headers.get('location'), '/e/summer-social');
  assert.equal(currentSlugResponse.status, 200);
  assert.equal(editResponse.status, 200);
  assert.match(editBody, /Active slug: <code>summer-social<\/code>/);
  assert.match(editBody, /http:\/\/127\.0\.0\.1\/e\/spring-social/);
  assert.doesNotMatch(editBody, /redirects to the current event page\./);
  assert.equal(dashboardResponse.status, 200);
  assert.doesNotMatch(dashboardBody, /Active slug/);
});

test('admin event routes reject duplicate public slugs, including older redirected ones', async () => {
  const existing = insertEvent({
    title: 'Existing Slug Event',
    public_slug: 'summer-social'
  });
  db.prepare(`
    INSERT INTO event_public_slugs (event_id, slug, is_current)
    VALUES (?, ?, 0)
  `).run(existing.id, 'spring-social');
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Conflicting Event',
      public_slug: 'Spring Social',
      event_date: '2026-07-20',
      location_name: 'Harbor Hall',
      start_time: '18:00',
      end_time: '21:00'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const eventCount = db.prepare('SELECT COUNT(*) AS count FROM events').get().count;
  assert.equal(eventCount, 1);
});

test('admin event slug handling transliterates unicode and rejects reserved route slugs', async () => {
  const cookie = await signInAsAdmin();

  const transliteratedResponse = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Cafe Social',
      public_slug: ' Café Social 2026 ',
      event_date: '2026-08-20',
      location_name: 'Harbor Hall',
      start_time: '18:00',
      end_time: '21:00'
    }),
    redirect: 'manual'
  });

  assert.equal(transliteratedResponse.status, 302);
  const transliterated = db.prepare(`
    SELECT public_slug
    FROM events
    WHERE title = ?
  `).get('Cafe Social');
  assert.deepEqual(transliterated, {
    public_slug: 'cafe-social-2026'
  });

  const reservedResponse = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Reserved Slug Event',
      public_slug: 'e',
      event_date: '2026-09-20',
      location_name: 'Harbor Hall',
      start_time: '18:00',
      end_time: '21:00'
    }),
    redirect: 'manual'
  });

  assert.equal(reservedResponse.status, 302);
  const rejectedCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM events
    WHERE title = ?
  `).get('Reserved Slug Event').count;
  assert.equal(rejectedCount, 0);
});

test('location manager saves reusable venues and gated event pages render the embedded map', async () => {
  const cookie = await signInAsAdmin();
  const createLocationResponse = await request(`${baseUrl}/admin/locations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      name: 'Harbor Hall',
      address: '123 Main St\nDunedin, FL 34698'
    }),
    redirect: 'manual'
  });

  assert.equal(createLocationResponse.status, 302);
  const location = db.prepare(`
    SELECT *
    FROM locations
    WHERE name = ?
  `).get('Harbor Hall');

  assert.equal(location.address, '123 Main St\nDunedin, FL 34698');
  assert.match(location.map_embed_url, /google\.com\/maps\?output=embed/);
  assert.match(location.map_link_url, /google\.com\/maps\/search/);

  const createEventResponse = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Harbor Hall Night',
      event_date: '2000-01-01',
      location_id: String(location.id),
      start_time: '18:00',
      end_time: '21:00',
      is_published: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(createEventResponse.status, 302);
  const event = db.prepare(`
    SELECT id, location_id, location_name, location_address, map_embed_url, map_link_url
    FROM events
    WHERE title = ?
  `).get('Harbor Hall Night');

  assert.deepEqual(event, {
    id: event.id,
    location_id: location.id,
    location_name: 'Harbor Hall',
    location_address: '123 Main St\nDunedin, FL 34698',
    map_embed_url: location.map_embed_url,
    map_link_url: location.map_link_url
  });

  const eventPageResponse = await request(`${baseUrl}/event/${event.id}`, {
    headers: { cookie }
  });
  const body = await eventPageResponse.text();

  assert.equal(eventPageResponse.status, 200);
  assert.match(body, /Harbor Hall/);
  assert.match(body, /123 Main St/);
  assert.match(body, /Dunedin, FL 34698/);
  assert.match(body, /google\.com\/maps\?output=embed/);
  assert.match(body, /Open map/);
});

test('location manager page lists saved locations before the create form and keeps the form collapsed when venues exist', async () => {
  const cookie = await signInAsAdmin();
  insertLocation({
    name: 'Harbor Hall'
  });

  const response = await request(`${baseUrl}/admin/locations`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.ok(body.indexOf('Saved Locations') < body.indexOf('Location Manager'));
  assert.match(body, /<button[^>]*data-location-form-toggle[^>]*>[\s]*Add Location[\s]*<\/button>/);
  assert.match(body, /<section[^>]*id="location-create-form-card"[^>]*hidden[^>]*>/);
  assert.match(body, /Harbor Hall/);
});

test('location manager update can remove an existing venue photo and delete the file', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({
    location_image: 'existing-location.png'
  });
  const locationPath = path.join(process.env.UPLOADS_DIR, location.location_image);

  fs.writeFileSync(locationPath, 'old location image');

  const response = await request(`${baseUrl}/admin/locations/${location.id}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      name: location.name,
      address: location.address,
      remove_location_image: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const updated = db.prepare(`
    SELECT location_image
    FROM locations
    WHERE id = ?
  `).get(location.id);

  assert.deepEqual(updated, {
    location_image: null
  });
  assert.equal(fs.existsSync(locationPath), false);
});

test('location manager update deletes replaced venue photos after a new upload succeeds', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({
    location_image: 'old-location.png'
  });
  const oldLocationPath = path.join(process.env.UPLOADS_DIR, location.location_image);
  fs.writeFileSync(oldLocationPath, 'old location image');

  const form = new FormData();
  form.set('name', location.name);
  form.set('address', location.address);
  form.set('location_image', new Blob(['new location image'], { type: 'image/png' }), 'new-location.png');

  const response = await request(`${baseUrl}/admin/locations/${location.id}/update`, {
    method: 'POST',
    headers: { cookie },
    body: form,
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const updated = db.prepare(`
    SELECT location_image
    FROM locations
    WHERE id = ?
  `).get(location.id);

  assert.match(updated.location_image, /^location_image-/);
  assert.notEqual(updated.location_image, 'old-location.png');
  assert.equal(fs.existsSync(oldLocationPath), false);
  assert.equal(fs.existsSync(path.join(process.env.UPLOADS_DIR, updated.location_image)), true);
});

test('location manager delete removes an unused saved location and its photo file', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({
    name: 'Old Hall',
    location_image: 'old-hall.png'
  });
  const locationPath = path.join(process.env.UPLOADS_DIR, location.location_image);
  fs.writeFileSync(locationPath, 'old hall image');

  const response = await request(`${baseUrl}/admin/locations/${location.id}/delete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({}),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/locations');
  const deleted = db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id);
  assert.equal(deleted, undefined);
  assert.equal(fs.existsSync(locationPath), false);
});

test('location manager delete preserves event venue snapshots for locations already in use', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({
    name: 'Harbor Hall',
    location_image: 'harbor-hall.png'
  });
  const locationPath = path.join(process.env.UPLOADS_DIR, location.location_image);
  fs.writeFileSync(locationPath, 'harbor hall image');

  const event = insertEvent({
    location_id: location.id,
    location_name: location.name,
    location_address: location.address,
    location_image: location.location_image,
    map_embed_url: location.map_embed_url,
    map_link_url: location.map_link_url
  });

  const response = await request(`${baseUrl}/admin/locations/${location.id}/delete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({}),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  const deleted = db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id);
  assert.equal(deleted, undefined);

  const savedEvent = db.prepare(`
    SELECT location_id, location_name, location_address, location_image
    FROM events
    WHERE id = ?
  `).get(event.id);

  assert.deepEqual(savedEvent, {
    location_id: null,
    location_name: location.name,
    location_address: location.address,
    location_image: location.location_image
  });
  assert.equal(fs.existsSync(locationPath), true);
});

// ── UX-02: real multipart venue forms (nativeFetch, no x-csrf-token header) ──
// These tests deliberately bypass the `request` wrapper above, which
// injects an x-csrf-token header and would mask the original bug where
// server-level CSRF validation ran before multer parsed req.body.
async function fetchLocationsCsrfToken(cookie) {
  const response = await nativeFetch(`${baseUrl}/admin/locations`, {
    headers: { cookie }
  });
  assert.equal(response.status, 200);
  return extractCsrfToken(await response.text());
}

function listUploadedFiles() {
  return fs.readdirSync(process.env.UPLOADS_DIR).sort();
}

function makeVenuePhotoBlob() {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'
  );
  return new Blob([png], { type: 'image/png' });
}

function postVenueFormData(url, form, cookie) {
  return nativeFetch(url, {
    method: 'POST',
    headers: cookie ? { cookie } : {},
    body: form,
    redirect: 'manual'
  });
}

test('multipart venue create without a photo succeeds with _csrf form field and no CSRF header', async () => {
  const cookie = await signInAsAdmin();
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', 'Multipart Hall');
  form.set('address', '456 Multipart Ave\nDunedin, FL 34698');

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/locations');
  const location = db.prepare('SELECT * FROM locations WHERE name = ?').get('Multipart Hall');
  assert.ok(location);
  assert.equal(location.address, '456 Multipart Ave\nDunedin, FL 34698');
  assert.equal(location.location_image, null);
  assert.deepEqual(listUploadedFiles(), []);
});

test('multipart venue create with a valid image upload succeeds and stores the file', async () => {
  const cookie = await signInAsAdmin();
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', 'Photo Hall');
  form.set('address', '789 Photo Blvd\nDunedin, FL 34698');
  form.set('location_image', makeVenuePhotoBlob(), 'venue.png');

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);

  assert.equal(response.status, 302);
  const location = db.prepare('SELECT * FROM locations WHERE name = ?').get('Photo Hall');
  assert.ok(location);
  assert.match(location.location_image, /^location_image-.*\.png$/);
  assert.equal(fs.existsSync(path.join(process.env.UPLOADS_DIR, location.location_image)), true);
  assert.deepEqual(listUploadedFiles(), [location.location_image]);
});

test('multipart venue update without a photo succeeds', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Before Update Hall' });
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', 'After Update Hall');
  form.set('address', '111 Updated Way\nDunedin, FL 34698');

  const response = await postVenueFormData(
    `${baseUrl}/admin/locations/${location.id}/update`,
    form,
    cookie
  );

  assert.equal(response.status, 302);
  const updated = db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id);
  assert.equal(updated.name, 'After Update Hall');
  assert.equal(updated.address, '111 Updated Way\nDunedin, FL 34698');
  assert.equal(updated.location_image, null);
  assert.deepEqual(listUploadedFiles(), []);
});

test('multipart venue update with a photo succeeds and stores the file', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Old Name Hall' });
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', 'New Photo Hall');
  form.set('address', location.address);
  form.set('location_image', makeVenuePhotoBlob(), 'updated-venue.png');

  const response = await postVenueFormData(
    `${baseUrl}/admin/locations/${location.id}/update`,
    form,
    cookie
  );

  assert.equal(response.status, 302);
  const updated = db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id);
  assert.equal(updated.name, 'New Photo Hall');
  assert.match(updated.location_image, /^location_image-.*\.png$/);
  assert.equal(fs.existsSync(path.join(process.env.UPLOADS_DIR, updated.location_image)), true);
  assert.deepEqual(listUploadedFiles(), [updated.location_image]);
});

test('invalid CSRF token on multipart venue create with a file leaves zero DB rows and zero files', async () => {
  const cookie = await signInAsAdmin();

  const form = new FormData();
  form.set('_csrf', 'invalid-token');
  form.set('name', 'Forged Hall');
  form.set('address', '1 Forged St\nDunedin, FL 34698');
  form.set('location_image', makeVenuePhotoBlob(), 'forged.png');

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);
  const body = await response.text();

  assert.equal(response.status, 403);
  assert.match(body, /Invalid or missing CSRF token/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM locations').get().count, 0);
  assert.deepEqual(listUploadedFiles(), []);
});

test('invalid CSRF token on multipart venue update with a file leaves DB unchanged and no new files', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Unchanged Hall', location_image: 'existing-venue.png' });
  fs.writeFileSync(path.join(process.env.UPLOADS_DIR, 'existing-venue.png'), 'existing image');

  const form = new FormData();
  form.set('_csrf', 'invalid-token');
  form.set('name', 'Forged Update Hall');
  form.set('address', '2 Forged St\nDunedin, FL 34698');
  form.set('location_image', makeVenuePhotoBlob(), 'forged-update.png');

  const response = await postVenueFormData(
    `${baseUrl}/admin/locations/${location.id}/update`,
    form,
    cookie
  );

  assert.equal(response.status, 403);
  const unchanged = db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id);
  assert.equal(unchanged.name, 'Unchanged Hall');
  assert.equal(unchanged.location_image, 'existing-venue.png');
  assert.deepEqual(listUploadedFiles(), ['existing-venue.png']);
});

test('invalid venue submission on multipart create with a file leaves zero DB rows and zero files', async () => {
  const cookie = await signInAsAdmin();
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('address', '123 Main St\nDunedin, FL 34698');
  form.set('location_image', makeVenuePhotoBlob(), 'orphan.png');
  // name intentionally missing

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/locations');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM locations').get().count, 0);
  assert.deepEqual(listUploadedFiles(), []);

  const page = await nativeFetch(`${baseUrl}/admin/locations`, { headers: { cookie } });
  assert.match(await page.text(), /Location name and address are required\./);
});

test('invalid venue submission on multipart update with a file leaves DB unchanged and no new files', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Keep This Hall', location_image: 'keep-venue.png' });
  fs.writeFileSync(path.join(process.env.UPLOADS_DIR, 'keep-venue.png'), 'existing image');
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', '');
  form.set('address', '');
  form.set('location_image', makeVenuePhotoBlob(), 'should-not-stay.png');

  const response = await postVenueFormData(
    `${baseUrl}/admin/locations/${location.id}/update`,
    form,
    cookie
  );

  assert.equal(response.status, 302);
  const unchanged = db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id);
  assert.equal(unchanged.name, 'Keep This Hall');
  assert.equal(unchanged.location_image, 'keep-venue.png');
  assert.deepEqual(listUploadedFiles(), ['keep-venue.png']);
});

test('multer rejects a non-image venue upload with a flash redirect and no DB row or file', async () => {
  const cookie = await signInAsAdmin();
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', 'Text File Hall');
  form.set('address', '9 Text St\nDunedin, FL 34698');
  form.set('location_image', new Blob(['not an image'], { type: 'text/plain' }), 'notes.txt');

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/locations');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM locations').get().count, 0);
  assert.deepEqual(listUploadedFiles(), []);

  const page = await nativeFetch(`${baseUrl}/admin/locations`, { headers: { cookie } });
  assert.match(await page.text(), /Only image files are allowed\./);
});

test('multer rejects an over-8MB venue upload with a flash redirect and no DB row or file', async () => {
  const cookie = await signInAsAdmin();
  const csrfToken = await fetchLocationsCsrfToken(cookie);

  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('name', 'Huge Hall');
  form.set('address', '10 Huge St\nDunedin, FL 34698');
  form.set(
    'location_image',
    new Blob([new Uint8Array(8 * 1024 * 1024 + 1)], { type: 'image/png' }),
    'huge.png'
  );

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/locations');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM locations').get().count, 0);
  assert.deepEqual(listUploadedFiles(), []);

  const page = await nativeFetch(`${baseUrl}/admin/locations`, { headers: { cookie } });
  assert.match(await page.text(), /too large/);
});

test('multer rejection with an invalid CSRF token returns 403 after cleanup, no DB row or file', async () => {
  const cookie = await signInAsAdmin();

  const form = new FormData();
  form.set('_csrf', 'invalid-token');
  form.set('name', 'Forged Bad File Hall');
  form.set('address', '11 Forged St\nDunedin, FL 34698');
  form.set('location_image', new Blob(['not an image'], { type: 'text/plain' }), 'forged.txt');

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, cookie);
  const body = await response.text();

  assert.equal(response.status, 403);
  assert.match(body, /Invalid or missing CSRF token/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM locations').get().count, 0);
  assert.deepEqual(listUploadedFiles(), []);
});

test('unauthenticated multipart venue create writes no file and creates no DB row', async () => {
  const form = new FormData();
  form.set('_csrf', 'anything');
  form.set('name', 'Anonymous Hall');
  form.set('address', '3 Anonymous St\nDunedin, FL 34698');
  form.set('location_image', makeVenuePhotoBlob(), 'anonymous.png');

  const response = await postVenueFormData(`${baseUrl}/admin/locations`, form, null);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM locations').get().count, 0);
  assert.deepEqual(listUploadedFiles(), []);
});

test('multipart requests to non-multipart admin routes keep strict pre-parse CSRF validation', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Strict Delete Hall' });

  const form = new FormData();
  form.set('_csrf', 'invalid-token');
  form.set('name', location.name);

  const response = await postVenueFormData(
    `${baseUrl}/admin/locations/${location.id}/delete`,
    form,
    cookie
  );

  assert.equal(response.status, 403);
  assert.ok(db.prepare('SELECT * FROM locations WHERE id = ?').get(location.id));
});

test('stats page shows a placeholder instead of 1.0 for participants with no responses', async () => {
  insertParticipant();
  insertEvent();
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/stats`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, />1\.0<\/td>/);
  assert.match(body, /<td style="[^"]*text-align:center;?">\s*—\s*<\/td>/);
});

test('events admin page shows the recurring schedule and recorded events', async () => {
  const event = insertEvent({
    title: 'Spring Euchre Social',
    event_date: '2026-02-28',
    location_name: 'Harbor Hall',
    is_published: 1
  });
  insertLocation({ name: 'Harbor Hall' });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/events`, {
    headers: { cookie }
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Recurring Event Schedule/);
  assert.match(body, /4th Saturday/);
  assert.match(body, /Upcoming Schedule/);
  assert.match(body, /Past Event History/);
  assert.match(body, /Spring Euchre Social/);
  assert.match(body, new RegExp(`/admin/event/${event.id}/edit`));
  assert.match(body, /Edit event/);
  assert.doesNotMatch(body, /Open in dashboard/);
  assert.match(body, /Create event/);
  assert.match(body, /scheduled-create-modal/);
  assert.match(body, /create-modal-\d{4}-\d{2}-\d{2}/);
  assert.match(body, /Event Notes/);
  assert.doesNotMatch(body, /Create from dashboard/);
});

test('events schedule reconciles every non-test game by its actual date (UX-08)', async () => {
  insertLocation({ name: 'Harbor Hall' });

  const now = new Date();
  const todayKey = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-');
  const fourthSaturdayForOffset = offset => {
    const month = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    return getFourthSaturdayDateKey(month.getFullYear(), month.getMonth());
  };
  const addDays = (dateKey, days) => {
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(year, month - 1, day + days, 12);
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0')
    ].join('-');
  };

  let upcomingOffset = 0;
  while (fourthSaturdayForOffset(upcomingOffset) < todayKey) upcomingOffset += 1;

  const ordinaryDate = fourthSaturdayForOffset(upcomingOffset);
  const sundayMonthSaturday = fourthSaturdayForOffset(upcomingOffset + 1);
  const sundayDate = addDays(sundayMonthSaturday, 1);
  const sharedSaturday = fourthSaturdayForOffset(upcomingOffset + 2);
  const pastGapDate = fourthSaturdayForOffset(upcomingOffset - 1);
  const pastOffPatternDate = addDays(pastGapDate, -13);

  insertEvent({ title: 'UX08 Upcoming Ordinary Game', event_date: ordinaryDate });
  insertEvent({ title: 'UX08 Upcoming Sunday Game', event_date: sundayDate });
  insertEvent({ title: 'UX08 Shared Saturday Game A', event_date: sharedSaturday });
  insertEvent({ title: 'UX08 Shared Saturday Game B', event_date: sharedSaturday });
  insertEvent({ title: 'UX08 Past Off Pattern Game', event_date: pastOffPatternDate });
  insertEvent({ title: '[TEST] UX08 Hidden Test Game', event_date: sharedSaturday });

  const cookie = await signInAsAdmin();
  const response = await request(`${baseUrl}/admin/events`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);

  // The bulk-schedule form pre-fills its title default from the latest
  // event, so listing counts are checked outside that form. The bulk
  // section now sits between Upcoming Schedule and Past Event History,
  // so strip from its start to the following section.
  const bulkScheduleStart = body.indexOf('id="bulk-schedule"');
  const bulkScheduleEnd = bulkScheduleStart >= 0 ? body.indexOf('<section', bulkScheduleStart) : -1;
  const scheduleBody = bulkScheduleStart >= 0 && bulkScheduleEnd > bulkScheduleStart
    ? `${body.slice(0, bulkScheduleStart)}${body.slice(bulkScheduleEnd)}`
    : body;
  const countOccurrences = needle => (
    scheduleBody.match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []
  ).length;

  // Every real non-test game appears exactly once; the [TEST] game is excluded.
  for (const title of [
    'UX08 Upcoming Ordinary Game',
    'UX08 Upcoming Sunday Game',
    'UX08 Shared Saturday Game A',
    'UX08 Shared Saturday Game B',
    'UX08 Past Off Pattern Game'
  ]) {
    assert.equal(countOccurrences(title), 1, `${title} should appear exactly once`);
  }
  assert.equal(countOccurrences('[TEST] UX08 Hidden Test Game'), 0);
  assert.doesNotMatch(body, /\[TEST\] UX08/);

  // Each game (and empty suggested slot) is anchored to its actual dateKey.
  for (const dateKey of [
    ordinaryDate,
    sundayMonthSaturday,
    sundayDate,
    sharedSaturday,
    pastGapDate,
    pastOffPatternDate
  ]) {
    assert.ok(body.includes(`id="scheduled-${dateKey}"`), `missing scheduled entry for ${dateKey}`);
  }

  // Upcoming bookings sit in the upcoming section; the past booking in history.
  const [upcomingSection, pastSection = ''] = body.split('Past Event History');
  assert.match(upcomingSection, /UX08 Upcoming Ordinary Game/);
  assert.match(upcomingSection, /UX08 Upcoming Sunday Game/);
  assert.match(upcomingSection, /UX08 Shared Saturday Game A/);
  assert.match(upcomingSection, /UX08 Shared Saturday Game B/);
  assert.doesNotMatch(upcomingSection, /UX08 Past Off Pattern Game/);
  assert.match(pastSection, /UX08 Past Off Pattern Game/);
  assert.doesNotMatch(pastSection, /UX08 Upcoming Ordinary Game/);

  // The Sunday month shows both its empty suggested Saturday and the booking.
  const suggestedIndex = body.indexOf(`id="scheduled-${sundayMonthSaturday}"`);
  const sundayIndex = body.indexOf(`id="scheduled-${sundayDate}"`);
  assert.ok(suggestedIndex >= 0 && sundayIndex > suggestedIndex);
  assert.match(body.slice(suggestedIndex, sundayIndex), /Suggested date \(no game booked\)/);
  assert.match(body.slice(sundayIndex, sundayIndex + 2000), /UX08 Upcoming Sunday Game/);

  // The empty suggested slot keeps its working UX-01 create modal wiring.
  assert.ok(body.includes(`data-scheduled-create-open="${sundayMonthSaturday}"`));
  assert.ok(body.includes(`data-scheduled-create-modal="${sundayMonthSaturday}"`));
  assert.ok(body.includes(`data-scheduled-create-close="${sundayMonthSaturday}"`));

  // Historical empties use neutral wording only.
  assert.match(body, /No game recorded/);
  assert.doesNotMatch(body, /Missing record/);
  const pastGapIndex = body.indexOf(`id="scheduled-${pastGapDate}"`);
  const pastOffPatternIndex = body.indexOf(`id="scheduled-${pastOffPatternDate}"`);
  assert.ok(pastGapIndex >= 0 && pastOffPatternIndex > pastGapIndex);
  assert.match(body.slice(pastGapIndex, pastOffPatternIndex), /No game recorded/);

  assert.doesNotMatch(body, /\son[a-z]+\s*=/i);
});

test('dashboard defaults to the nearest upcoming production event', async () => {
  const aprilEvent = insertEvent({
    title: 'April Game',
    event_date: '2999-04-25',
    is_published: 1
  });
  const mayEvent = insertEvent({
    title: 'May Game',
    event_date: '2999-05-23',
    is_published: 1
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, new RegExp(`<option value="${aprilEvent.id}" selected`));
  assert.doesNotMatch(body, new RegExp(`<option value="${mayEvent.id}" selected`));
  assert.match(body, /April Game/);
});

test('dashboard shows a clickable edit action for a selected draft event', async () => {
  const event = insertEvent({
    title: 'Future Draft Game',
    event_date: getNextScheduledDateKey(),
    is_published: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard?eventId=${event.id}`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, />Edit game<\/a>/);
  assert.match(body, new RegExp(`href="/admin/event/${event.id}/edit"[^>]*>Edit game</a>`));
  assert.doesNotMatch(body, />Publish game page</);
  assert.doesNotMatch(body, />View game page</);
  assert.match(body, /No players yet\./);
  assert.match(body, /href="\/admin\/roster#add-member"[^>]*>Add players<\/a>/);
  assert.doesNotMatch(body, /Upcoming Schedule/);
});

test('future events are created as drafts even when publish is requested immediately', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Harbor Hall' });

  const response = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Future Game',
      public_slug: '',
      event_date: '2999-05-23',
      location_id: String(location.id),
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Planning ahead.',
      is_published: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.deepEqual(
    db.prepare(`
      SELECT title, event_date, is_published
      FROM events
      WHERE title = ?
    `).get('Future Game'),
    {
      title: 'Future Game',
      event_date: '2999-05-23',
      is_published: 0
    }
  );
});

test('quick-create from the events schedule returns to the scheduled entry instead of the dashboard default', async () => {
  const cookie = await signInAsAdmin();
  const location = insertLocation({ name: 'Harbor Hall' });

  const response = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      return_to: 'events',
      title: 'Dunedin Euchre Night',
      public_slug: '',
      event_date: '2026-04-25',
      location_id: String(location.id),
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Use the side entrance.'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/events#scheduled-2026-04-25');

  const event = db.prepare(`
    SELECT event_date, location_id, arrival_notes
    FROM events
    WHERE event_date = ?
  `).get('2026-04-25');

  assert.deepEqual(event, {
    event_date: '2026-04-25',
    location_id: location.id,
    arrival_notes: 'Use the side entrance.'
  });
});

test('UX-07 edit validation preserves the new arrival note and attempted slug and opens Optional link settings', async () => {
  const location = insertLocation({ name: 'Harbor Hall' });
  const event = insertEvent({
    title: 'Original Title',
    event_date: '2999-05-23',
    location_id: location.id,
    location_name: 'Harbor Hall',
    arrival_notes: 'Original note.',
    notes: 'Original note.',
    is_published: 0
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event/${event.id}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Updated Title',
      public_slug: 'x',
      event_date: '2999-05-23',
      location_id: String(location.id),
      start_time: '17:30',
      end_time: '20:30',
      arrival_notes: 'Updated arrival note for everyone.',
      is_published: '1',
      show_public_roster: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/event/${event.id}/edit`);
  assert.deepEqual(
    db.prepare('SELECT title, public_slug, arrival_notes FROM events WHERE id = ?').get(event.id),
    { title: 'Original Title', public_slug: null, arrival_notes: 'Original note.' }
  );

  const pageResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const body = await pageResponse.text();

  assert.equal(pageResponse.status, 200);
  assert.match(body, /Custom event-page link ending must be 3-80 characters/);
  assert.match(body, /role="alert" class="form-field-error">Custom event-page link ending must be 3-80/);
  assert.match(body, /Updated arrival note for everyone\./);
  assert.match(body, /name="public_slug"[^>]*value="x"/);
  assert.match(body, /value="Updated Title"/);
  assert.match(body, /<details[^>]*\bopen\b[^>]*>\s*<summary>Optional link settings<\/summary>/);
  assert.match(body, /Custom event-page link ending/);
  assert.doesNotMatch(body, /Public URL slug/);

  const order = ['name="event_date"', 'name="location_id"', 'name="start_time"', 'name="end_time"', 'name="title"', 'name="arrival_notes"', 'name="public_slug"']
    .map(marker => body.indexOf(marker));
  assert.ok(order.every(index => index >= 0), `missing form marker in ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));

  assert.match(body, /invited guests who opened their personal RSVP link/);
  assert.match(body, /does not send email invitations/);
  assert.match(body, /uninvited visitors cannot open the event page/);
  assert.match(body, /hide attendee names on the event page/);
  assert.match(body, /attendee names on the event page\. Leave unchecked to hide attendee names/);

  // The session draft is cleared on render: a fresh visit shows saved values.
  const secondResponse = await request(`${baseUrl}/admin/event/${event.id}/edit`, {
    headers: { cookie }
  });
  const secondBody = await secondResponse.text();
  assert.equal(secondResponse.status, 200);
  assert.doesNotMatch(secondBody, /name="public_slug"[^>]*value="x"/);
  assert.match(secondBody, /Original note\./);
});

test('UX-07 create validation preserves entered values, shows the future-draft rule, and reopens the create form', async () => {
  const location = insertLocation({ name: 'Harbor Hall' });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'Preserved Future Game',
      public_slug: 'x',
      event_date: '2999-05-23',
      location_id: String(location.id),
      start_time: '17:30',
      end_time: '20:30',
      arrival_notes: 'Bring snacks to share.',
      is_published: '1',
      show_public_roster: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/dashboard');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM events WHERE title = ?').get('Preserved Future Game').count,
    0
  );

  const pageResponse = await request(`${baseUrl}/admin/dashboard`, {
    headers: { cookie }
  });
  const body = await pageResponse.text();

  assert.equal(pageResponse.status, 200);
  assert.match(body, /Custom event-page link ending must be 3-80 characters/);
  assert.match(body, /New future games start as drafts until you review and publish them\./);
  assert.match(body, /id="create-form"[^>]*style="display:block/);

  const createSection = body.slice(body.indexOf('id="create-form"'));
  const order = ['name="event_date"', 'name="location_id"', 'name="start_time"', 'name="end_time"', 'name="title"', 'name="arrival_notes"', 'name="public_slug"']
    .map(marker => createSection.indexOf(marker));
  assert.ok(order.every(index => index >= 0), `missing create-form marker in ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));

  assert.match(createSection, /value="Preserved Future Game"/);
  assert.match(createSection, /name="event_date"[^>]*value="2999-05-23"/);
  assert.match(createSection, new RegExp(`<option\\s+value="${location.id}"\\s+selected`));
  assert.match(createSection, /name="start_time"[^>]*value="17:30"/);
  assert.match(createSection, /name="end_time"[^>]*value="20:30"/);
  assert.match(createSection, /Bring snacks to share\./);
  assert.match(createSection, /name="show_public_roster"[^>]*checked/);
  assert.match(createSection, /name="is_published"[^>]*checked/);
  assert.match(createSection, /name="public_slug"[^>]*value="x"/);
  assert.match(createSection, /<details[^>]*\bopen\b[^>]*>\s*<summary>Optional link settings<\/summary>/);
  assert.match(createSection, /does not send email invitations/);
  assert.doesNotMatch(createSection, /Public URL slug/);

  const secondResponse = await request(`${baseUrl}/admin/dashboard`, {
    headers: { cookie }
  });
  const secondBody = await secondResponse.text();
  assert.match(secondBody, /id="create-form"[^>]*style="display:none/);
  assert.doesNotMatch(secondBody.slice(secondBody.indexOf('id="create-form"')), /name="public_slug"[^>]*value="x"/);
});

test('UX-07 schedule quick-create validation preserves the arrival note in the reopened modal', async () => {
  insertLocation({ name: 'Harbor Hall' });
  const dateKey = getNextScheduledDateKey();
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      return_to: 'events',
      title: 'Dunedin Euchre Night',
      public_slug: '',
      event_date: dateKey,
      location_id: '',
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Side entrance note for schedule.'
    }),
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get('location'),
    `/admin/events?createDate=${dateKey}#scheduled-${dateKey}`
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 0);

  const pageResponse = await request(`${baseUrl}/admin/events?createDate=${dateKey}`, {
    headers: { cookie }
  });
  const body = await pageResponse.text();

  assert.equal(pageResponse.status, 200);
  assert.match(body, /Title, date, location, and start\/end time are required\./);
  assert.match(body, /New future games start as drafts until you review and publish them\./);

  const modalSection = body.slice(body.indexOf(`id="create-modal-${dateKey}"`));
  assert.match(modalSection, /Side entrance note for schedule\./);
  assert.match(modalSection, /role="alert" class="form-field-error">Choose a saved location\./);
});

test('UX-07 future creation still saves as draft, editing can publish, and clean guests get 404 until their RSVP link', async () => {
  const location = insertLocation({ name: 'Harbor Hall' });
  const participant = insertParticipant({
    name: 'Guest Ava',
    email: 'ava.ux07@example.com',
    rsvp_token: 'ux07-ava-token'
  });
  const cookie = await signInAsAdmin();

  const createResponse = await request(`${baseUrl}/admin/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'UX07 Future Game',
      public_slug: 'ux07-future-game',
      event_date: '2999-05-23',
      location_id: String(location.id),
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Planning ahead.',
      is_published: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(createResponse.status, 302);
  const created = db.prepare('SELECT id, is_published FROM events WHERE title = ?').get('UX07 Future Game');
  assert.equal(created.is_published, 0);

  const updateResponse = await request(`${baseUrl}/admin/event/${created.id}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      cookie
    },
    body: new URLSearchParams({
      title: 'UX07 Future Game',
      public_slug: 'ux07-future-game',
      event_date: '2999-05-23',
      location_id: String(location.id),
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Planning ahead.',
      is_published: '1'
    }),
    redirect: 'manual'
  });

  assert.equal(updateResponse.status, 302);
  const published = db.prepare('SELECT * FROM events WHERE id = ?').get(created.id);
  assert.equal(published.is_published, 1);

  const cleanResponse = await request(`${baseUrl}/e/ux07-future-game`);
  assert.equal(cleanResponse.status, 404);

  const rsvpResponse = await request(`${baseUrl}${buildRsvpPath(participant, published)}`);
  assert.equal(rsvpResponse.status, 200);
  const inviteCookie = getSessionCookie(rsvpResponse);
  assert.ok(inviteCookie);

  const eventResponse = await request(`${baseUrl}/e/ux07-future-game`, {
    headers: { cookie: inviteCookie }
  });
  const eventBody = await eventResponse.text();
  assert.equal(eventResponse.status, 200);
  assert.match(eventBody, /UX07 Future Game/);
});

test('admin POST with no request body defaults req.body to an object under Express 5', async () => {
  const cookie = await signInAsAdmin();
  const response = await request(`${baseUrl}/admin/notifications/copy`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin/notifications');
});

test('production Helmet 9 security headers omit block-all-mixed-content and include upgrade-insecure-requests', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousServerCache = require.cache[serverModulePath];
  process.env.NODE_ENV = 'production';
  delete require.cache[serverModulePath];
  let prodServer;
  try {
    const { app: prodApp } = require('../server');
    prodServer = prodApp.listen(0, '127.0.0.1');
    await once(prodServer, 'listening');
    const { port } = prodServer.address();
    const res = await nativeFetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /upgrade-insecure-requests/);
    assert.doesNotMatch(csp, /block-all-mixed-content/);
    assert.match(res.headers.get('strict-transport-security'), /max-age=63072000/);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  } finally {
    if (prodServer) {
      await new Promise((resolve) => prodServer.close(resolve));
    }
    if (previousServerCache) {
      require.cache[serverModulePath] = previousServerCache;
    } else {
      delete require.cache[serverModulePath];
    }
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  }
});

// ── Bulk year schedule (fourth-Saturday drafts) ─────────────────
function getTodayKeyInNewYork() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date()).reduce((accumulator, part) => {
    if (part.type !== 'literal') accumulator[part.type] = part.value;
    return accumulator;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getBulkTargetYearForTest() {
  const todayKey = getTodayKeyInNewYork();
  const year = Number(todayKey.slice(0, 4));
  const month = Number(todayKey.slice(5, 7));
  if (month === 12 && getFourthSaturdayDateKey(year, 11) < todayKey) {
    return year + 1;
  }
  return year;
}

function getUpcomingFourthSaturdaysForYear(year) {
  const todayKey = getTodayKeyInNewYork();
  const dateKeys = [];
  for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
    const dateKey = getFourthSaturdayDateKey(year, monthIndex);
    if (dateKey >= todayKey) dateKeys.push(dateKey);
  }
  return dateKeys;
}

async function fetchEventsPage(cookie, year) {
  const response = await request(`${baseUrl}/admin/events?year=${year}`, {
    headers: { cookie }
  });
  const body = await response.text();
  assert.equal(response.status, 200);
  return body;
}

function buildBulkScheduleBody(fields) {
  const body = new URLSearchParams();
  if (fields._csrf) body.set('_csrf', fields._csrf);
  body.set('year', String(fields.year));
  body.set('title', fields.title || '');
  body.set('location_id', fields.location_id === undefined || fields.location_id === null ? '' : String(fields.location_id));
  body.set('start_time', fields.start_time || '18:00');
  body.set('end_time', fields.end_time || '21:00');
  body.set('arrival_notes', fields.arrival_notes || '');
  (fields.event_dates || []).forEach(dateKey => body.append('event_dates', dateKey));
  return body;
}

async function postBulkSchedule(cookie, fields) {
  return request(`${baseUrl}/admin/events/bulk`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { cookie } : {})
    },
    body: buildBulkScheduleBody(fields),
    redirect: 'manual'
  });
}

test('dashboard flags a past selected event and links to building the next schedule', async () => {
  const targetYear = getBulkTargetYearForTest();
  const location = insertLocation({ name: 'Bulk Dashboard Hall' });
  insertEvent({
    title: 'Old Euchre Night',
    event_date: '2020-01-25',
    location_id: location.id,
    location_name: location.name
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/dashboard`, { headers: { cookie } });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /<span class="status-pill pill-maybe">Past event<\/span>/);
  assert.match(body, /No upcoming events are scheduled yet\. This event has already passed\./);
  assert.match(body, new RegExp(`href="/admin/events\\?year=${targetYear}#bulk-schedule"[^>]*>Build ${targetYear} schedule</a>`));
});

test('GET /admin/events renders the bulk form with accessible fields, slots, and latest-event defaults', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Bulk Form Hall' });
  insertEvent({
    title: 'Latest Euchre Night',
    event_date: '2020-01-25',
    location_id: location.id,
    location_name: location.name,
    start_time: '17:30',
    end_time: '20:30',
    arrival_notes: 'Old month-specific RSVP note.',
    notes: 'Old month-specific RSVP note.'
  });
  const cookie = await signInAsAdmin();

  const body = await fetchEventsPage(cookie, targetYear);

  assert.match(body, /id="bulk-schedule"/);
  assert.match(body, new RegExp(`Build ${targetYear} Schedule`));
  assert.match(body, /Create draft events for the fourth Saturday of each month\. Nothing is published or emailed until you review each event, update any details, publish it, and send invitations\./);
  assert.match(body, /<label class="form-label" for="bulk-title">Title<\/label>/);
  assert.match(body, /id="bulk-title"[^>]*name="title"[^>]*required[^>]*value="Latest Euchre Night"/);
  assert.match(body, /<label class="form-label" for="bulk-location">Location<\/label>/);
  assert.match(body, new RegExp(`<option value="${location.id}" selected>Bulk Form Hall</option>`));
  assert.match(body, /<label class="form-label" for="bulk-start-time">Start time<\/label>/);
  assert.match(body, /id="bulk-start-time"[^>]*value="17:30"/);
  assert.match(body, /<label class="form-label" for="bulk-end-time">End time<\/label>/);
  assert.match(body, /id="bulk-end-time"[^>]*value="20:30"/);
  assert.match(body, /<label class="form-label" for="bulk-arrival-notes">Default event notes \(optional\)<\/label>/);
  assert.doesNotMatch(body, /Old month-specific RSVP note\./);
  assert.match(body, /data-bulk-schedule-select="all"/);
  assert.match(body, /data-bulk-schedule-select="none"/);
  assert.doesNotMatch(body, /\son(click|submit)\s*=/i);

  for (const dateKey of remaining) {
    assert.ok(body.includes(`value="${dateKey}"`), `expected bulk checkbox for ${dateKey}`);
  }
  assert.match(body, new RegExp(`value="${remaining[0]}"[^>]*checked`));
  const christmasSlot = remaining.find(dateKey => dateKey.endsWith('-12-25'));
  if (christmasSlot) {
    assert.match(body, /Christmas Day/);
  }
});

test('GET /admin/events marks already-booked bulk slots as disabled', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Booked Slot Hall' });
  insertEvent({
    title: 'Already Booked Night',
    event_date: remaining[0],
    location_id: location.id,
    location_name: location.name
  });
  const cookie = await signInAsAdmin();

  const body = await fetchEventsPage(cookie, targetYear);

  assert.match(body, new RegExp(`value="${remaining[0]}"[^>]*disabled`));
  assert.match(body, /Already booked/);
  assert.doesNotMatch(body, new RegExp(`value="${remaining[0]}"[^>]*checked`));
});

test('GET /admin/events orders Upcoming Schedule before bulk-schedule before Past Event History', async () => {
  const targetYear = getBulkTargetYearForTest();
  const cookie = await signInAsAdmin();

  const body = await fetchEventsPage(cookie, targetYear);

  const upcomingIndex = body.indexOf('Upcoming Schedule');
  const bulkScheduleIndex = body.indexOf('id="bulk-schedule"');
  const pastHistoryIndex = body.indexOf('Past Event History');
  assert.ok(upcomingIndex >= 0, 'expected Upcoming Schedule section');
  assert.ok(bulkScheduleIndex >= 0, 'expected bulk-schedule section');
  assert.ok(pastHistoryIndex >= 0, 'expected Past Event History section');
  assert.ok(upcomingIndex < bulkScheduleIndex, 'Upcoming Schedule should appear before bulk-schedule');
  assert.ok(bulkScheduleIndex < pastHistoryIndex, 'bulk-schedule should appear before Past Event History');
});

test('GET /admin/events without ?year= does not render the bulk-schedule card', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Normal Events Page Hall' });
  insertEvent({
    title: 'Normal Page Upcoming Night',
    event_date: remaining[0],
    location_id: location.id,
    location_name: location.name
  });
  const pastDate = new Date();
  pastDate.setDate(pastDate.getDate() - 40);
  const pastDateKey = [
    pastDate.getFullYear(),
    String(pastDate.getMonth() + 1).padStart(2, '0'),
    String(pastDate.getDate()).padStart(2, '0')
  ].join('-');
  insertEvent({
    title: 'Normal Page Past Night',
    event_date: pastDateKey,
    location_id: location.id,
    location_name: location.name
  });
  const cookie = await signInAsAdmin();

  const response = await request(`${baseUrl}/admin/events`, {
    headers: { cookie }
  });
  const body = await response.text();

  assert.equal(response.status, 200);

  const recurringIndex = body.indexOf('Recurring Event Schedule');
  const upcomingIndex = body.indexOf('Upcoming Schedule');
  const pastHistoryIndex = body.indexOf('Past Event History');
  assert.ok(recurringIndex >= 0, 'expected Recurring Event Schedule section');
  assert.ok(upcomingIndex >= 0, 'expected Upcoming Schedule section');
  assert.ok(pastHistoryIndex >= 0, 'expected Past Event History section');
  assert.ok(recurringIndex < upcomingIndex, 'Recurring Event Schedule should appear before Upcoming Schedule');
  assert.ok(upcomingIndex < pastHistoryIndex, 'Upcoming Schedule should appear before Past Event History');

  const upcomingSection = body.slice(upcomingIndex, pastHistoryIndex);
  const pastSection = body.slice(pastHistoryIndex);
  assert.match(upcomingSection, /class="upcoming-schedule-grid"/);
  assert.match(upcomingSection, /class="upcoming-schedule-card(?:\s|")/);
  assert.doesNotMatch(upcomingSection, /class="admin-history-list"/);
  assert.match(pastSection, /class="admin-history-list"/);
  assert.match(pastSection, /class="admin-history-item/);

  assert.doesNotMatch(body, /id="bulk-schedule"/);
  assert.doesNotMatch(body, new RegExp(`Build ${targetYear} Schedule`));
  assert.doesNotMatch(body, new RegExp(`${targetYear} Schedule Complete`));
  assert.doesNotMatch(body, /id="bulk-title"/);
  assert.doesNotMatch(body, /Create Draft Events/);
});

test('GET /admin/events shows schedule complete and hides bulk form when all upcoming fourth Saturdays are booked', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Complete Schedule Hall' });
  for (const dateKey of remaining) {
    insertEvent({
      title: `Booked Euchre Night ${dateKey}`,
      event_date: dateKey,
      location_id: location.id,
      location_name: location.name
    });
  }
  const cookie = await signInAsAdmin();

  const body = await fetchEventsPage(cookie, targetYear);

  assert.match(body, new RegExp(`${targetYear} Schedule Complete`));
  assert.match(
    body,
    new RegExp(`All upcoming fourth Saturdays for ${targetYear} are already booked\\. No further action is needed for this year\\.`)
  );
  assert.match(
    body,
    new RegExp(`href="/admin/events\\?year=${targetYear + 1}#bulk-schedule"[^>]*>Next ${targetYear + 1}</a>`)
  );
  assert.doesNotMatch(body, /id="bulk-title"/);
  assert.doesNotMatch(body, /id="bulk-location"/);
  assert.doesNotMatch(body, /Create Draft Events/);
});

test('POST /admin/events/bulk requires admin auth and a valid CSRF token', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  const location = insertLocation({ name: 'Auth Hall' });
  const fields = {
    year: targetYear,
    title: 'Should Not Be Created',
    location_id: location.id,
    event_dates: [remaining[0]]
  };

  const anonymous = await postBulkSchedule(null, fields);
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), '/admin');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 0);

  const cookie = await signInAsAdmin();
  const missingCsrf = await nativeFetch(`${baseUrl}/admin/events/bulk`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: buildBulkScheduleBody(fields),
    redirect: 'manual'
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 0);
});

test('POST /admin/events/bulk creates drafts idempotently and makes the earliest created event the dashboard default', async () => {
  const targetYear = getBulkTargetYearForTest();
  const selected = getUpcomingFourthSaturdaysForYear(targetYear).slice(0, 3);
  assert.ok(selected.length > 0);
  const location = insertLocation({ name: 'Bulk Create Hall' });
  const pastEvent = insertEvent({
    title: 'Preserved Past Night',
    event_date: '2020-01-25',
    location_id: location.id,
    location_name: location.name
  });
  const cookie = await signInAsAdmin();
  const eventsPage = await fetchEventsPage(cookie, targetYear);
  const csrfToken = extractCsrfToken(eventsPage);

  const fields = {
    _csrf: csrfToken,
    year: targetYear,
    title: 'Bulk Euchre Night',
    location_id: location.id,
    start_time: '18:00',
    end_time: '21:00',
    arrival_notes: 'Bulk default note.',
    event_dates: selected
  };
  const response = await postBulkSchedule(cookie, fields);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/admin/events?year=${targetYear}#scheduled-${selected[0]}`);

  for (const dateKey of selected) {
    const created = db.prepare('SELECT * FROM events WHERE event_date = ?').get(dateKey);
    assert.ok(created, `expected created draft for ${dateKey}`);
    assert.equal(created.title, 'Bulk Euchre Night');
    assert.equal(created.is_published, 0);
    assert.equal(created.show_public_roster, 0);
    assert.equal(created.public_slug, null);
    assert.equal(created.arrival_notes, 'Bulk default note.');
    assert.equal(created.notes, 'Bulk default note.');
    assert.equal(created.location_id, location.id);
  }
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM events').get().count,
    1 + selected.length
  );
  const preserved = db.prepare('SELECT * FROM events WHERE id = ?').get(pastEvent.id);
  assert.equal(preserved.title, 'Preserved Past Night');
  assert.equal(preserved.event_date, '2020-01-25');

  const firstCreated = db.prepare('SELECT * FROM events WHERE event_date = ?').get(selected[0]);
  const dashboardResponse = await request(`${baseUrl}/admin/dashboard`, { headers: { cookie } });
  const dashboardBody = await dashboardResponse.text();
  assert.equal(dashboardResponse.status, 200);
  assert.match(dashboardBody, new RegExp(`<option value="${firstCreated.id}" selected>`));
  assert.match(dashboardBody, /Bulk Euchre Night/);
  assert.doesNotMatch(dashboardBody, /<span class="status-pill pill-maybe">Past event<\/span>/);
  assert.doesNotMatch(dashboardBody, /No upcoming events are scheduled yet/);

  const secondResponse = await postBulkSchedule(cookie, fields);
  assert.equal(secondResponse.status, 302);
  assert.equal(secondResponse.headers.get('location'), `/admin/events?year=${targetYear}#bulk-schedule`);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM events').get().count,
    1 + selected.length
  );

  const afterSecondPage = await fetchEventsPage(cookie, targetYear);
  assert.match(afterSecondPage, /All selected dates already have an event booked\. No new drafts were created\./);
});

test('POST /admin/events/bulk validates input, flashes errors, and preserves edits', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Validation Hall' });
  insertEvent({
    title: 'Baseline Past Night',
    event_date: '2020-01-25',
    location_id: location.id,
    location_name: location.name
  });
  const cookie = await signInAsAdmin();
  const baselineCount = db.prepare('SELECT COUNT(*) AS count FROM events').get().count;

  const cases = [
    {
      name: 'empty dates',
      fields: {
        year: targetYear,
        title: 'Preserved Title',
        location_id: location.id,
        start_time: '17:30',
        end_time: '20:30',
        arrival_notes: 'Preserved note for empty dates.',
        event_dates: []
      },
      message: /Select at least one upcoming date\./,
      preservedTitle: 'Preserved Title'
    },
    {
      name: 'past-only dates',
      fields: {
        year: targetYear,
        title: 'Past Preserved Title',
        location_id: location.id,
        start_time: '17:30',
        end_time: '20:30',
        arrival_notes: 'Preserved note for past-only dates.',
        event_dates: ['2020-01-25']
      },
      message: /Select at least one upcoming date\./,
      preservedTitle: 'Past Preserved Title'
    },
    {
      name: 'missing title',
      fields: {
        year: targetYear,
        title: '',
        location_id: location.id,
        start_time: '17:30',
        end_time: '20:30',
        arrival_notes: 'Preserved note for missing title.',
        event_dates: [remaining[0]]
      },
      message: /Title, location, and start\/end time are required\./,
      preservedTitle: null
    },
    {
      name: 'invalid location',
      fields: {
        year: targetYear,
        title: 'Bad Location Title',
        location_id: 999999,
        start_time: '17:30',
        end_time: '20:30',
        arrival_notes: 'Preserved note for invalid location.',
        event_dates: [remaining[0]]
      },
      message: /That saved location no longer exists\. Choose another one\./,
      preservedTitle: 'Bad Location Title'
    },
    {
      name: 'end time not after start time',
      fields: {
        year: targetYear,
        title: 'Bad Time Title',
        location_id: location.id,
        start_time: '21:00',
        end_time: '18:00',
        arrival_notes: 'Preserved note for bad times.',
        event_dates: [remaining[0]]
      },
      message: /End time must be after start time\./,
      preservedTitle: 'Bad Time Title'
    }
  ];

  for (const testCase of cases) {
    const response = await postBulkSchedule(cookie, testCase.fields);
    assert.equal(response.status, 302, testCase.name);
    assert.equal(
      response.headers.get('location'),
      `/admin/events?year=${targetYear}#bulk-schedule`,
      testCase.name
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM events').get().count,
      baselineCount,
      testCase.name
    );

    const page = await fetchEventsPage(cookie, targetYear);
    assert.match(page, testCase.message, testCase.name);
    if (testCase.preservedTitle) {
      assert.ok(page.includes(`value="${testCase.preservedTitle}"`), testCase.name);
    }
    assert.match(
      page,
      new RegExp(`id="bulk-start-time"[^>]*value="${testCase.fields.start_time}"`),
      `${testCase.name}: preserved start_time`
    );
    assert.match(
      page,
      new RegExp(`id="bulk-end-time"[^>]*value="${testCase.fields.end_time}"`),
      `${testCase.name}: preserved end_time`
    );
    if (testCase.fields.location_id === location.id) {
      assert.match(
        page,
        new RegExp(`<option value="${location.id}" selected>Validation Hall</option>`),
        `${testCase.name}: preserved location_id`
      );
    } else {
      assert.doesNotMatch(
        page,
        new RegExp(`<option value="${location.id}" selected>Validation Hall</option>`),
        `${testCase.name}: preserved invalid location_id`
      );
    }
    assert.ok(
      page.includes(testCase.fields.arrival_notes),
      `${testCase.name}: preserved arrival_notes`
    );
    const preservedSlotDates = (testCase.fields.event_dates || [])
      .filter(dateKey => remaining.includes(dateKey));
    if (preservedSlotDates.length > 0) {
      for (const dateKey of preservedSlotDates) {
        assert.match(
          page,
          new RegExp(`value="${dateKey}"[^>]*checked`),
          `${testCase.name}: preserved selected date ${dateKey}`
        );
      }
    } else {
      assert.doesNotMatch(
        page,
        new RegExp(`value="${remaining[0]}"[^>]*checked`),
        `${testCase.name}: no slot date should be checked`
      );
    }
    assert.match(page, /role="alert" class="form-field-error">/, testCase.name);
  }
});

test('POST /admin/events/bulk rejects off-year and non-fourth-Saturday dates and creates no rows', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Allowlist Hall' });
  const cookie = await signInAsAdmin();
  const baselineCount = db.prepare('SELECT COUNT(*) AS count FROM events').get().count;

  // The Tuesday after the first remaining fourth Saturday is in the target
  // year but is not a fourth Saturday.
  const tuesdayDate = new Date(`${remaining[0]}T12:00:00`);
  tuesdayDate.setDate(tuesdayDate.getDate() + 3);
  const tuesdayKey = [
    tuesdayDate.getFullYear(),
    String(tuesdayDate.getMonth() + 1).padStart(2, '0'),
    String(tuesdayDate.getDate()).padStart(2, '0')
  ].join('-');
  assert.equal(tuesdayDate.getDay(), 2);
  assert.ok(tuesdayKey.startsWith(`${targetYear}-`));
  assert.ok(!remaining.includes(tuesdayKey));

  // A fourth Saturday in the following year is off-year for this submission.
  const offYearKey = getFourthSaturdayDateKey(targetYear + 1, 0);
  assert.ok(offYearKey.startsWith(`${targetYear + 1}-`));
  assert.ok(!remaining.includes(offYearKey));

  for (const badDateKey of [tuesdayKey, offYearKey]) {
    const response = await postBulkSchedule(cookie, {
      year: targetYear,
      title: 'Should Not Be Created',
      location_id: location.id,
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Rejected by the allowlist.',
      event_dates: [badDateKey]
    });
    assert.equal(response.status, 302, badDateKey);
    assert.equal(
      response.headers.get('location'),
      `/admin/events?year=${targetYear}#bulk-schedule`,
      badDateKey
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM events').get().count,
      baselineCount,
      badDateKey
    );
    assert.equal(
      db.prepare('SELECT * FROM events WHERE event_date = ?').get(badDateKey),
      undefined,
      badDateKey
    );

    const page = await fetchEventsPage(cookie, targetYear);
    assert.match(
      page,
      new RegExp(`Select only upcoming fourth-Saturday dates for ${targetYear}\\.`),
      badDateKey
    );
    assert.match(page, /role="alert" class="form-field-error">/, badDateKey);
  }
});

test('POST /admin/events/bulk is not blocked by a [TEST] event on the same date', async () => {
  const targetYear = getBulkTargetYearForTest();
  const remaining = getUpcomingFourthSaturdaysForYear(targetYear);
  assert.ok(remaining.length > 0);
  const location = insertLocation({ name: 'Test Slot Hall' });
  insertEvent({
    title: '[TEST] Bulk Test Night',
    event_date: remaining[0],
    location_id: location.id,
    location_name: location.name
  });
  const cookie = await signInAsAdmin();
  const csrfToken = extractCsrfToken(await fetchEventsPage(cookie, targetYear));
  const baselineCount = db.prepare('SELECT COUNT(*) AS count FROM events').get().count;

  const response = await postBulkSchedule(cookie, {
    _csrf: csrfToken,
    year: targetYear,
    title: 'Real Bulk Night',
    location_id: location.id,
    start_time: '18:00',
    end_time: '21:00',
    arrival_notes: 'Real draft alongside the test event.',
    event_dates: [remaining[0]]
  });
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get('location'),
    `/admin/events?year=${targetYear}#scheduled-${remaining[0]}`
  );

  const rows = db.prepare('SELECT * FROM events WHERE event_date = ?').all(remaining[0]);
  assert.equal(rows.length, 2);
  const realRow = rows.find(row => row.title === 'Real Bulk Night');
  assert.ok(realRow, 'expected the real draft beside the [TEST] event');
  assert.equal(realRow.is_published, 0);
  assert.ok(rows.some(row => row.title === '[TEST] Bulk Test Night'));
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM events').get().count,
    baselineCount + 1
  );
});
