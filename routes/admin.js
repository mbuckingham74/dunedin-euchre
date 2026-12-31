'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');

const db = require('../db/database');
const { isAdminAuthenticated, requireAdmin } = require('../middleware/auth');
const {
  hasValidCsrfToken,
  sendCsrfForbidden,
  validateCsrfToken
} = require('../middleware/csrf');
const {
  FROM,
  ROSTER_FROM,
  sendMagicLink,
  sendRsvpInvite,
  formatEventDate,
  formatShortEventDate,
  formatTime
} = require('../services/email');
const { getEventInviteDeliveryStatus } = require('../services/invite-status');
const { listEventInvitationDeliveries } = require('../services/email-delivery-history');
const {
  REMINDER_SEND_HOUR,
  REMINDER_TIME_ZONE,
  formatReminderTimestamp,
  getDefaultReminderSchedule,
  getEventReminderSummary,
  getReminderStatusLabel,
  scheduleEventReminder
} = require('../services/reminders');
const {
  SUMMARY_RECIPIENT_EMAIL,
  SUMMARY_SEND_HOUR,
  SUMMARY_TIME_ZONE
} = require('../services/rsvp-summary');
const {
  MAX_NOTIFICATION_COPY_LENGTH,
  NOTIFICATION_COPY_FIELDS
} = require('../services/notification-copy');
const {
  getNotificationCopy,
  getNotificationCopyValidationError,
  resetNotificationCopy,
  updateNotificationCopy
} = require('../services/notification-settings');
const {
  TEST_NOTIFICATION_NAMES,
  sendNotificationTest
} = require('../services/notification-tests');
const {
  buildMonthlyEventHistory,
  getArrivalNotes,
  getEventStartLabel,
  getEventTitle,
  getFourthSaturdayDateKey,
  getFourthSaturdaysForYear,
  hasEventStarted,
  isEventPublished,
  isPublicRosterVisible,
  parsePublicSlugInput
} = require('../services/events');
const { buildPublicEventPath, buildRsvpPath } = require('../services/links');
const {
  buildParticipantDisplayName,
  buildPartyResponseView,
  formatAddressReplySummary,
  formatNameList,
  formatPeopleLabel,
  formatPeopleSummary,
  getAudienceCounts,
  getIndividualCounts,
  getParticipantPartyMembers,
  getPartyMembersValidationError,
  parsePartyMembersInput,
  serializeNames
} = require('../services/party');
const {
  isPublicSlugConflictError,
  listEventPublicSlugs,
  reserveEventPublicSlug
} = require('../services/public-slugs');
const {
  prepareRsvpResponse,
  saveRsvpResponseRecord
} = require('../services/rsvp');
const {
  applyManagedLocation,
  applyManagedLocations,
  buildLocationMapEmbedUrl,
  buildLocationMapLinkUrl,
  normalizeLocationAddress
} = require('../services/locations');
const { getUploadsDir } = require('../services/uploads');
const { writeAuditLog } = require('../services/audit-logger');

const router = express.Router();

const BASE_URL = process.env.BASE_URL || 'https://dunedin-euchre.com';
const ADMIN_EMAILS = (process.env.ADMIN_EMAIL || '')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
const TEST_EVENT_PREFIX = '[TEST]';
const DEFAULT_TESTING_PARTICIPANT_EMAIL = 'mikebuckingham@gmail.com';
const BULK_INVITE_SENDS_PER_SECOND = parsePositiveInteger(process.env.SMTP2GO_INVITE_SENDS_PER_SECOND, 4);
const BULK_INVITE_DELAY_MS = Math.ceil(1000 / BULK_INVITE_SENDS_PER_SECOND);
const QUICK_INVITE_RECIPIENT_LIMIT = 2;
const uploadsDir = getUploadsDir();

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// ── File upload (location images) ────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${file.fieldname}-${Date.now()}-${uuidv4()}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed.'));
  }
});

const locationUpload = upload.fields([
  { name: 'location_image', maxCount: 1 }
]);

// ── Rate limit magic link requests ───────────────────────────
const magicLinkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many requests. Please wait 15 minutes and try again.'
});

// ── Progressive server-side backoff for failed magic-link attempts ─
const failedLoginAttempts = new Map();

function getClientIp(req) {
  return req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : req.ip || 'unknown';
}

async function applyLoginBackoff(req) {
  const ip = getClientIp(req);
  const record = failedLoginAttempts.get(ip);
  if (record) {
    const delay = Math.min(1000 * Math.pow(2, record.count - 1), 16000); // max 16s
    await wait(delay);
  }
}

function recordLoginFailure(req) {
  const ip = getClientIp(req);
  const existing = failedLoginAttempts.get(ip);
  failedLoginAttempts.set(ip, {
    count: existing ? existing.count + 1 : 1,
    lastAttempt: Date.now()
  });
}

function recordLoginSuccess(req) {
  const ip = getClientIp(req);
  failedLoginAttempts.delete(ip);
}

// Periodic cleanup every minute
const failedLoginAttemptCleanupTimer = setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [ip, record] of failedLoginAttempts) {
    if (record.lastAttempt < cutoff) failedLoginAttempts.delete(ip);
  }
}, 60 * 1000);
failedLoginAttemptCleanupTimer.unref?.();

// ── Helpers ──────────────────────────────────────────────────
const EVENT_SELECT_QUERY = `
  SELECT
    e.*,
    l.name AS managed_location_name,
    l.address AS managed_location_address,
    l.location_image AS managed_location_image,
    l.map_embed_url AS managed_map_embed_url,
    l.map_link_url AS managed_map_link_url
  FROM events e
  LEFT JOIN locations l ON l.id = e.location_id
  WHERE e.id = ?
`;

const EVENT_LIST_QUERY = `
  SELECT
    e.*,
    l.name AS managed_location_name,
    l.address AS managed_location_address,
    l.location_image AS managed_location_image,
    l.map_embed_url AS managed_map_embed_url,
    l.map_link_url AS managed_map_link_url
  FROM events e
  LEFT JOIN locations l ON l.id = e.location_id
  ORDER BY e.event_date DESC, e.id DESC
`;

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function formatHourLabel(hour) {
  const normalizedHour = Number(hour);
  const suffix = normalizedHour >= 12 ? 'PM' : 'AM';
  const displayHour = normalizedHour % 12 || 12;
  return `${displayHour}:00 ${suffix}`;
}

function getTimeZoneLabel(timeZone) {
  return timeZone === 'America/New_York' ? 'Eastern Time' : timeZone;
}

const NOTIFICATION_COPY_KEYS = Object.freeze({
  'sign-in': ['magic_link_message'],
  invite: ['no_reply_notice', 'invite_message'],
  reminder: ['reminder_deadline_notice', 'no_reply_notice', 'reminder_message'],
  summary: ['summary_message']
});

function getNotificationCopyFields(type) {
  const keys = new Set(NOTIFICATION_COPY_KEYS[type] || []);
  return NOTIFICATION_COPY_FIELDS.filter(field => keys.has(field.key));
}

function getEmailNotificationDefinitions(options = {}) {
  const reminderTimeZoneLabel = getTimeZoneLabel(REMINDER_TIME_ZONE);
  const summaryTimeZoneLabel = getTimeZoneLabel(SUMMARY_TIME_ZONE);
  const event = options.event || null;
  const participant = options.participant || null;
  const eventLabel = event ? `${getEventTitle(event)} on ${formatEventDate(event.event_date)}` : '';
  const inviteTestAvailable = Boolean(event && participant);
  const summaryTestAvailable = Boolean(event);

  return [
    {
      type: 'sign-in',
      name: 'Admin sign-in link',
      mode: 'On demand',
      from: FROM,
      recipients: 'The approved admin requesting access',
      frequency: 'Whenever an admin requests a sign-in link',
      timing: 'Immediately',
      copyFields: getNotificationCopyFields('sign-in'),
      testAvailable: true,
      testHelp: 'The button in the test email opens the normal admin sign-in page.'
    },
    {
      type: 'invite',
      name: 'RSVP invitation',
      mode: 'Manual',
      from: ROSTER_FROM,
      recipients: 'Selected active invitees',
      frequency: 'Sent manually for each event',
      timing: 'Immediately after an admin confirms the send',
      copyFields: getNotificationCopyFields('invite'),
      testAvailable: inviteTestAvailable,
      testHelp: inviteTestAvailable
        ? `Uses ${eventLabel} and previews the email as ${participant.name}.`
        : 'Create an event and add an active invitee before sending this test.'
    },
    {
      type: 'reminder',
      name: 'RSVP reminder',
      mode: 'Scheduled',
      from: ROSTER_FROM,
      recipients: 'Invitees who received the original invitation',
      frequency: 'Once per event when queued from Invite Preview',
      timing: `${formatHourLabel(REMINDER_SEND_HOUR)} ${reminderTimeZoneLabel}, the day before the event`,
      copyFields: getNotificationCopyFields('reminder'),
      testAvailable: inviteTestAvailable,
      testHelp: inviteTestAvailable
        ? `Uses ${eventLabel} and previews the email as ${participant.name}.`
        : 'Create an event and add an active invitee before sending this test.'
    },
    {
      type: 'summary',
      name: 'Event-day RSVP summary',
      mode: 'Automatic',
      from: FROM,
      recipients: SUMMARY_RECIPIENT_EMAIL || 'Not configured',
      frequency: 'Once for every published event',
      timing: `${formatHourLabel(SUMMARY_SEND_HOUR)} ${summaryTimeZoneLabel}, on the event day`,
      copyFields: getNotificationCopyFields('summary'),
      testAvailable: summaryTestAvailable,
      testHelp: summaryTestAvailable
        ? `Uses the current RSVP list for ${eventLabel}.`
        : 'Create an event before sending this test.'
    }
  ];
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function compareEventsByDateAsc(left, right) {
  return (
    left.event_date.localeCompare(right.event_date) ||
    Number(right.id || 0) - Number(left.id || 0)
  );
}

function compareEventsByDateDesc(left, right) {
  return (
    right.event_date.localeCompare(left.event_date) ||
    Number(right.id || 0) - Number(left.id || 0)
  );
}

function getDashboardEventOptions(allEvents, options = {}) {
  const events = Array.isArray(allEvents)
    ? allEvents.filter(event => event && event.event_date && !isTestEvent(event))
    : [];
  const todayKey = getDateKeyInTimeZone(options.referenceDate, options.timeZone);
  const upcomingEvents = events
    .filter(event => event.event_date >= todayKey)
    .sort(compareEventsByDateAsc);
  const pastEvents = events
    .filter(event => event.event_date < todayKey)
    .sort(compareEventsByDateDesc);

  return [...upcomingEvents, ...pastEvents];
}

function getDefaultProductionEvent(allEvents, options = {}) {
  return getDashboardEventOptions(allEvents, options)[0] || null;
}

function getEventById(eventId) {
  return applyManagedLocation(db.prepare(EVENT_SELECT_QUERY).get(eventId));
}

function listEvents() {
  return applyManagedLocations(db.prepare(EVENT_LIST_QUERY).all());
}

function listProductionEvents() {
  return listEvents().filter(event => !isTestEvent(event));
}

function listTestingEvents() {
  return listEvents().filter(isTestEvent);
}

function listEventsWithResponseStats() {
  return listEvents()
    .slice()
    .sort((left, right) => (
      left.event_date.localeCompare(right.event_date) ||
      Number(left.id) - Number(right.id)
    ))
    .map(event => {
      const { counts } = getRosterWithCounts(event.id);
      return {
        ...event,
        // yes/maybe/no and response_count are people counts.
        yes_count: counts.yes,
        maybe_count: counts.maybe,
        no_count: counts.no,
        response_count: counts.peopleResponded,
        people_count: counts.totalPeople,
        address_count: counts.addresses,
        addresses_responded: counts.addressesResponded,
        people_responded: counts.peopleResponded
      };
    });
}

function listLocations() {
  return db.prepare(`
    SELECT *
    FROM locations
    ORDER BY name ASC, id ASC
  `).all();
}

function listLocationsWithEventCounts() {
  return db.prepare(`
    SELECT
      l.*,
      COUNT(e.id) AS event_count
    FROM locations l
    LEFT JOIN events e ON e.location_id = l.id
    GROUP BY l.id
    ORDER BY l.name ASC, l.id ASC
  `).all().map(row => ({
    ...row,
    event_count: Number(row.event_count || 0)
  }));
}

function getLocationById(locationId) {
  return db.prepare('SELECT * FROM locations WHERE id = ?').get(locationId);
}

function parseEventId(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseLocationId(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseParticipantId(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseParticipantIdsInput(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.map(parseParticipantId).filter(Boolean);
}

// Participant forms carry the event the organizer was viewing so a
// mutation can redirect straight back to that same event. Accept the
// historic `selected_event_id`, the plain `event_id`/`eventId` names
// used by newer forms, and a query-string eventId.
function resolveSelectedEventId(req) {
  const body = (req && req.body) || {};
  const query = (req && req.query) || {};
  return parseEventId(body.selected_event_id)
    || parseEventId(body.event_id)
    || parseEventId(body.eventId)
    || parseEventId(query.eventId)
    || parseEventId(query.event_id);
}

function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

function normalizeText(value) {
  const trimmed = (value || '').trim();
  return trimmed ? trimmed : null;
}

function normalizeParticipantInput(body) {
  const email = normalizeEmail(body.email);
  const explicitName = (body.name || '').trim();
  const partyMemberSource = body.party_member_names !== undefined
    ? body.party_member_names
    : body.party_members;
  const partyMembers = parsePartyMembersInput(partyMemberSource, explicitName);
  const name = explicitName || buildParticipantDisplayName(partyMembers);

  return {
    name,
    email,
    partyMembers,
    partyMembersJson: serializeNames(partyMembers)
  };
}

function normalizeEventInput(body) {
  const publicSlug = parsePublicSlugInput(body.public_slug);

  return {
    title: normalizeText(body.title),
    public_slug: publicSlug.value,
    public_slug_error: publicSlug.error,
    event_date: (body.event_date || '').trim(),
    location_id: parseLocationId(body.location_id),
    location_name: normalizeText(body.location_name),
    location_address: normalizeLocationAddress(body.location_address),
    start_time: (body.start_time || '').trim(),
    end_time: (body.end_time || '').trim(),
    arrival_notes: normalizeText(body.arrival_notes),
    is_published: body.is_published ? 1 : 0,
    show_public_roster: body.show_public_roster ? 1 : 0
  };
}

const PUBLIC_SLUG_CONFLICT_MESSAGE = 'That custom event-page link ending is already in use, including any older redirected event links.';

function isValidEventDateValue(value) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value || '');
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 12);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function isValidEventTimeValue(value) {
  return /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value || '');
}

function getEventValidationDetails(eventInput) {
  const fieldErrors = {};

  if (!eventInput.title) fieldErrors.title = 'Title is required.';
  if (!eventInput.event_date) fieldErrors.event_date = 'Date is required.';
  if (!(eventInput.location_id || eventInput.location_name)) {
    fieldErrors.location_id = 'Choose a saved location.';
  }
  if (!eventInput.start_time) fieldErrors.start_time = 'Start time is required.';
  if (!eventInput.end_time) fieldErrors.end_time = 'End time is required.';

  if (Object.keys(fieldErrors).length > 0) {
    return {
      message: 'Title, date, location, and start/end time are required.',
      field: Object.keys(fieldErrors)[0],
      fieldErrors
    };
  }

  if (!isValidEventDateValue(eventInput.event_date)) {
    const message = 'Enter a valid date.';
    return { message, field: 'event_date', fieldErrors: { event_date: message } };
  }

  if (!isValidEventTimeValue(eventInput.start_time)) {
    const message = 'Enter a valid start time.';
    return { message, field: 'start_time', fieldErrors: { start_time: message } };
  }

  if (!isValidEventTimeValue(eventInput.end_time)) {
    const message = 'Enter a valid end time.';
    return { message, field: 'end_time', fieldErrors: { end_time: message } };
  }

  if (eventInput.end_time <= eventInput.start_time) {
    const message = 'End time must be after start time.';
    return { message, field: 'end_time', fieldErrors: { end_time: message } };
  }

  if (eventInput.public_slug_error) {
    return {
      message: eventInput.public_slug_error,
      field: 'public_slug',
      fieldErrors: { public_slug: eventInput.public_slug_error }
    };
  }

  return { message: null, field: null, fieldErrors };
}

function getEventValidationError(eventInput) {
  return getEventValidationDetails(eventInput).message;
}

function getRawEventFormString(body, fieldName) {
  const value = body ? body[fieldName] : '';
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : '';
  return value === null || value === undefined ? '' : String(value);
}

// Capture the organizer's raw submitted values so a validation failure can
// re-render the same form with every edit intact (PRG + session draft,
// cleared on the render that consumes it). Raw values are used on purpose:
// a 1-character attempted slug must come back exactly as typed, not as the
// normalized (null) slug that failed validation.
function buildEventFormDraftValues(body) {
  return {
    title: getRawEventFormString(body, 'title'),
    public_slug: getRawEventFormString(body, 'public_slug'),
    event_date: getRawEventFormString(body, 'event_date'),
    location_id: getRawEventFormString(body, 'location_id'),
    location_name: getRawEventFormString(body, 'location_name'),
    location_address: getRawEventFormString(body, 'location_address'),
    start_time: getRawEventFormString(body, 'start_time'),
    end_time: getRawEventFormString(body, 'end_time'),
    arrival_notes: getRawEventFormString(body, 'arrival_notes'),
    is_published: body && body.is_published ? 1 : 0,
    show_public_roster: body && body.show_public_roster ? 1 : 0
  };
}

function storeEventFormDraft(req, draft) {
  if (req.session) {
    req.session.eventFormDraft = draft;
    req.session.flash = { type: 'error', message: draft.error };
  }
}

function failEventForm(req, res, options) {
  const draft = {
    kind: options.kind,
    eventId: options.eventId || null,
    values: buildEventFormDraftValues(req.body),
    error: options.error,
    fieldErrors: options.fieldErrors || {}
  };
  storeEventFormDraft(req, draft);
  return res.redirect(options.redirectPath);
}

function takeEventFormDraft(req, kind, eventId = null) {
  const draft = req.session && req.session.eventFormDraft;
  if (!draft || draft.kind !== kind) return null;
  if (eventId !== null && eventId !== undefined && Number(draft.eventId) !== Number(eventId)) {
    return null;
  }

  delete req.session.eventFormDraft;
  return draft;
}

function clearEventFormDraft(req) {
  if (req.session) {
    delete req.session.eventFormDraft;
  }
}

// Overlay attempted values on the saved event (or a blank base for create)
// so the re-rendered form shows exactly what the organizer typed. Saved
// location name/address are only used as the legacy fallback when the
// submitted form carried no location_name/address of its own.
function buildEventFormDisplayEvent(existingEvent, draftValues) {
  const base = existingEvent || {};
  return {
    ...base,
    title: draftValues.title,
    public_slug: draftValues.public_slug,
    event_date: draftValues.event_date,
    location_id: draftValues.location_id === '' ? null : draftValues.location_id,
    location_name: draftValues.location_name || base.location_name || null,
    location_address: draftValues.location_address || base.location_address || null,
    start_time: draftValues.start_time,
    end_time: draftValues.end_time,
    arrival_notes: draftValues.arrival_notes,
    notes: draftValues.arrival_notes,
    is_published: draftValues.is_published,
    show_public_roster: draftValues.show_public_roster
  };
}

function getBulkScheduleTargetYear(todayKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayKey || '');
  if (!match) {
    return Number(getDateKeyInTimeZone().slice(0, 4));
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return Number(getDateKeyInTimeZone().slice(0, 4));
  }

  const currentMonthFourthSaturday = getFourthSaturdayDateKey(year, month - 1);
  if (month === 12 && currentMonthFourthSaturday < todayKey) {
    return year + 1;
  }

  return year;
}

function resolveBulkScheduleYear(requestedYear, todayKey) {
  const currentYear = Number(String(todayKey || '').slice(0, 4)) || Number(getDateKeyInTimeZone().slice(0, 4));
  const minBulkYear = currentYear;
  const maxBulkYear = currentYear + 5;
  const defaultBulkYear = getBulkScheduleTargetYear(todayKey);
  const candidate = typeof requestedYear === 'string' && requestedYear.trim() !== ''
    ? Number(requestedYear.trim())
    : requestedYear;

  const bulkScheduleYear = Number.isInteger(candidate) && candidate >= minBulkYear && candidate <= maxBulkYear
    ? candidate
    : defaultBulkYear;

  return {
    bulkScheduleYear,
    defaultBulkYear,
    minBulkYear,
    maxBulkYear,
    currentYear
  };
}

function normalizeBulkScheduleDates(value) {
  const values = Array.isArray(value)
    ? value
    : (value === undefined || value === null ? [] : [value]);

  const dates = values
    .map(entry => {
      const trimmed = String(entry || '').trim();
      if (!isValidEventDateValue(trimmed)) return null;
      const parts = trimmed.split('-').map(Number);
      const padded = `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`;
      return isValidEventDateValue(padded) ? padded : null;
    })
    .filter(Boolean);

  return [...new Set(dates)].sort();
}

function buildBulkScheduleFormDraftValues(body) {
  return {
    title: getRawEventFormString(body, 'title'),
    location_id: getRawEventFormString(body, 'location_id'),
    start_time: getRawEventFormString(body, 'start_time'),
    end_time: getRawEventFormString(body, 'end_time'),
    arrival_notes: getRawEventFormString(body, 'arrival_notes'),
    year: getRawEventFormString(body, 'year'),
    event_dates: normalizeBulkScheduleDates(body ? body.event_dates : undefined)
  };
}

function failBulkScheduleForm(req, res, options) {
  const draft = {
    kind: 'events-bulk',
    eventId: null,
    values: buildBulkScheduleFormDraftValues(req.body),
    error: options.error,
    fieldErrors: options.fieldErrors || {}
  };
  storeEventFormDraft(req, draft);
  return res.redirect(`/admin/events?year=${options.year}#bulk-schedule`);
}

function getParticipantValidationError(participantInput) {
  if (!participantInput.email || participantInput.partyMembers.length === 0) {
    return 'Email and at least one invitee name are required.';
  }

  return getPartyMembersValidationError(participantInput.partyMembers);
}

function normalizeLocationInput(body) {
  const address = normalizeLocationAddress(body.address);

  return {
    name: normalizeText(body.name),
    address,
    map_embed_url: buildLocationMapEmbedUrl(address),
    map_link_url: buildLocationMapLinkUrl(address)
  };
}

function getLocationValidationError(locationInput) {
  if (!(locationInput.name && locationInput.address)) {
    return 'Location name and address are required.';
  }

  return null;
}

function resolveEventLocationDetails(eventInput, existingEvent = null) {
  if (eventInput.location_id) {
    const location = getLocationById(eventInput.location_id);
    if (!location) {
      return { error: 'That saved location no longer exists. Choose another one.' };
    }

    return {
      location_id: location.id,
      location_name: location.name,
      location_address: normalizeLocationAddress(location.address),
      location_image: location.location_image || null,
      map_embed_url: location.map_embed_url || null,
      map_link_url: location.map_link_url || null
    };
  }

  const fallbackAddress = eventInput.location_address || (existingEvent ? existingEvent.location_address : null);

  return {
    location_id: existingEvent ? existingEvent.location_id : null,
    location_name: eventInput.location_name || (existingEvent ? existingEvent.location_name : null),
    location_address: fallbackAddress,
    location_image: existingEvent ? existingEvent.location_image : null,
    map_embed_url: buildLocationMapEmbedUrl(fallbackAddress) || (existingEvent ? existingEvent.map_embed_url : null),
    map_link_url: buildLocationMapLinkUrl(fallbackAddress) || (existingEvent ? existingEvent.map_link_url : null)
  };
}

function isPublicSlugUniqueConstraint(error) {
  return Boolean(error && (
    error.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
  ));
}

function getUploadedFilename(files, fieldName) {
  return files && files[fieldName] && files[fieldName][0]
    ? files[fieldName][0].filename
    : null;
}

function getUploadedFilenames(files) {
  if (!files) return [];

  return Object.values(files)
    .flat()
    .map(file => file && file.filename)
    .filter(Boolean);
}

function removeUploadedFile(filename) {
  if (!filename) return;

  const filepath = path.join(uploadsDir, filename);
  try {
    fs.unlinkSync(filepath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`Unable to remove upload ${filename}:`, error.message);
    }
  }
}

function cleanupUploadedFiles(files) {
  for (const filename of getUploadedFilenames(files)) {
    removeUploadedFile(filename);
  }
}

// Wrap locationUpload so multer errors (non-image file, >8MB, unexpected
// field) flash and redirect instead of falling through to the 500 handler,
// and any file multer managed to write before failing is removed.
function handleLocationUpload(req, res, next) {
  locationUpload(req, res, error => {
    if (!error) {
      return next();
    }

    cleanupUploadedFiles(req.files);
    if (!hasValidCsrfToken(req)) {
      return sendCsrfForbidden(req, res);
    }
    if (req.session) {
      req.session.flash = error.code === 'LIMIT_FILE_SIZE'
        ? 'That image is too large. Please choose an image under 8 MB.'
        : error.message === 'Only image files are allowed.'
          ? 'Only image files are allowed.'
          : 'Unable to upload that file. Please try a different image.';
    }
    return res.redirect('/admin/locations');
  });
}

// Server-level CSRF validation is deferred for these multipart routes
// until multer has parsed req.body (see middleware/csrf.js). Run
// validateCsrfToken immediately after locationUpload, before any DB
// write or handler logic. The pre-check only exists so a failed token
// can remove the just-uploaded file before the 403 is sent, leaving
// zero orphan files and zero DB changes.
function validateCsrfTokenAfterLocationUpload(req, res, next) {
  if (!hasValidCsrfToken(req)) {
    cleanupUploadedFiles(req.files);
    return sendCsrfForbidden(req, res);
  }
  return validateCsrfToken(req, res, next);
}

function countUploadedFileReferences(filename, options = {}) {
  if (!filename) return 0;

  const locationRef = options.excludeLocationId
    ? db.prepare(`
      SELECT COUNT(*) AS count
      FROM locations
      WHERE location_image = ? AND id != ?
    `).get(filename, options.excludeLocationId)
    : db.prepare(`
      SELECT COUNT(*) AS count
      FROM locations
      WHERE location_image = ?
    `).get(filename);

  const eventRef = db.prepare(`
    SELECT COUNT(*) AS count
    FROM events
    WHERE location_image = ?
  `).get(filename);

  return Number(locationRef.count || 0) + Number(eventRef.count || 0);
}

function removeUploadedFileIfUnused(filename, options = {}) {
  if (!filename) return;

  if (countUploadedFileReferences(filename, options) === 0) {
    removeUploadedFile(filename);
  }
}

function countEventMapImageReferences(filename, options = {}) {
  if (!filename) return 0;

  const row = options.excludeEventId
    ? db.prepare(`
      SELECT COUNT(*) AS count
      FROM events
      WHERE map_image = ? AND id != ?
    `).get(filename, options.excludeEventId)
    : db.prepare(`
      SELECT COUNT(*) AS count
      FROM events
      WHERE map_image = ?
    `).get(filename);

  return Number(row.count || 0);
}

function removeEventMapImageIfUnused(filename, options = {}) {
  if (!filename) return;

  if (countEventMapImageReferences(filename, options) === 0) {
    removeUploadedFile(filename);
  }
}

function resolveUpdatedImage(existingFilename, uploadedFilename, removeRequested) {
  const nextFilename = uploadedFilename || (removeRequested ? null : existingFilename);
  const replacedFilename = existingFilename && existingFilename !== nextFilename
    ? existingFilename
    : null;

  return { nextFilename, replacedFilename };
}

function getParticipantByEmail(email) {
  return db.prepare('SELECT * FROM participants WHERE email = ? COLLATE NOCASE').get(email);
}

function createOrReactivateParticipantRecord(participantInput) {
  const existing = getParticipantByEmail(participantInput.email);
  if (existing) {
    if (existing.active) {
      return {
        participant: existing,
        status: 'existing-active'
      };
    }

    db.prepare(`
      UPDATE participants
      SET name = ?, party_members = ?, active = 1
      WHERE id = ?
    `).run(participantInput.name, participantInput.partyMembersJson, existing.id);

    return {
      participant: getParticipantById(existing.id),
      status: 'reactivated'
    };
  }

  const token = uuidv4();
  const result = db.prepare(`
    INSERT INTO participants (name, email, rsvp_token, party_members)
    VALUES (?, ?, ?, ?)
  `).run(
    participantInput.name,
    participantInput.email,
    token,
    participantInput.partyMembersJson
  );

  return {
    participant: getParticipantById(result.lastInsertRowid),
    status: 'created'
  };
}

function getParticipantById(participantId) {
  return db.prepare(`
    SELECT *
    FROM participants
    WHERE id = ? AND active = 1
  `).get(participantId);
}

function getRosterWithCounts(eventId) {
  const roster = db.prepare(`
    SELECT p.id, p.name, p.email, p.rsvp_token, p.party_members,
           r.status, r.comment, r.change_count, r.responded_at, r.updated_at, r.attendee_names
    FROM participants p
    LEFT JOIN responses r ON r.participant_id = p.id AND r.event_id = ?
    WHERE p.active = 1
    ORDER BY p.name ASC
  `).all(eventId).map(buildPartyResponseView);

  const individualCounts = getIndividualCounts(roster);
  // yes/no/maybe/none are people counts (one per household member).
  // addresses/addressesResponded are household-address counts: one roster
  // entry answered once, however many people it covers.
  const counts = {
    yes: individualCounts.yes,
    no: individualCounts.no,
    maybe: individualCounts.maybe,
    none: individualCounts.pending,
    addresses: individualCounts.addresses,
    addressesResponded: individualCounts.addressesResponded,
    addressesPending: individualCounts.addressesPending,
    totalPeople: individualCounts.totalPeople,
    totalAddresses: individualCounts.totalAddresses,
    peopleResponded: individualCounts.peopleResponded,
    respondedAddresses: individualCounts.respondedAddresses
  };

  return { roster, counts };
}

function listActiveParticipants() {
  return db.prepare(`
    SELECT id, name, email, created_at, party_members
    FROM participants
    WHERE active = 1
    ORDER BY name ASC
  `).all();
}

function listActiveParticipantsForEvent(eventId) {
  const responseByParticipantId = eventId
    ? new Map(getRosterWithCounts(eventId).roster.map(entry => [entry.id, entry]))
    : new Map();

  return listActiveParticipants().map(participant => ({
    ...participant,
    partyMembers: getParticipantPartyMembers(participant),
    currentResponse: responseByParticipantId.get(participant.id) || null
  }));
}

function getInvitePreviewParticipant(participants, participantId) {
  const parsedParticipantId = parseParticipantId(participantId);
  if (!parsedParticipantId) {
    return participants[0] || null;
  }

  return participants.find(entry => entry.id === parsedParticipantId) || participants[0] || null;
}

function resolveQuickInviteParticipants(rawParticipantIds, options = {}) {
  const maxRecipients = Number.isInteger(options.maxRecipients) && options.maxRecipients > 0
    ? options.maxRecipients
    : QUICK_INVITE_RECIPIENT_LIMIT;
  const participantIds = parseParticipantIdsInput(rawParticipantIds);

  if (participantIds.length === 0) {
    return {
      participants: [],
      error: `Choose 1-${maxRecipients} active participant${maxRecipients === 1 ? '' : 's'} to invite.`
    };
  }

  if (participantIds.length > maxRecipients) {
    return {
      participants: [],
      error: `Choose no more than ${maxRecipients} active participants at a time.`
    };
  }

  if (new Set(participantIds).size !== participantIds.length) {
    return {
      participants: [],
      error: 'Choose different participants before sending invites.'
    };
  }

  const participants = participantIds.map(getParticipantById);
  if (participants.some(participant => !participant)) {
    return {
      participants: [],
      error: 'One or more selected participants are no longer active.'
    };
  }

  return { participants, error: null };
}

function listRecentResponses(roster, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0
    ? options.limit
    : 5;

  return (Array.isArray(roster) ? roster : [])
    .filter(entry => entry && entry.status)
    .slice()
    .sort((left, right) => (
      String(right.updated_at || '').localeCompare(String(left.updated_at || '')) ||
      String(left.name || '').localeCompare(String(right.name || ''))
    ))
    .slice(0, limit);
}

const ALLOWED_PATHS = [
  'dashboard',
  'events',
  'participants',
  'locations',
  'testing',
  'roster',
  'stats',
  'login',
  '',
];

function safeRedirect(req, rawPath, fallbackPath) {
  const host = req.get('host') || '';
  let redirectPath = (rawPath || '').trim();

  if (!redirectPath || redirectPath.length > 2000) {
    return fallbackPath;
  }

  if (/[\r\n]/.test(redirectPath)) {
    return fallbackPath;
  }

  if (redirectPath.startsWith('http://') || redirectPath.startsWith('https://') || redirectPath.startsWith('//')) {
    return fallbackPath;
  }

  const normalized = redirectPath.replace(/^\//, '').split(/[?#]/)[0];
  const root = normalized.split('/')[0];

  if (!ALLOWED_PATHS.includes(root)) {
    return fallbackPath;
  }

  return redirectPath;
}

function buildDashboardRedirect(eventId) {
  return eventId ? `/admin/dashboard?eventId=${eventId}` : '/admin/dashboard';
}

function buildEventEditPath(eventId) {
  return `/admin/event/${eventId}/edit`;
}

function buildInvitePreviewPath(eventId, participantId = null) {
  const normalizedParticipantId = parseParticipantId(participantId);
  const query = normalizedParticipantId
    ? `?participantId=${normalizedParticipantId}`
    : '';
  return `/admin/event/${eventId}/invite-preview${query}`;
}

function buildAdminPreviewPath(eventId, participantId) {
  return `/admin/event/${eventId}/preview?participantId=${encodeURIComponent(participantId)}`;
}

function allowSameOriginFraming(res) {
  res.set('X-Frame-Options', 'SAMEORIGIN');
  const existingCsp = res.get('Content-Security-Policy');
  if (existingCsp) {
    const withoutFrameAncestors = existingCsp
      .split(';')
      .map(directive => directive.trim())
      .filter(directive => directive && !/^frame-ancestors\s/i.test(directive))
      .join('; ');
    res.set('Content-Security-Policy', `${withoutFrameAncestors}; frame-ancestors 'self'`);
  } else {
    res.set('Content-Security-Policy', "frame-ancestors 'self'");
  }
}

function buildInviteStatusPath(eventId) {
  return `/admin/event/${eventId}/invite-status`;
}

function buildReminderSchedulePath(eventId) {
  return `/admin/event/${eventId}/schedule-reminder`;
}

function buildParticipantsRedirect(eventId) {
  return eventId ? `/admin/participants?eventId=${eventId}` : '/admin/participants';
}

function resolveRosterOrParticipantsRedirect(req, selectedEventId) {
  const returnTo = req.body && typeof req.body.return_to === 'string'
    ? req.body.return_to.trim()
    : '';
  if (returnTo === 'roster') return '/admin/roster';
  return buildParticipantsRedirect(selectedEventId);
}

function buildQuickInviteRedirect(eventId) {
  return `${buildEventEditPath(eventId)}#quick-invite`;
}

function buildEventsRedirect(options = {}) {
  const searchParams = new URLSearchParams();
  if (options.createDate) {
    searchParams.set('createDate', options.createDate);
  }

  const query = searchParams.toString();
  return query ? `/admin/events?${query}` : '/admin/events';
}

function buildEventsCreateRedirect(dateKey) {
  return `${buildEventsRedirect({ createDate: dateKey })}#scheduled-${dateKey}`;
}

function shouldReturnToEvents(body) {
  return body && body.return_to === 'events';
}

function shouldReturnToTesting(body) {
  return body && body.return_to === 'testing';
}

function buildTestingRedirect(eventId, participantId) {
  const searchParams = new URLSearchParams();
  const normalizedEventId = parseEventId(eventId);
  const normalizedParticipantId = parseParticipantId(participantId);

  if (normalizedEventId) {
    searchParams.set('eventId', String(normalizedEventId));
  }
  if (normalizedParticipantId) {
    searchParams.set('participantId', String(normalizedParticipantId));
  }

  const query = searchParams.toString();
  return query ? `/admin/testing?${query}` : '/admin/testing';
}

function getInviteStatusTone(group) {
  if (group === 'delivered') return 'pill-yes';
  if (group === 'issue') return 'pill-no';
  if (group === 'pending') return 'pill-maybe';
  if (group === 'unknown') return 'pill-unknown';
  return 'pill-none';
}

function isAmbiguousInviteSendError(error) {
  // SMTP2GO timeouts / transport errors / 5xx / incomplete responses set
  // `ambiguous` (the provider may have accepted the send). A blocked
  // duplicate throws `email_delivery_ambiguous_error` instead, which is
  // likewise an uncertain outcome, not a confirmed rejection.
  return Boolean(error && (error.ambiguous || error.name === 'email_delivery_ambiguous_error'));
}

function buildBulkInviteReceipt({ accepted = 0, unknown = 0, failed = 0 } = {}) {
  const parts = [];
  if (accepted > 0 || (unknown === 0 && failed === 0)) {
    parts.push(`${accepted} accepted by provider`);
  }
  if (unknown > 0) {
    parts.push(`${unknown} outcome unknown (check Invite Delivery before resending)`);
  }
  if (failed > 0) {
    parts.push(`${failed} failed`);
  }
  return `Invites processed: ${parts.join(', ')}.`;
}

function getParticipantResponseTone(response) {
  if (!response || !response.status) return 'pill-none';
  if (response.status === 'yes') return 'pill-yes';
  if (response.status === 'no') return 'pill-no';
  if (response.status === 'maybe') return 'pill-maybe';
  return 'pill-none';
}

function getParticipantResponseLabel(response) {
  if (!response || !response.status) return 'No response';
  if (response.status === 'yes') return 'Yes';
  if (response.status === 'no') return 'No';
  if (response.status === 'maybe') return 'Maybe';
  return 'No response';
}

function getParticipantResponseDetail(response) {
  if (!response || !response.status) {
    return 'No one has replied yet.';
  }

  if (response.status === 'yes') {
    const attending = response.attendeeNames.length > 0
      ? `Attending: ${response.attendeeNames.join(', ')}.`
      : 'Attending details unavailable.';
    const declined = response.declinedNames.length > 0
      ? ` Not attending: ${response.declinedNames.join(', ')}.`
      : '';
    return `${attending}${declined}`;
  }

  if (response.status === 'maybe') {
    return `Maybe: ${response.partyMembers.join(', ')}.`;
  }

  if (response.status === 'no') {
    return `Not attending: ${response.partyMembers.join(', ')}.`;
  }

  return 'No one has replied yet.';
}

function formatResponseUpdatedAt(timestamp) {
  if (!timestamp) return '';

  const date = new Date(`${timestamp}Z`);
  if (Number.isNaN(date.getTime())) return '';

  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function formatInviteSentAt(timestamp) {
  if (!timestamp) return 'Not found';

  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'Not found';

  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function buildInviteTargetMessage(participants) {
  return formatNameList(
    (Array.isArray(participants) ? participants : [])
      .map(participant => participant && participant.name)
      .filter(Boolean)
  );
}

function getDateKeyInTimeZone(referenceDate = new Date(), timeZone = process.env.EVENT_TIMEZONE || 'America/New_York') {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = formatter.formatToParts(referenceDate).reduce((accumulator, part) => {
    if (part.type !== 'literal') {
      accumulator[part.type] = part.value;
    }
    return accumulator;
  }, {});

  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shouldForceFutureEventDraft(eventInput, options = {}) {
  if (!eventInput || !eventInput.event_date || !Number(eventInput.is_published)) {
    return false;
  }

  return eventInput.event_date > getDateKeyInTimeZone(options.referenceDate, options.timeZone);
}

function getSafeTestEventDate(sourceEventDate) {
  const todayKey = getDateKeyInTimeZone();
  if (sourceEventDate && sourceEventDate > todayKey) {
    return sourceEventDate;
  }

  return getDateKeyInTimeZone(new Date(Date.now() + 14 * 24 * 60 * 60 * 1000));
}

function isTestEvent(event) {
  return Boolean(event && String(event.title || '').trim().startsWith(TEST_EVENT_PREFIX));
}

function autoPublishEventIfDraft(event) {
  if (!event || isTestEvent(event) || Number(event.is_published)) return false;
  db.prepare('UPDATE events SET is_published = 1 WHERE id = ?').run(event.id);
  event.is_published = 1;
  return true;
}

function buildTestEventTitle(event) {
  const sourceTitle = event
    ? getEventTitle(event).replace(/^\[TEST\]\s*/i, '').trim()
    : 'Dunedin Euchre Night';
  return `${TEST_EVENT_PREFIX} ${sourceTitle}`;
}

function getTestingEvent(allEvents, requestedEventId) {
  if (requestedEventId) {
    const event = getEventById(requestedEventId);
    return event && isTestEvent(event) ? event : null;
  }

  const testEvent = allEvents.find(isTestEvent);
  return testEvent || allEvents[0] || null;
}

function getTestingParticipant(requestedParticipantId) {
  const participantId = parseParticipantId(requestedParticipantId);
  if (participantId) return getParticipantById(participantId);

  const participants = listActiveParticipants();
  if (participants.length === 0) {
    return null;
  }

  const preferredParticipant = participants.find(participant => (
    normalizeEmail(participant.email) === DEFAULT_TESTING_PARTICIPANT_EMAIL
  ));
  const selectedParticipant = preferredParticipant || participants[0];
  return getParticipantById(selectedParticipant.id);
}

// ── GET /admin ───────────────────────────────────────────────
router.get('/', (req, res) => {
  if (isAdminAuthenticated(req)) {
    return res.redirect('/admin/dashboard');
  }
  res.render('admin/login', { error: null, sent: false });
});

// ── POST /admin/request-link ─────────────────────────────────
router.post('/request-link', magicLinkLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);

  await applyLoginBackoff(req);

  // Always show "sent" regardless of whether email matches (no enumeration)
  if (!ADMIN_EMAILS.includes(email)) {
    recordLoginFailure(req);
    return res.render('admin/login', { error: null, sent: true });
  }

  const token = uuidv4();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO admin_tokens (token, expires_at, used) VALUES (?, ?, 0)')
    .run(token, expiresAt);

  try {
    await sendMagicLink(email, token);
  } catch (err) {
    console.error('Failed to send magic link:', err);
  }

  res.render('admin/login', { error: null, sent: true });
});

// ── GET /admin/auth/:token ───────────────────────────────────
router.get('/auth/:token', (req, res) => {
  const row = db.prepare(`
    SELECT * FROM admin_tokens
    WHERE token = ? AND used = 0 AND expires_at > datetime('now')
  `).get(req.params.token);

  if (!row) {
    return res.render('admin/login', {
      error: 'This sign-in link has expired or already been used. Please request a new one.',
      sent: false
    });
  }

  db.prepare('UPDATE admin_tokens SET used = 1 WHERE token = ?').run(row.token);

  req.session.regenerate(function(err) {
    if (err) {
      console.error('Session regeneration failed:', err);
      return res.render('admin/login', {
        error: 'Something went wrong. Please request a new sign-in link.',
        sent: false
      });
    }

    recordLoginSuccess(req);
    req.session.adminAuthenticated = true;
    res.redirect('/admin/dashboard');
  });
});


// ── GET /admin/dashboard ─────────────────────────────────────
router.get('/dashboard', requireAdmin, (req, res) => {
  const requestedEventId = parseEventId(req.query.eventId);
  const allEvents = listProductionEvents();
  const dashboardEventOptions = getDashboardEventOptions(allEvents);
  const locations = listLocationsWithEventCounts();
  const requestedRawEvent = requestedEventId ? getEventById(requestedEventId) : null;
  if (requestedRawEvent && isTestEvent(requestedRawEvent)) {
    return res.redirect(buildTestingRedirect(requestedRawEvent.id));
  }
  const event = requestedEventId
    ? requestedRawEvent
    : (dashboardEventOptions[0] || null);
  const todayKey = getDateKeyInTimeZone();
  const hasUpcomingEvent = dashboardEventOptions.some(item => item.event_date >= todayKey);
  const isSelectedEventPast = Boolean(event && event.event_date < todayKey);
  const bulkScheduleTargetYear = getBulkScheduleTargetYear(todayKey);
  const inviteParticipants = listActiveParticipants();

  if (requestedEventId && !event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  if (event && String(req.query.edit || '') === '1') {
    return res.redirect(buildEventEditPath(event.id));
  }

  let roster = [];
  let counts = { yes: 0, no: 0, maybe: 0, none: 0 };
  let publicSlugHistory = [];
  let previousPublicSlugs = [];
  let recentResponses = [];

  if (event) {
    ({ roster, counts } = getRosterWithCounts(event.id));
    publicSlugHistory = listEventPublicSlugs(event.id);
    previousPublicSlugs = publicSlugHistory.filter(entry => !Number(entry.is_current));
    recentResponses = listRecentResponses(roster, { limit: 5 });
  }

  const eventFormDraft = takeEventFormDraft(req, 'create');
  const createFormEvent = eventFormDraft
    ? buildEventFormDisplayEvent(null, eventFormDraft.values)
    : null;

  const dashboardSchedule = buildMonthlyEventHistory(allEvents, { monthsAhead: 3 });
  const upcomingDashboardEntries = dashboardSchedule.upcomingEntries.slice(0, 3);
  const rosterPreview = inviteParticipants.slice(0, 5);
  const locationHighlights = locations
    .slice()
    .sort((left, right) => (
      Number(right.event_count || 0) - Number(left.event_count || 0) ||
      left.name.localeCompare(right.name)
    ))
    .slice(0, 3);

  // Local SQLite history only: never call the live delivery API on dashboard load.
  const invitationDeliveries = event ? listEventInvitationDeliveries(event.id) : [];
  const invitedAddressCount = new Set(
    invitationDeliveries
      .map(row => String(row.recipient_email || '').trim().toLowerCase())
      .filter(Boolean)
  ).size;
  const hasInvitesSent = invitedAddressCount > 0;
  const reminderSummary = event ? getEventReminderSummary(event.id) : null;
  const reminderStatusLabel = getReminderStatusLabel(reminderSummary);
  const hasActiveReminder = Boolean(reminderSummary && (reminderSummary.pending > 0 || reminderSummary.processing > 0 || reminderSummary.sent > 0));
  const hasFailedReminder = Boolean(reminderSummary && reminderSummary.failed > 0);
  let reminderSchedule = null;
  if (event) {
    try {
      reminderSchedule = getDefaultReminderSchedule(event);
    } catch {
      reminderSchedule = null;
    }
  }
  const reminderScheduleFormatted = reminderSchedule ? formatReminderTimestamp(reminderSchedule.scheduledAt) : '';
  const reminderWindowPassed = Boolean(isSelectedEventPast || (reminderSchedule && Date.parse(reminderSchedule.scheduledAt) <= Date.now()));
  const hasReminderScheduled = hasActiveReminder;

  res.render('admin/dashboard', {
    event,
    roster,
    counts,
    // Today's active list as addresses + people, never as "invited" players:
    // nobody has necessarily been sent an invite for this event yet.
    activeAudience: getAudienceCounts(inviteParticipants),
    formatAddressReplySummary,
    formatPeopleLabel,
    formatPeopleSummary,
    locations,
    inviteParticipants,
    rosterPreview,
    locationHighlights,
    recentResponses,
    upcomingDashboardEntries,
    publicSlugHistory,
    previousPublicSlugs,
    allEvents: dashboardEventOptions,
    selectedEventId: event ? event.id : null,
    formatEventDate,
    formatShortEventDate,
    formatTime,
    getEventTitle,
    getArrivalNotes,
    isEventPublished,
    isPublicRosterVisible,
    buildPublicEventPath,
    buildEventEditPath,
    baseUrl: BASE_URL,
    createFormEvent,
    createFormFieldErrors: eventFormDraft ? eventFormDraft.fieldErrors : {},
    createFormVisible: Boolean(eventFormDraft),
    hasUpcomingEvent,
    isSelectedEventPast,
    bulkScheduleTargetYear,
    invitationDeliveries,
    invitedAddressCount,
    hasInvitesSent,
    reminderSummary,
    reminderStatusLabel,
    reminderScheduleFormatted,
    hasReminderScheduled,
    hasActiveReminder,
    hasFailedReminder,
    reminderWindowPassed,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── POST /admin/event/:id/publish ───────────────────────────
router.post('/event/:id/publish', requireAdmin, (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  if (isTestEvent(event)) {
    return res.redirect(buildTestingRedirect(event.id));
  }

  db.prepare('UPDATE events SET is_published = 1 WHERE id = ?').run(event.id);
  req.session.flash = 'Game page published. Invited guests who opened their personal RSVP link can now view it. No emails were sent.';
  return res.redirect(buildDashboardRedirect(event.id));
});

// ── GET /admin/notifications ────────────────────────────────
router.get('/notifications', requireAdmin, (req, res) => {
  const event = getDefaultProductionEvent(listProductionEvents());
  const participant = listActiveParticipants()[0] || null;

  res.render('admin/notifications', {
    notifications: getEmailNotificationDefinitions({ event, participant }),
    copy: getNotificationCopy(),
    maxCopyLength: MAX_NOTIFICATION_COPY_LENGTH,
    adminRecipientCount: ADMIN_EMAILS.length,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── POST /admin/notifications/copy ──────────────────────────
router.post('/notifications/copy', requireAdmin, (req, res) => {
  const type = String(req.body.notification_type || '').trim();
  const copyKeys = NOTIFICATION_COPY_KEYS[type];
  if (!copyKeys) {
    req.session.flash = 'That email notification was not found.';
    return res.redirect('/admin/notifications');
  }

  const copyInput = Object.fromEntries(
    copyKeys
      .filter(key => Object.prototype.hasOwnProperty.call(req.body, key))
      .map(key => [key, req.body[key]])
  );
  const validationError = getNotificationCopyValidationError(copyInput);
  if (validationError) {
    req.session.flash = validationError;
    return res.redirect(`/admin/notifications#notification-${type}`);
  }

  updateNotificationCopy(copyInput);
  writeAuditLog('update-notification-copy', {
    notificationType: type,
    fields: Object.keys(copyInput)
  }, req);
  req.session.flash = `${TEST_NOTIFICATION_NAMES[type]} wording updated. Future emails will use the new copy.`;
  res.redirect(`/admin/notifications#notification-${type}`);
});

// ── POST /admin/notifications/reset-copy ────────────────────
router.post('/notifications/reset-copy', requireAdmin, (req, res) => {
  const type = String(req.body.notification_type || '').trim();
  const copyKeys = NOTIFICATION_COPY_KEYS[type];
  if (!copyKeys) {
    req.session.flash = 'That email notification was not found.';
    return res.redirect('/admin/notifications');
  }

  resetNotificationCopy(copyKeys);
  writeAuditLog('reset-notification-copy', { notificationType: type }, req);
  req.session.flash = `${TEST_NOTIFICATION_NAMES[type]} wording restored to the defaults.`;
  res.redirect(`/admin/notifications#notification-${type}`);
});

// ── POST /admin/notifications/:type/test ────────────────────
router.post('/notifications/:type/test', requireAdmin, async (req, res) => {
  const type = String(req.params.type || '').trim();
  if (!NOTIFICATION_COPY_KEYS[type]) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Email notification not found.</h1>');
  }

  const event = getDefaultProductionEvent(listProductionEvents());
  const participant = listActiveParticipants()[0] || null;
  const roster = event ? getRosterWithCounts(event.id).roster : [];

  try {
    const result = await sendNotificationTest(type, ADMIN_EMAILS, {
      event,
      participant,
      roster,
      copy: getNotificationCopy()
    });
    const recipientLabel = result.recipients.length === 1
      ? 'the configured admin address'
      : `all ${result.recipients.length} configured admin addresses`;
    req.session.flash = `Test ${result.name} sent to ${recipientLabel}.`;
    writeAuditLog('send-notification-test', {
      notificationType: type,
      recipientCount: result.recipients.length,
      eventId: event ? event.id : null
    }, req);
  } catch (error) {
    console.error('Failed to send notification test.', error.message);
    req.session.flash = `Unable to send the test email: ${error.message}`;
  }

  res.redirect(`/admin/notifications#notification-${type}`);
});

// ── GET /admin/event/:id/edit ───────────────────────────────
router.get('/event/:id/edit', requireAdmin, (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }
  if (isTestEvent(event)) {
    return res.redirect(buildTestingRedirect(event.id));
  }

  const locations = listLocationsWithEventCounts();
  const inviteParticipants = listActiveParticipantsForEvent(event.id);
  const { counts } = getRosterWithCounts(event.id);
  const publicSlugHistory = listEventPublicSlugs(event.id);
  const previousPublicSlugs = publicSlugHistory.filter(entry => !Number(entry.is_current));
  const eventFormDraft = takeEventFormDraft(req, 'update', event.id);
  const formEvent = eventFormDraft
    ? buildEventFormDisplayEvent(event, eventFormDraft.values)
    : event;

  res.render('admin/event-edit', {
    event,
    formEvent,
    eventFormFieldErrors: eventFormDraft ? eventFormDraft.fieldErrors : {},
    locations,
    inviteParticipants,
    counts,
    publicSlugHistory,
    previousPublicSlugs,
    dashboardPath: buildDashboardRedirect(event.id),
    invitePreviewPath: buildInvitePreviewPath(event.id),
    inviteStatusPath: buildInviteStatusPath(event.id),
    participantsPath: buildParticipantsRedirect(event.id),
    buildPublicEventPath,
    buildRsvpPath,
    baseUrl: BASE_URL,
    formatEventDate,
    formatResponseUpdatedAt,
    formatTime,
    getEventTitle,
    getParticipantResponseDetail,
    getParticipantResponseLabel,
    getParticipantResponseTone,
    isEventPublished,
    quickInviteRecipientLimit: QUICK_INVITE_RECIPIENT_LIMIT,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── POST /admin/event/:id/quick-add-participant ────────────
router.post('/event/:id/quick-add-participant', requireAdmin, async (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  if (isTestEvent(event)) {
    return res.redirect(buildTestingRedirect(event.id));
  }

  const redirectPath = buildQuickInviteRedirect(event.id);
  const participantInput = normalizeParticipantInput(req.body);
  const validationError = getParticipantValidationError(participantInput);
  if (validationError) {
    req.session.flash = {
      type: 'error',
      message: validationError
    };
    return res.redirect(redirectPath);
  }

  const creation = createOrReactivateParticipantRecord(participantInput);
  if (creation.status === 'existing-active') {
    req.session.flash = {
      type: 'error',
      message: `${creation.participant.name} is already on the roster. Use the send form below to invite them to this event.`
    };
    return res.redirect(redirectPath);
  }

  const participant = creation.participant;
  const inviteAction = String(req.body.quick_invite_action || '').trim();
  const shouldSendInvite = inviteAction === 'add-and-send';
  const rosterActionLabel = creation.status === 'reactivated'
    ? 'reactivated on the roster'
    : 'added to the roster';

  if (!shouldSendInvite) {
    writeAuditLog('quick-add-participant', {
      eventId: event.id,
      participantId: participant.id,
      participantEmail: participant.email,
      participantStatus: creation.status,
      inviteSent: false
    }, req);

    req.session.flash = `${participant.name} ${rosterActionLabel}.`;
    return res.redirect(redirectPath);
  }

  try {
    await sendRsvpInvite(participant, event);

    writeAuditLog('quick-add-participant', {
      eventId: event.id,
      participantId: participant.id,
      participantEmail: participant.email,
      participantStatus: creation.status,
      inviteSent: true,
      inviteOutcome: 'accepted',
      inviteAccepted: true,
      inviteUnknown: false,
      inviteFailed: false
    }, req);

    req.session.flash = `${participant.name} ${rosterActionLabel}, and the invite was accepted by provider.`;
  } catch (error) {
    const outcomeUnknown = isAmbiguousInviteSendError(error);
    console.error(`Failed to send quick invite to ${participant.email}:`, error.message);

    writeAuditLog('quick-add-participant', {
      eventId: event.id,
      participantId: participant.id,
      participantEmail: participant.email,
      participantStatus: creation.status,
      inviteSent: false,
      inviteOutcome: outcomeUnknown ? 'unknown' : 'failed',
      inviteAccepted: false,
      inviteUnknown: outcomeUnknown,
      inviteFailed: !outcomeUnknown,
      inviteError: error.message
    }, req);

    req.session.flash = {
      type: 'error',
      message: outcomeUnknown
        ? `${participant.name} ${rosterActionLabel}, but the invite outcome is unknown — check Invite Delivery before resending.`
        : `${participant.name} ${rosterActionLabel}, but the invite failed (the provider did not accept it).`
    };
  }

  return res.redirect(redirectPath);
});

// ── POST /admin/event/:id/send-selected-invites ────────────
router.post('/event/:id/send-selected-invites', requireAdmin, async (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  if (isTestEvent(event)) {
    return res.redirect(buildTestingRedirect(event.id));
  }

  const redirectPath = buildQuickInviteRedirect(event.id);
  const { participants, error } = resolveQuickInviteParticipants(req.body.participant_ids, {
    maxRecipients: QUICK_INVITE_RECIPIENT_LIMIT
  });
  if (error) {
    req.session.flash = {
      type: 'error',
      message: error
    };
    return res.redirect(redirectPath);
  }

  const sentParticipants = [];
  const unknownParticipants = [];
  const failedParticipants = [];

  for (const [index, participant] of participants.entries()) {
    if (index > 0) {
      await wait(BULK_INVITE_DELAY_MS);
    }

    try {
      await sendRsvpInvite(participant, event);
      sentParticipants.push(participant);
    } catch (sendError) {
      console.error(`Failed to send quick invite to ${participant.email}:`, sendError.message);
      if (isAmbiguousInviteSendError(sendError)) {
        unknownParticipants.push(participant);
      } else {
        failedParticipants.push(participant);
      }
    }
  }

  let autoPublished = false;
  if (sentParticipants.length > 0 || unknownParticipants.length > 0) {
    autoPublished = autoPublishEventIfDraft(event);
  }

  writeAuditLog('quick-send-invites', {
    eventId: event.id,
    participantIds: participants.map(participant => participant.id),
    sentParticipantIds: sentParticipants.map(participant => participant.id),
    acceptedParticipantIds: sentParticipants.map(participant => participant.id),
    unknownParticipantIds: unknownParticipants.map(participant => participant.id),
    failedParticipantIds: failedParticipants.map(participant => participant.id),
    sent: sentParticipants.length,
    accepted: sentParticipants.length,
    unknown: unknownParticipants.length,
    failed: failedParticipants.length,
    autoPublished,
    published: autoPublished
  }, req);

  const messageParts = [];
  if (sentParticipants.length > 0) {
    const targetNames = buildInviteTargetMessage(sentParticipants);
    messageParts.push(sentParticipants.length === 1
      ? `Invite accepted by provider for ${targetNames}.`
      : `Invites accepted by provider for ${targetNames}.`);
  }
  if (unknownParticipants.length > 0) {
    const targetNames = buildInviteTargetMessage(unknownParticipants);
    messageParts.push(`Outcome unknown for ${targetNames} — check Invite Delivery before resending.`);
  }
  if (failedParticipants.length > 0) {
    const targetNames = buildInviteTargetMessage(failedParticipants);
    messageParts.push(failedParticipants.length === 1
      ? `Invite failed for ${targetNames} (the provider did not accept it).`
      : `Invites failed for ${targetNames} (the provider did not accept them).`);
  }

  const receiptMessage = messageParts.join(' ')
    + (autoPublished ? ' The game page is now live for invited guests.' : '');
  if (unknownParticipants.length === 0 && failedParticipants.length === 0) {
    req.session.flash = receiptMessage;
  } else {
    req.session.flash = {
      type: 'error',
      message: receiptMessage
    };
  }
  return res.redirect(redirectPath);
});

// ── GET /admin/testing ───────────────────────────────────────
router.get('/testing', requireAdmin, (req, res) => {
  const requestedEventId = parseEventId(req.query.eventId);
  const requestedParticipantId = parseParticipantId(req.query.participantId);
  const allEvents = listTestingEvents();
  const sourceEvents = listProductionEvents();
  const locations = listLocations();
  const inviteParticipants = listActiveParticipants();
  const event = getTestingEvent(allEvents, requestedEventId);
  const participant = getTestingParticipant(requestedParticipantId);
  const testEvents = allEvents;

  if (requestedEventId && !event) {
    const rawEvent = getEventById(requestedEventId);
    if (rawEvent && !isTestEvent(rawEvent)) {
      req.session.flash = 'Start by creating or selecting a [TEST] event in the testing workspace.';
      return res.redirect(buildTestingRedirect(null, requestedParticipantId));
    }
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  if (requestedParticipantId && !participant) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Participant not found.</h1>');
  }

  res.render('admin/testing', {
    event,
    participant,
    allEvents: testEvents,
    sourceEvents,
    locations,
    testEvents,
    inviteParticipants,
    buildPublicEventPath,
    buildRsvpPath,
    formatEventDate,
    formatTime,
    getArrivalNotes,
    getEventTitle,
    getParticipantPartyMembers,
    isEventPublished,
    isTestEvent,
    baseUrl: BASE_URL,
    defaultTestEmail: ADMIN_EMAILS[0] || '',
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── GET /admin/locations ────────────────────────────────────
router.get('/locations', requireAdmin, (req, res) => {
  res.render('admin/locations', {
    locations: listLocationsWithEventCounts(),
    flash: req.session.flash || null,
    showCreateForm: Boolean(req.session.showLocationCreateForm)
  });
  delete req.session.flash;
  delete req.session.showLocationCreateForm;
});

// ── POST /admin/locations ───────────────────────────────────
// requireAdmin runs before handleLocationUpload so unauthenticated
// requests never write a file; CSRF is validated immediately after
// multer parses the multipart body, before the handler/DB write.
router.post('/locations', requireAdmin, handleLocationUpload, validateCsrfTokenAfterLocationUpload, (req, res) => {
  const locationInput = normalizeLocationInput(req.body);
  const uploadedLocationImage = getUploadedFilename(req.files, 'location_image');
  const validationError = getLocationValidationError(locationInput);

  if (validationError) {
    cleanupUploadedFiles(req.files);
    req.session.flash = validationError;
    req.session.showLocationCreateForm = true;
    return res.redirect('/admin/locations');
  }

  try {
    db.prepare(`
      INSERT INTO locations (
        name,
        address,
        location_image,
        map_embed_url,
        map_link_url
      )
      VALUES (?, ?, ?, ?, ?)
    `).run(
      locationInput.name,
      locationInput.address,
      uploadedLocationImage,
      locationInput.map_embed_url,
      locationInput.map_link_url
    );
  } catch (error) {
    cleanupUploadedFiles(req.files);
    if (isPublicSlugUniqueConstraint(error)) {
      req.session.flash = 'That saved location already exists.';
      req.session.showLocationCreateForm = true;
      return res.redirect('/admin/locations');
    }
    throw error;
  }

  req.session.flash = 'Location saved.';
  delete req.session.showLocationCreateForm;
  res.redirect('/admin/locations');
});

// ── POST /admin/locations/:id/update ────────────────────────
router.post('/locations/:id/update', requireAdmin, handleLocationUpload, validateCsrfTokenAfterLocationUpload, (req, res) => {
  const existing = getLocationById(req.params.id);
  if (!existing) {
    cleanupUploadedFiles(req.files);
    req.session.flash = 'Location not found.';
    return res.redirect('/admin/locations');
  }

  const locationInput = normalizeLocationInput(req.body);
  const validationError = getLocationValidationError(locationInput);
  if (validationError) {
    cleanupUploadedFiles(req.files);
    req.session.flash = validationError;
    return res.redirect('/admin/locations');
  }

  const uploadedLocationImage = getUploadedFilename(req.files, 'location_image');
  const locationImageUpdate = resolveUpdatedImage(
    existing.location_image,
    uploadedLocationImage,
    Boolean(req.body.remove_location_image)
  );

  try {
    db.prepare(`
      UPDATE locations
      SET name = ?,
          address = ?,
          location_image = ?,
          map_embed_url = ?,
          map_link_url = ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(
      locationInput.name,
      locationInput.address,
      locationImageUpdate.nextFilename,
      locationInput.map_embed_url,
      locationInput.map_link_url,
      existing.id
    );
  } catch (error) {
    cleanupUploadedFiles(req.files);
    if (isPublicSlugUniqueConstraint(error)) {
      req.session.flash = 'That saved location already exists.';
      return res.redirect('/admin/locations');
    }
    throw error;
  }

  if (locationImageUpdate.replacedFilename) {
    removeUploadedFileIfUnused(locationImageUpdate.replacedFilename);
  }

  req.session.flash = 'Location updated.';
  res.redirect('/admin/locations');
});

// ── POST /admin/locations/:id/delete ────────────────────────
router.post('/locations/:id/delete', requireAdmin, (req, res) => {
  const existing = getLocationById(req.params.id);
  if (!existing) {
    req.session.flash = 'Location not found.';
    return res.redirect('/admin/locations');
  }

  db.prepare('DELETE FROM locations WHERE id = ?').run(existing.id);
  removeUploadedFileIfUnused(existing.location_image);

  writeAuditLog('delete-location', { locationId: existing.id, locationName: existing.name }, req);

  req.session.flash = 'Location deleted.';
  res.redirect('/admin/locations');
});

// ── GET /admin/roster ────────────────────────────────────────
router.get('/roster', requireAdmin, (req, res) => {
  const participants = db.prepare(`
    SELECT * FROM participants
    ORDER BY active DESC, name ASC
  `).all().map(participant => ({
    ...participant,
    partyMembers: getParticipantPartyMembers(participant)
  }));
  const inviteParticipants = participants.filter(participant => Number(participant.active));

  res.render('admin/roster', {
    participants,
    inviteParticipants,
    activeAudience: getAudienceCounts(inviteParticipants),
    formatPeopleLabel,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── POST /admin/event ─────────────────────────────────────────
router.post('/event', requireAdmin, (req, res) => {
  let eventInput = normalizeEventInput(req.body);
  const forcedFutureDraft = shouldForceFutureEventDraft(eventInput);
  if (forcedFutureDraft) {
    eventInput = {
      ...eventInput,
      is_published: 0
    };
  }
  const returnToEvents = shouldReturnToEvents(req.body);
  const draftKind = returnToEvents ? 'events-create' : 'create';
  const failureRedirect = returnToEvents
    ? buildEventsCreateRedirect(eventInput.event_date)
    : '/admin/dashboard';

  const validation = getEventValidationDetails(eventInput);
  if (validation.message) {
    return failEventForm(req, res, {
      kind: draftKind,
      error: validation.message,
      fieldErrors: validation.fieldErrors,
      redirectPath: failureRedirect
    });
  }

  const locationDetails = resolveEventLocationDetails(eventInput);
  if (locationDetails.error) {
    return failEventForm(req, res, {
      kind: draftKind,
      error: locationDetails.error,
      fieldErrors: { location_id: locationDetails.error },
      redirectPath: failureRedirect
    });
  }

  try {
    const result = db.transaction(() => {
      const created = db.prepare(`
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
          arrival_notes,
          notes,
          is_published,
          show_public_roster
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventInput.title,
        eventInput.public_slug,
        eventInput.event_date,
        locationDetails.location_id,
        locationDetails.location_name,
        locationDetails.location_address,
        locationDetails.location_image,
        null,
        locationDetails.map_embed_url,
        locationDetails.map_link_url,
        eventInput.start_time,
        eventInput.end_time,
        eventInput.arrival_notes,
        eventInput.arrival_notes,
        eventInput.is_published,
        eventInput.show_public_roster
      );

      reserveEventPublicSlug(created.lastInsertRowid, eventInput.public_slug);
      return created;
    })();

    clearEventFormDraft(req);
    req.session.flash = forcedFutureDraft
      ? 'Event created as a draft. Future-dated events can be published later from the dashboard.'
      : 'Event created successfully.';
    return res.redirect(returnToEvents
      ? `${buildEventsRedirect()}#scheduled-${eventInput.event_date}`
      : buildDashboardRedirect(result.lastInsertRowid));
  } catch (error) {
    if (isPublicSlugConflictError(error) || isPublicSlugUniqueConstraint(error)) {
      return failEventForm(req, res, {
        kind: draftKind,
          error: PUBLIC_SLUG_CONFLICT_MESSAGE,
        fieldErrors: { public_slug: PUBLIC_SLUG_CONFLICT_MESSAGE },
        redirectPath: failureRedirect
      });
    }
    throw error;
  }
});

// ── POST /admin/event/:id/update ─────────────────────────────
router.post('/event/:id/update', requireAdmin, (req, res) => {
  const existing = getEventById(req.params.id);
  if (!existing) {
    return res.status(404).json({ error: 'Event not found.' });
  }

  const nextAction = String(req.body.next_action || '').trim().toLowerCase();
  const eventInput = normalizeEventInput(req.body);
  const validation = getEventValidationDetails(eventInput);
  if (validation.message) {
    return failEventForm(req, res, {
      kind: 'update',
      eventId: existing.id,
      error: validation.message,
      fieldErrors: validation.fieldErrors,
      redirectPath: buildEventEditPath(existing.id)
    });
  }

  const locationDetails = resolveEventLocationDetails(eventInput, existing);
  if (locationDetails.error) {
    return failEventForm(req, res, {
      kind: 'update',
      eventId: existing.id,
      error: locationDetails.error,
      fieldErrors: { location_id: locationDetails.error },
      redirectPath: buildEventEditPath(existing.id)
    });
  }

  try {
    db.transaction(() => {
      db.prepare(`
        UPDATE events
        SET title = ?,
            public_slug = ?,
            event_date = ?,
            location_id = ?,
            location_name = ?,
            location_address = ?,
            location_image = ?,
            map_embed_url = ?,
            map_link_url = ?,
            start_time = ?,
            end_time = ?,
            arrival_notes = ?,
            notes = ?,
            is_published = ?,
            show_public_roster = ?
        WHERE id = ?
      `).run(
        eventInput.title,
        eventInput.public_slug,
        eventInput.event_date,
        locationDetails.location_id,
        locationDetails.location_name,
        locationDetails.location_address,
        locationDetails.location_image,
        locationDetails.map_embed_url,
        locationDetails.map_link_url,
        eventInput.start_time,
        eventInput.end_time,
        eventInput.arrival_notes,
        eventInput.arrival_notes,
        eventInput.is_published,
        eventInput.show_public_roster,
        existing.id
      );

      reserveEventPublicSlug(existing.id, eventInput.public_slug);
    })();
  } catch (error) {
    if (isPublicSlugConflictError(error) || isPublicSlugUniqueConstraint(error)) {
      return failEventForm(req, res, {
        kind: 'update',
        eventId: existing.id,
          error: PUBLIC_SLUG_CONFLICT_MESSAGE,
        fieldErrors: { public_slug: PUBLIC_SLUG_CONFLICT_MESSAGE },
        redirectPath: buildEventEditPath(existing.id)
      });
    }
    throw error;
  }

  clearEventFormDraft(req);

  if (nextAction === 'preview') {
    req.session.flash = 'Event updated. Review the invite preview before sending.';
    return res.redirect(buildInvitePreviewPath(existing.id));
  }

  req.session.flash = 'Event updated.';
  res.redirect(buildEventEditPath(existing.id));
});

// ── POST /admin/event/:id/delete ─────────────────────────────
router.post('/event/:id/delete', requireAdmin, (req, res) => {
  const existing = getEventById(req.params.id);
  if (!existing) {
    req.session.flash = 'Event not found.';
    return res.redirect('/admin/dashboard');
  }

  db.transaction(() => {
    db.prepare('DELETE FROM responses WHERE event_id = ?').run(existing.id);
    db.prepare('DELETE FROM event_public_slugs WHERE event_id = ?').run(existing.id);
    db.prepare('DELETE FROM events WHERE id = ?').run(existing.id);
  })();

  removeUploadedFileIfUnused(existing.location_image);
  removeEventMapImageIfUnused(existing.map_image, { excludeEventId: existing.id });

  writeAuditLog('delete-event', { eventId: existing.id, eventTitle: existing.title }, req);

  req.session.flash = 'Event deleted.';
  res.redirect('/admin/dashboard');
});

// ── GET /admin/participants ───────────────────────────────────
router.get('/participants', requireAdmin, (req, res) => {
  const rawRequestedEventId = req.query.eventId !== undefined
    ? req.query.eventId
    : req.query.event_id;
  const hasExplicitEventId = rawRequestedEventId !== undefined
    && rawRequestedEventId !== null
    && String(rawRequestedEventId).trim() !== '';
  const requestedEventId = parseEventId(rawRequestedEventId);
  const allEvents = getDashboardEventOptions(listProductionEvents());
  const requestedRawEvent = requestedEventId ? getEventById(requestedEventId) : null;
  if (requestedRawEvent && isTestEvent(requestedRawEvent)) {
    return res.redirect(buildTestingRedirect(requestedRawEvent.id));
  }

  // An explicit eventId must never silently fall back to another event:
  // RSVP edits made against the wrong game are hard to spot afterwards.
  if (hasExplicitEventId && (!requestedEventId || !requestedRawEvent)) {
    return res.status(404).send(
      '<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>'
      + '<p style="font-family:sans-serif;padding:0 2rem">The requested event could not be found, so no event was selected. '
      + '<a href="/admin/participants">Open participants for the earliest upcoming event</a> or pick an event from the dashboard.</p>'
    );
  }

  const selectedEvent = requestedEventId
    ? requestedRawEvent
    : (allEvents[0] || null);

  const activeParticipantsForEvent = selectedEvent
    ? listActiveParticipantsForEvent(selectedEvent.id)
    : [];
  const responseByParticipantId = new Map(
    activeParticipantsForEvent.map(participant => [participant.id, participant.currentResponse || null])
  );
  const inactiveResponseByParticipantId = new Map();
  if (selectedEvent) {
    db.prepare(`
      SELECT p.id, p.name, p.email, p.rsvp_token, p.party_members,
             r.status, r.comment, r.change_count, r.responded_at, r.updated_at, r.attendee_names
      FROM responses r
      JOIN participants p ON p.id = r.participant_id
      WHERE r.event_id = ? AND p.active = 0
    `).all(selectedEvent.id).forEach(row => {
      inactiveResponseByParticipantId.set(row.id, buildPartyResponseView(row));
    });
  }

  const participants = db.prepare(
    'SELECT * FROM participants ORDER BY active DESC, name ASC'
  ).all().map(participant => ({
    ...participant,
    partyMembers: getParticipantPartyMembers(participant),
    currentResponse: selectedEvent
      ? (Number(participant.active)
        ? (responseByParticipantId.get(participant.id) || null)
        : (inactiveResponseByParticipantId.get(participant.id) || null))
      : null
  })).filter(participant => (
    Number(participant.active)
    || Boolean(participant.currentResponse && participant.currentResponse.status)
  ));

  const isPastEvent = selectedEvent ? hasEventStarted(selectedEvent) : false;
  const rsvpCounts = selectedEvent
    ? getIndividualCounts(activeParticipantsForEvent.map(p => p.currentResponse || buildPartyResponseView({ ...p, status: null })))
    : null;

  if (selectedEvent) {
    const statusOrder = { yes: 0, maybe: 1, no: 2 };
    participants.sort((left, right) => {
      const leftOrder = left.currentResponse && left.currentResponse.status
        ? (statusOrder[left.currentResponse.status] ?? 3)
        : 3;
      const rightOrder = right.currentResponse && right.currentResponse.status
        ? (statusOrder[right.currentResponse.status] ?? 3)
        : 3;
      return (
        leftOrder - rightOrder ||
        Number(right.active || 0) - Number(left.active || 0) ||
        String(left.name || '').localeCompare(String(right.name || ''))
      );
    });
  }

  res.render('admin/participants', {
    participants,
    isPastEvent,
    rsvpCounts,
    activeAudience: getAudienceCounts(
      participants.filter(participant => Number(participant.active))
    ),
    formatPeopleLabel,
    selectedEvent,
    allEvents,
    buildRsvpPath,
    buildPublicEventPath,
    formatEventDate,
    formatResponseUpdatedAt,
    getEventTitle,
    getParticipantResponseDetail,
    getParticipantResponseLabel,
    getParticipantResponseTone,
    isEventPublished,
    buildEventEditPath,
    baseUrl: BASE_URL,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── POST /admin/participants ──────────────────────────────────
router.post('/participants', requireAdmin, (req, res) => {
  const participantInput = normalizeParticipantInput(req.body);
  const selectedEventId = resolveSelectedEventId(req);

  const validationError = getParticipantValidationError(participantInput);
  if (validationError) {
    req.session.flash = validationError;
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  const creation = createOrReactivateParticipantRecord(participantInput);
  if (creation.status === 'existing-active') {
    req.session.flash = `${creation.participant.name} already exists with that email.`;
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  req.session.flash = creation.status === 'reactivated'
    ? `${participantInput.name} reactivated.`
    : `${participantInput.name} added.`;
  res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
});

// ── POST /admin/participants/:id/update ───────────────────────
router.post('/participants/:id/update', requireAdmin, (req, res) => {
  const participantInput = normalizeParticipantInput(req.body);
  const selectedEventId = resolveSelectedEventId(req);

  const validationError = getParticipantValidationError(participantInput);
  if (validationError) {
    req.session.flash = validationError;
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  const existing = db.prepare('SELECT * FROM participants WHERE id = ?').get(req.params.id);
  if (!existing) {
    req.session.flash = 'Participant not found.';
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  const conflict = db.prepare(`
    SELECT * FROM participants
    WHERE email = ? COLLATE NOCASE AND id != ?
  `).get(participantInput.email, req.params.id);
  if (conflict) {
    req.session.flash = `${conflict.name} already uses that email.`;
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  db.prepare(`
    UPDATE participants
    SET name = ?, email = ?, party_members = ?
    WHERE id = ?
  `).run(
    participantInput.name,
    participantInput.email,
    participantInput.partyMembersJson,
    req.params.id
  );

  req.session.flash = 'Participant updated.';
  res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
});

// ── POST /admin/participants/:id/delete ───────────────────────
router.post('/participants/:id/delete', requireAdmin, (req, res) => {
  const selectedEventId = resolveSelectedEventId(req);
  db.prepare('UPDATE participants SET active = 0 WHERE id = ?').run(req.params.id);

  writeAuditLog('delete-participant', { participantId: req.params.id }, req);

  req.session.flash = 'Participant removed.';
  res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
});

// ── POST /admin/participants/:id/reactivate ───────────────────
router.post('/participants/:id/reactivate', requireAdmin, (req, res) => {
  const selectedEventId = resolveSelectedEventId(req);
  const participant = db.prepare('SELECT * FROM participants WHERE id = ?')
    .get(parseParticipantId(req.params.id));
  if (!participant) {
    req.session.flash = { type: 'error', message: 'Participant not found.' };
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  db.prepare('UPDATE participants SET active = 1 WHERE id = ?').run(participant.id);

  writeAuditLog('reactivate-participant', { participantId: participant.id }, req);

  req.session.flash = `${participant.name} reactivated for all events.`;
  res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
});

// ── POST /admin/participants/:id/permanent-delete ────────────
router.post('/participants/:id/permanent-delete', requireAdmin, (req, res) => {
  const selectedEventId = resolveSelectedEventId(req);
  const participant = db.prepare('SELECT * FROM participants WHERE id = ?')
    .get(parseParticipantId(req.params.id));
  if (!participant) {
    req.session.flash = { type: 'error', message: 'Participant not found.' };
    return res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
  }

  db.transaction(() => {
    db.prepare('DELETE FROM responses WHERE participant_id = ?').run(participant.id);
    db.prepare('DELETE FROM participants WHERE id = ?').run(participant.id);
  })();

  writeAuditLog('permanently-delete-participant', { participantId: participant.id }, req);

  req.session.flash = `${participant.name} permanently deleted from the roster.`;
  res.redirect(resolveRosterOrParticipantsRedirect(req, selectedEventId));
});

// ── POST /admin/participants/:id/response ───────────────────
router.post('/participants/:id/response', requireAdmin, (req, res) => {
  const selectedEventId = resolveSelectedEventId(req);
  const redirectBase = buildParticipantsRedirect(selectedEventId);
  const redirectAnchor = `#participant-${req.params.id}`;

  if (!selectedEventId) {
    req.session.flash = {
      type: 'error',
      message: 'Choose an event before updating a response.'
    };
    return res.redirect(redirectBase);
  }

  const event = getEventById(selectedEventId);
  if (!event) {
    req.session.flash = {
      type: 'error',
      message: 'Event not found.'
    };
    return res.redirect(buildParticipantsRedirect(null));
  }

  if (isTestEvent(event)) {
    return res.redirect(buildTestingRedirect(event.id, req.params.id));
  }

  const participant = getParticipantById(parseParticipantId(req.params.id));
  if (!participant) {
    req.session.flash = {
      type: 'error',
      message: 'Participant not found.'
    };
    return res.redirect(redirectBase);
  }

  const responseInput = prepareRsvpResponse(participant, req.body, {
    allowClear: true,
    invalidStatusMessage: 'Choose No response, Yes, Maybe, or No before saving.',
    missingAttendeesMessage: 'Choose who is coming before saving this RSVP.'
  });
  if (responseInput.error) {
    req.session.flash = {
      type: 'error',
      message: responseInput.error
    };
    return res.redirect(`${redirectBase}${redirectAnchor}`);
  }

  try {
    const result = saveRsvpResponseRecord(db, participant.id, event.id, responseInput);

    writeAuditLog('override-rsvp', {
      eventId: event.id,
      participantId: participant.id,
      cleared: result.cleared,
      status: responseInput.status,
      attendeeNames: responseInput.attendeeNames
    }, req);

    req.session.flash = result.record
      ? `RSVP updated for ${participant.name}.`
      : `RSVP cleared for ${participant.name}.`;
  } catch (error) {
    console.error('Failed to save admin RSVP override.', error.message);
    req.session.flash = {
      type: 'error',
      message: `Unable to update ${participant.name}'s RSVP right now.`
    };
  }

  res.redirect(`${redirectBase}${redirectAnchor}`);
});

// ── POST /admin/testing/create-event ────────────────────────
router.post('/testing/create-event', requireAdmin, (req, res) => {
  const participantId = parseParticipantId(req.body.participant_id);
  const sourceEventId = parseEventId(req.body.source_event_id);
  const locationId = parseLocationId(req.body.location_id);
  const sourceEvent = sourceEventId ? getEventById(sourceEventId) : null;
  const location = locationId ? getLocationById(locationId) : null;

  if (!sourceEvent && !location) {
    req.session.flash = 'Choose either a real event to clone or a saved location for a standalone [TEST] event.';
    return res.redirect(buildTestingRedirect(null, participantId));
  }

  let eventInput;
  if (sourceEvent) {
    eventInput = {
      title: buildTestEventTitle(sourceEvent),
      event_date: getSafeTestEventDate(sourceEvent.event_date),
      location_id: sourceEvent.location_id,
      location_name: sourceEvent.location_name,
      location_address: sourceEvent.location_address,
      location_image: sourceEvent.location_image,
      map_image: sourceEvent.map_image,
      map_embed_url: sourceEvent.map_embed_url,
      map_link_url: sourceEvent.map_link_url,
      start_time: sourceEvent.start_time,
      end_time: sourceEvent.end_time,
      arrival_notes: sourceEvent.arrival_notes,
      notes: sourceEvent.notes,
      is_published: 1,
      show_public_roster: sourceEvent.show_public_roster
    };
  } else {
    eventInput = {
      title: buildTestEventTitle(null),
      event_date: getSafeTestEventDate(null),
      location_id: location.id,
      location_name: location.name,
      location_address: normalizeLocationAddress(location.address),
      location_image: location.location_image || null,
      map_image: null,
      map_embed_url: location.map_embed_url || null,
      map_link_url: location.map_link_url || null,
      start_time: '18:00',
      end_time: '21:00',
      arrival_notes: 'Standalone test event created from the testing workspace.',
      notes: 'Standalone test event created from the testing workspace.',
      is_published: 1,
      show_public_roster: 1
    };
  }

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
      arrival_notes,
      notes,
      is_published,
      show_public_roster
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventInput.title,
    null,
    eventInput.event_date,
    eventInput.location_id,
    eventInput.location_name,
    eventInput.location_address,
    eventInput.location_image,
    eventInput.map_image,
    eventInput.map_embed_url,
    eventInput.map_link_url,
    eventInput.start_time,
    eventInput.end_time,
    eventInput.arrival_notes,
    eventInput.notes,
    eventInput.is_published,
    eventInput.show_public_roster
  );

  req.session.flash = sourceEvent
    ? 'Test copy created from the selected real event.'
    : 'Standalone [TEST] event created from the testing workspace.';
  res.redirect(buildTestingRedirect(result.lastInsertRowid, participantId));
});

// ── POST /admin/testing/reset-event ─────────────────────────
router.post('/testing/reset-event', requireAdmin, (req, res) => {
  const event = getEventById(parseEventId(req.body.event_id));
  const participantId = parseParticipantId(req.body.participant_id);

  if (!event) {
    req.session.flash = 'Choose a test event to reset.';
    return res.redirect(buildTestingRedirect(null, participantId));
  }

  if (!isTestEvent(event)) {
    req.session.flash = 'Only events labeled [TEST] can be reset from the testing workspace.';
    return res.redirect(buildTestingRedirect(event.id, participantId));
  }

  db.prepare('DELETE FROM responses WHERE event_id = ?').run(event.id);
  req.session.flash = 'Responses cleared for the selected test event.';
  res.redirect(buildTestingRedirect(event.id, participantId));
});

// ── GET /admin/event/:id/preview ────────────────────────────
// Organizer preview renders the guest RSVP view directly in preview
// mode behind admin auth. It never redirects to (or embeds) the live
// guest RSVP URL, so preview interactions cannot overwrite real RSVPs.
router.get('/event/:id/preview', requireAdmin, (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  const participant = getInvitePreviewParticipant(listActiveParticipants(), req.query.participantId);
  if (!participant) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Participant not found.</h1>');
  }

  // The invite-preview page embeds this route in a same-origin iframe.
  // Helmet's global frameguard (DENY) would block that framing in a real
  // browser, so relax framing to SAMEORIGIN for this route only.
  allowSameOriginFraming(res);
  res.set({
    'Cache-Control': 'private, no-store, max-age=0',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer'
  });

  const { roster } = getRosterWithCounts(event.id);
  const myResponse = roster.find(entry => entry.id === participant.id) || null;

  return res.render('rsvp', {
    participant,
    event,
    roster,
    myResponse,
    canEdit: !hasEventStarted(event),
    eventStartLabel: getEventStartLabel(event),
    participantPartyMembers: getParticipantPartyMembers(participant),
    formatEventDate,
    formatTime,
    baseUrl: BASE_URL,
    eventTitle: getEventTitle(event),
    arrivalNotes: getArrivalNotes(event),
    publicEventPath: isEventPublished(event) ? buildPublicEventPath(event) : null,
    // Deliberately empty: preview HTML must not contain the live save URL.
    rsvpPath: '',
    previewMode: true
  });
});

// ── GET /admin/event/:id/invite-preview ─────────────────────
router.get('/event/:id/invite-preview', requireAdmin, (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  const inviteParticipants = listActiveParticipants().map(participant => ({
    ...participant,
    partyMembers: getParticipantPartyMembers(participant)
  }));
  const previewParticipant = getInvitePreviewParticipant(inviteParticipants, req.query.participantId);
  if (!previewParticipant) {
    req.session.flash = 'Add at least one active invitee before previewing the RSVP page.';
    return res.redirect(buildDashboardRedirect(event.id));
  }

  res.render('admin/invite-preview', {
    event,
    inviteParticipants,
    // Send audience in both units: one row is one email address, which may
    // represent several people (e.g. "4 addresses (5 people)").
    inviteAudience: getAudienceCounts(inviteParticipants),
    previewParticipant,
    previewPath: buildAdminPreviewPath(event.id, previewParticipant.id),
    inviteStatusPath: buildInviteStatusPath(event.id),
    reminderSchedulePath: buildReminderSchedulePath(event.id),
    editEventPath: buildEventEditPath(event.id),
    participantsPath: buildParticipantsRedirect(event.id),
    reminderSummary: getEventReminderSummary(event.id),
    defaultReminderSchedule: getDefaultReminderSchedule(event),
    getEventTitle,
    getReminderStatusLabel,
    isEventPublished,
    isTestEvent,
    formatEventDate,
    formatReminderTimestamp,
    formatTime,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── GET /admin/event/:id/invite-status ──────────────────────
router.get('/event/:id/invite-status', requireAdmin, async (req, res, next) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  const inviteParticipants = listActiveParticipants().map(participant => ({
    ...participant,
    partyMembers: getParticipantPartyMembers(participant)
  }));
  if (inviteParticipants.length === 0) {
    req.session.flash = 'Add at least one active invitee before checking invite delivery.';
    return res.redirect(buildDashboardRedirect(event.id));
  }

  try {
    // No site `baseUrl` here: the SMTP2GO API base is resolved from
    // `apiBaseUrl` / `SMTP2GO_API_BASE_URL` inside invite-status.
    const delivery = await getEventInviteDeliveryStatus(inviteParticipants, event);

    // Delivery is tracked per email address; make sure each row carries
    // how many people that address represents.
    if (delivery && Array.isArray(delivery.statuses)) {
      delivery.statuses = delivery.statuses.map(entry => ({
        ...entry,
        participant: {
          ...entry.participant,
          partyMembers: entry.participant.partyMembers
            || getParticipantPartyMembers(entry.participant)
        }
      }));
    }

    res.render('admin/invite-status', {
      event,
      delivery,
      inviteAudience: getAudienceCounts(inviteParticipants),
      formatPeopleLabel,
      dashboardPath: buildDashboardRedirect(event.id),
      editEventPath: buildEventEditPath(event.id),
      invitePreviewPath: buildInvitePreviewPath(event.id),
      participantsPath: buildParticipantsRedirect(event.id),
      reminderSummary: getEventReminderSummary(event.id),
      getEventTitle,
      getInviteStatusTone,
      formatEventDate,
      formatInviteSentAt,
      formatReminderTimestamp,
      formatTime,
      flash: req.session.flash || null
    });
    delete req.session.flash;
  } catch (error) {
    next(error);
  }
});

// ── POST /admin/event/:id/notify ─────────────────────────────
router.post('/event/:id/notify', requireAdmin, async (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) return res.status(404).json({ error: 'Event not found.' });

  const participants = db.prepare(
    'SELECT * FROM participants WHERE active = 1'
  ).all();

  let accepted = 0;
  let unknown = 0;
  let failed = 0;
  for (const [index, participant] of participants.entries()) {
    if (index > 0) {
      await wait(BULK_INVITE_DELAY_MS);
    }

    try {
      await sendRsvpInvite(participant, event);
      accepted++;
    } catch (err) {
      const statusCode = err && err.statusCode ? ` (status ${err.statusCode})` : '';
      console.error(`Failed to email ${participant.email}: ${err.message}${statusCode}`);
      if (isAmbiguousInviteSendError(err)) {
        unknown++;
      } else {
        failed++;
      }
    }
  }

  let autoPublished = false;
  if (accepted > 0 || unknown > 0) {
    autoPublished = autoPublishEventIfDraft(event);
  }

  // `sent` is kept for backwards compatibility and mirrors `accepted`:
  // provider acceptance is not confirmed delivery.
  req.session.flash = buildBulkInviteReceipt({ accepted, unknown, failed })
    + (autoPublished ? ' The game page is now live for invited guests.' : '');

  writeAuditLog('send-invites', {
    eventId: event.id,
    eventTitle: event.title,
    sent: accepted,
    accepted,
    unknown,
    failed,
    autoPublished,
    published: autoPublished
  }, req);

  res.redirect(buildDashboardRedirect(event.id));
});

// ── POST /admin/event/:id/schedule-reminder ──────────────────
router.post('/event/:id/schedule-reminder', requireAdmin, async (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  const returnToDashboard = String((req.body && req.body.return_to) || '').trim() === 'dashboard';
  const redirectPath = returnToDashboard
    ? buildDashboardRedirect(event.id)
    : buildInvitePreviewPath(event.id);

  const participants = listActiveParticipants();
  if (participants.length === 0) {
    req.session.flash = 'Add at least one active invitee before scheduling a reminder.';
    return res.redirect(redirectPath);
  }

  try {
    const result = await scheduleEventReminder(event, participants);
    const reminderAudience = getAudienceCounts(result.recipients);
    req.session.flash = `Reminder queued for ${reminderAudience.label} on ${formatReminderTimestamp(result.schedule.scheduledAt)}.`;
  } catch (error) {
    console.error('Failed to schedule reminder.', error.message);
    req.session.flash = `Unable to queue the reminder: ${error.message}`;
  }

  res.redirect(redirectPath);
});

// ── POST /admin/event/:id/send-invite ───────────────────────
router.post('/event/:id/send-invite', requireAdmin, async (req, res) => {
  const event = getEventById(req.params.id);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  const participant = getParticipantById(parseParticipantId(req.body.participant_id));
  if (!participant) {
    req.session.flash = 'Choose an active participant to send an invite.';
    return res.redirect(buildInviteStatusPath(event.id));
  }

  try {
    await sendRsvpInvite(participant, event);
    const autoPublished = autoPublishEventIfDraft(event);
    req.session.flash = `Invite accepted by provider for ${participant.email} (${participant.name}).`
      + (autoPublished ? ' The game page is now live for invited guests.' : '');

    writeAuditLog('send-invite', {
      eventId: event.id,
      participantId: participant.id,
      email: participant.email,
      sent: true,
      accepted: 1,
      unknown: 0,
      failed: 0,
      inviteOutcome: 'accepted',
      autoPublished,
      published: autoPublished
    }, req);
  } catch (error) {
    const outcomeUnknown = isAmbiguousInviteSendError(error);
    const autoPublished = outcomeUnknown ? autoPublishEventIfDraft(event) : false;
    console.error('Failed to send invite.', error.message);
    req.session.flash = (outcomeUnknown
      ? `Invite outcome unknown for ${participant.email} (${participant.name}) — check Invite Delivery before resending.`
      : `Invite failed for ${participant.email} (${participant.name}) — the provider did not accept it.`)
      + (autoPublished ? ' The game page is now live for invited guests.' : '');

    writeAuditLog('send-invite', {
      eventId: event.id,
      participantId: participant.id,
      email: participant.email,
      sent: false,
      accepted: 0,
      unknown: outcomeUnknown ? 1 : 0,
      failed: outcomeUnknown ? 0 : 1,
      inviteOutcome: outcomeUnknown ? 'unknown' : 'failed',
      inviteError: error.message,
      autoPublished,
      published: autoPublished
    }, req);
  }

  res.redirect(buildInviteStatusPath(event.id));
});

// ── POST /admin/event/:id/test-invite ───────────────────────
router.post('/event/:id/test-invite', requireAdmin, async (req, res) => {
  const event = getEventById(req.params.id);
  const participantId = parseParticipantId(req.body.participant_id);
  const redirectPath = shouldReturnToTesting(req.body)
    ? buildTestingRedirect(event ? event.id : null, participantId)
    : buildDashboardRedirect(event ? event.id : null);
  if (!event) {
    return res.status(404).send('<h1 style="font-family:sans-serif;padding:2rem">Event not found.</h1>');
  }

  const participant = getParticipantById(participantId);
  if (!participant) {
    req.session.flash = 'Choose an active participant to preview.';
    return res.redirect(redirectPath);
  }

  const testEmail = normalizeEmail(req.body.test_email);
  if (!testEmail || !testEmail.includes('@')) {
    req.session.flash = 'Enter a valid test email address.';
    return res.redirect(redirectPath);
  }

  try {
    await sendRsvpInvite({
      ...participant,
      email: testEmail
    }, event, { trackDelivery: false });
    req.session.flash = `Test invite accepted by provider for ${testEmail} (${participant.name}).`;

    writeAuditLog('send-test-invite', {
      eventId: event.id,
      participantId: participant.id,
      testEmail,
      sent: true,
      accepted: 1,
      unknown: 0,
      failed: 0,
      inviteOutcome: 'accepted'
    }, req);
  } catch (error) {
    const outcomeUnknown = isAmbiguousInviteSendError(error);
    console.error('Failed to send test invite.', error.message);
    req.session.flash = outcomeUnknown
      ? `Test invite outcome unknown for ${testEmail} (${participant.name}) — check Invite Delivery before resending.`
      : `Test invite failed for ${testEmail} (${participant.name}) — the provider did not accept it.`;

    writeAuditLog('send-test-invite', {
      eventId: event.id,
      participantId: participant.id,
      testEmail,
      sent: false,
      accepted: 0,
      unknown: outcomeUnknown ? 1 : 0,
      failed: outcomeUnknown ? 0 : 1,
      inviteOutcome: outcomeUnknown ? 'unknown' : 'failed',
      inviteError: error.message
    }, req);
  }

  res.redirect(redirectPath);
});

// ── GET /admin/stats ──────────────────────────────────────────
router.get('/stats', requireAdmin, (req, res) => {
  const events = listEvents();

  // Attendance rate per participant (yes responses / total events with a response)
  const attendance = db.prepare(`
    SELECT
      p.id,
      p.name,
      COUNT(r.id) AS total_responses,
      SUM(CASE WHEN r.status = 'yes' THEN 1 ELSE 0 END) AS yes_count,
      AVG(r.change_count) AS avg_changes
    FROM participants p
    LEFT JOIN responses r ON r.participant_id = p.id
    WHERE p.active = 1
    GROUP BY p.id, p.name
    ORDER BY p.name ASC
  `).all();

  const totalEvents = events.length;

  const stats = attendance.map(row => ({
    id: row.id,
    name: row.name,
    totalResponses: row.total_responses || 0,
    yesCount: row.yes_count || 0,
    attendanceRate: totalEvents > 0
      ? Math.round((row.yes_count || 0) / totalEvents * 100)
      : null,
    avgChanges: row.avg_changes === null ? null : Number(row.avg_changes.toFixed(1))
  }));

  res.render('admin/stats', { stats, totalEvents, events, formatEventDate });
});

// ── GET /admin/events ─────────────────────────────────────────
router.get('/events', requireAdmin, (req, res) => {
  const events = listEventsWithResponseStats().filter(event => !isTestEvent(event));
  const history = buildMonthlyEventHistory(events, { monthsAhead: 12 });
  const activeCreateDate = (req.query.createDate || '').trim() || null;
  const scheduledCreateDraft = takeEventFormDraft(req, 'events-create');
  const locationsList = listLocations();

  const todayKey = getDateKeyInTimeZone();
  const {
    bulkScheduleYear,
    minBulkYear,
    maxBulkYear
  } = resolveBulkScheduleYear(req.query.year, todayKey);
  const bookedDateSet = new Set(events.map(event => event.event_date));
  const bulkScheduleSlots = getFourthSaturdaysForYear(bulkScheduleYear, {
    includePast: false,
    referenceDate: todayKey
  }).map(slot => ({
    ...slot,
    alreadyBooked: bookedDateSet.has(slot.dateKey),
    isChristmasDay: slot.dateKey.endsWith('-12-25')
  }));
  const bulkScheduleUnbookedCount = bulkScheduleSlots.filter(slot => !slot.alreadyBooked).length;

  const latestEvent = events.slice().sort(compareEventsByDateDesc)[0] || null;
  let bulkScheduleDefaults = {
    title: latestEvent && latestEvent.title ? latestEvent.title : 'Dunedin Euchre Night',
    location_id: latestEvent && latestEvent.location_id && locationsList.some(location => location.id === Number(latestEvent.location_id))
      ? latestEvent.location_id
      : '',
    start_time: latestEvent && latestEvent.start_time ? latestEvent.start_time : '18:00',
    end_time: latestEvent && latestEvent.end_time ? latestEvent.end_time : '21:00',
    arrival_notes: ''
  };
  let bulkScheduleFieldErrors = {};
  let bulkScheduleSelectedDates = null;

  const bulkScheduleDraft = takeEventFormDraft(req, 'events-bulk');
  const hasExplicitBulkYear = typeof req.query.year === 'string' && req.query.year.trim() !== '';
  const showBulkSchedule = hasExplicitBulkYear || Boolean(bulkScheduleDraft);
  if (bulkScheduleDraft) {
    const draftValues = bulkScheduleDraft.values || {};
    bulkScheduleDefaults = {
      title: draftValues.title !== undefined ? draftValues.title : bulkScheduleDefaults.title,
      location_id: draftValues.location_id !== undefined ? draftValues.location_id : bulkScheduleDefaults.location_id,
      start_time: draftValues.start_time !== undefined ? draftValues.start_time : bulkScheduleDefaults.start_time,
      end_time: draftValues.end_time !== undefined ? draftValues.end_time : bulkScheduleDefaults.end_time,
      arrival_notes: draftValues.arrival_notes !== undefined ? draftValues.arrival_notes : ''
    };
    bulkScheduleFieldErrors = bulkScheduleDraft.fieldErrors || {};
    bulkScheduleSelectedDates = Array.isArray(draftValues.event_dates)
      ? draftValues.event_dates
      : (draftValues.event_dates ? [draftValues.event_dates] : []);
  }

  res.render('admin/events', {
    ...history,
    activeCreateDate,
    scheduledCreateDraft,
    locations: locationsList,
    bulkScheduleYear,
    bulkSchedulePrevYear: bulkScheduleYear <= minBulkYear ? null : bulkScheduleYear - 1,
    bulkScheduleNextYear: bulkScheduleYear >= maxBulkYear ? null : bulkScheduleYear + 1,
    bulkScheduleSlots,
    bulkScheduleUnbookedCount,
    bulkScheduleDefaults,
    bulkScheduleFieldErrors,
    bulkScheduleSelectedDates,
    showBulkSchedule,
    formatEventDate,
    formatTime,
    getEventTitle,
    isEventPublished,
    buildEventEditPath,
    buildPublicEventPath,
    flash: req.session.flash || null
  });
  delete req.session.flash;
});

// ── POST /admin/events/bulk ───────────────────────────────────
router.post('/events/bulk', requireAdmin, (req, res) => {
  const todayKey = getDateKeyInTimeZone();
  const year = resolveBulkScheduleYear(req.body ? req.body.year : undefined, todayKey).bulkScheduleYear;
  const title = normalizeText(getRawEventFormString(req.body, 'title'));
  const location_id = parseLocationId(req.body ? req.body.location_id : undefined);
  const start_time = getRawEventFormString(req.body, 'start_time').trim();
  const end_time = getRawEventFormString(req.body, 'end_time').trim();
  const arrival_notes = normalizeText(getRawEventFormString(req.body, 'arrival_notes'));
  const rawDates = normalizeBulkScheduleDates(req.body ? req.body.event_dates : undefined);

  const missingFieldErrors = {};
  if (!title) missingFieldErrors.title = 'Title is required.';
  if (!location_id) missingFieldErrors.location_id = 'Choose a saved location.';
  if (!start_time) missingFieldErrors.start_time = 'Start time is required.';
  if (!end_time) missingFieldErrors.end_time = 'End time is required.';

  if (Object.keys(missingFieldErrors).length > 0) {
    return failBulkScheduleForm(req, res, {
      error: 'Title, location, and start/end time are required.',
      fieldErrors: missingFieldErrors,
      year
    });
  }

  if (!isValidEventTimeValue(start_time)) {
    const message = 'Enter a valid start time.';
    return failBulkScheduleForm(req, res, {
      error: message,
      fieldErrors: { start_time: message },
      year
    });
  }

  if (!isValidEventTimeValue(end_time)) {
    const message = 'Enter a valid end time.';
    return failBulkScheduleForm(req, res, {
      error: message,
      fieldErrors: { end_time: message },
      year
    });
  }

  if (end_time <= start_time) {
    const message = 'End time must be after start time.';
    return failBulkScheduleForm(req, res, {
      error: message,
      fieldErrors: { end_time: message },
      year
    });
  }

  const locationDetails = resolveEventLocationDetails({ location_id });
  if (locationDetails.error) {
    return failBulkScheduleForm(req, res, {
      error: locationDetails.error,
      fieldErrors: { location_id: locationDetails.error },
      year
    });
  }

  const allowedDateSet = new Set(getFourthSaturdaysForYear(year, {
    includePast: false,
    referenceDate: todayKey
  }).map(slot => slot.dateKey));

  if (rawDates.length === 0) {
    const message = 'Select at least one upcoming date.';
    return failBulkScheduleForm(req, res, {
      error: message,
      fieldErrors: { event_dates: message },
      year
    });
  }

  const eligibleDates = rawDates.filter(dateKey => allowedDateSet.has(dateKey));
  if (
    eligibleDates.length === 0 ||
    rawDates.some(dateKey => !allowedDateSet.has(dateKey))
  ) {
    const message = rawDates.some(dateKey => dateKey < todayKey) &&
        !rawDates.some(dateKey => allowedDateSet.has(dateKey))
      ? 'Select at least one upcoming date.'
      : `Select only upcoming fourth-Saturday dates for ${year}.`;
    return failBulkScheduleForm(req, res, {
      error: message,
      fieldErrors: { event_dates: message },
      year
    });
  }

  const result = db.transaction(() => {
    const createdDates = [];
    let skippedCount = 0;
    const existingStatement = db.prepare('SELECT event_date, title FROM events WHERE event_date = ?');
    const insertStatement = db.prepare(`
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
        arrival_notes,
        notes,
        is_published,
        show_public_roster
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const dateKey of eligibleDates) {
      if (!allowedDateSet.has(dateKey)) {
        skippedCount += 1;
        continue;
      }

      const existing = existingStatement.all(dateKey).filter(row => !isTestEvent(row));
      if (existing.length > 0) {
        skippedCount += 1;
        continue;
      }

      insertStatement.run(
        title,
        null,
        dateKey,
        locationDetails.location_id,
        locationDetails.location_name,
        locationDetails.location_address,
        locationDetails.location_image,
        null,
        locationDetails.map_embed_url,
        locationDetails.map_link_url,
        start_time,
        end_time,
        arrival_notes,
        arrival_notes,
        0,
        0
      );
      createdDates.push(dateKey);
    }

    return { createdDates, skippedCount };
  })();

  clearEventFormDraft(req);

  if (result.createdDates.length === 0) {
    req.session.flash = {
      type: 'info',
      message: 'All selected dates already have an event booked. No new drafts were created.'
    };
    return res.redirect(`/admin/events?year=${year}#bulk-schedule`);
  }

  req.session.flash = `Created ${result.createdDates.length} draft event${result.createdDates.length === 1 ? '' : 's'} for ${year} (starting ${formatEventDate(result.createdDates[0])})${result.skippedCount > 0 ? `. Skipped ${result.skippedCount} already-booked date${result.skippedCount === 1 ? '' : 's'}.` : '.'}`;
  return res.redirect(`/admin/events?year=${year}#scheduled-${result.createdDates[0]}`);
});

// ── GET /admin/logout ─────────────────────────────────────────
router.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/admin'));
});

module.exports = router;
