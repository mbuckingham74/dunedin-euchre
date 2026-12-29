'use strict';

// Idempotent local-development seed. Refuses to run in production unless
// --force is passed explicitly. Existing rows are reused as-is and never
// overwritten, so re-running (or editing seeded data first) is safe.

if (process.env.NODE_ENV === 'production' && !process.argv.includes('--force')) {
  console.error('Refusing to seed in production. Pass --force only if you really mean it.');
  process.exit(1);
}

const { v4: uuidv4 } = require('uuid');
const db = require('../db/database');
const { getFourthSaturdayDateKey } = require('../services/events');
const {
  buildLocationMapEmbedUrl,
  buildLocationMapLinkUrl,
  normalizeLocationAddress,
} = require('../services/locations');
const { serializeNames } = require('../services/party');
const { reserveEventPublicSlug } = require('../services/public-slugs');

const LOCATIONS = [
  {
    name: 'Dunedin Community Center',
    address: '1920 Pinehurst Road\nDunedin, FL 34698',
  },
  {
    name: 'Honeymoon Island Pavilion',
    address: '1 Causeway Boulevard\nDunedin, FL 34698',
  },
];

// name is the stored display name; partyMembers are the individual people
// behind that one email address (see services/party.js).
const PARTICIPANTS = [
  { name: 'CJ Harris', email: 'cjharris1956@icloud.com', partyMembers: ['CJ Harris'], active: 1 },
  { name: 'Alice Lubowicz and Al', email: 'alice.al.lubowicz@example.com', partyMembers: ['Alice Lubowicz', 'Al Lubowicz'], active: 1 },
  { name: 'Barb Cloudman and Gary', email: 'barb.cloudman@example.com', partyMembers: ['Barb Cloudman', 'Gary Cloudman'], active: 1 },
  { name: 'Charlotte and Chuck Skene', email: 'charlotte.chuck.skene@example.com', partyMembers: ['Charlotte Skene', 'Chuck Skene'], active: 1 },
  { name: "Pat O'Brien and Jo", email: 'pat.obrien@example.com', partyMembers: ["Pat O'Brien", "Jo O'Brien"], active: 1 },
  { name: 'Bob Smith', email: 'bob@example.com', partyMembers: ['Bob Smith'], active: 1 },
  { name: 'Dana Whitfield', email: 'dana.w@example.com', partyMembers: ['Dana Whitfield'], active: 1 },
  { name: 'Frank Delgado', email: 'frank.delgado@example.com', partyMembers: ['Frank Delgado'], active: 1 },
  { name: 'Grace Nguyen', email: 'grace.nguyen@example.com', partyMembers: ['Grace Nguyen'], active: 1 },
  { name: 'Henry Walsh', email: 'henry.walsh@example.com', partyMembers: ['Henry Walsh'], active: 1 },
  { name: 'Iris Patel', email: 'iris.patel@example.com', partyMembers: ['Iris Patel'], active: 1 },
  { name: 'Victor Reyes', email: 'victor.reyes@oldmail.example.com', partyMembers: ['Victor Reyes'], active: 0 },
];

function formatDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function fourthSaturdayKeys() {
  const today = new Date();
  const todayKey = formatDateKey(today);

  const thisYear = today.getFullYear();
  const thisMonth = today.getMonth();
  const thisMonthsFourth = getFourthSaturdayDateKey(thisYear, thisMonth);
  const upcomingFirst = thisMonthsFourth >= todayKey
    ? { year: thisYear, month: thisMonth }
    : { year: thisMonth === 11 ? thisYear + 1 : thisYear, month: thisMonth === 11 ? 0 : thisMonth + 1 };
  const upcomingSecond = upcomingFirst.month === 11
    ? { year: upcomingFirst.year + 1, month: 0 }
    : { year: upcomingFirst.year, month: upcomingFirst.month + 1 };
  const pastMonth = thisMonth === 0
    ? { year: thisYear - 1, month: 11 }
    : { year: thisYear, month: thisMonth - 1 };

  return {
    past: getFourthSaturdayDateKey(pastMonth.year, pastMonth.month),
    upcoming: getFourthSaturdayDateKey(upcomingFirst.year, upcomingFirst.month),
    upcomingNext: getFourthSaturdayDateKey(upcomingSecond.year, upcomingSecond.month),
  };
}

function ensureLocation(location) {
  const address = normalizeLocationAddress(location.address) || '';
  const existing = db.prepare(`
    SELECT * FROM locations
    WHERE name = ? COLLATE NOCASE AND address = ? COLLATE NOCASE
  `).get(location.name, address);
  if (existing) return existing;

  const result = db.prepare(`
    INSERT INTO locations (name, address, location_image, map_embed_url, map_link_url)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    location.name,
    address,
    null,
    buildLocationMapEmbedUrl(address),
    buildLocationMapLinkUrl(address),
  );
  return db.prepare('SELECT * FROM locations WHERE id = ?').get(result.lastInsertRowid);
}

function ensureParticipant(participant) {
  const existing = db.prepare(
    'SELECT * FROM participants WHERE email = ? COLLATE NOCASE',
  ).get(participant.email);
  if (existing) return existing;

  const result = db.prepare(`
    INSERT INTO participants (name, email, rsvp_token, active, party_members)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    participant.name,
    participant.email,
    uuidv4(),
    participant.active,
    serializeNames(participant.partyMembers),
  );
  return db.prepare('SELECT * FROM participants WHERE id = ?').get(result.lastInsertRowid);
}

function usablePublicSlug(eventId, desiredSlug) {
  if (!desiredSlug) return null;
  const taken = db.prepare(`
    SELECT event_id FROM event_public_slugs WHERE slug = ? COLLATE NOCASE
  `).get(desiredSlug);
  if (taken && Number(taken.event_id) !== Number(eventId)) return null;
  return desiredSlug;
}

function ensureEvent(spec) {
  const existing = db.prepare(`
    SELECT * FROM events WHERE event_date = ? AND title = ? ORDER BY id ASC
  `).get(spec.eventDate, spec.title);
  if (existing) return existing;

  const location = spec.location;
  const address = normalizeLocationAddress(location.address);
  const created = db.prepare(`
    INSERT INTO events (
      title, public_slug, event_date, location_id, location_name, location_address,
      location_image, map_image, map_embed_url, map_link_url, start_time, end_time,
      notes, arrival_notes, is_published, show_public_roster
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    spec.title,
    null,
    spec.eventDate,
    location.id,
    location.name,
    address,
    null,
    null,
    location.map_embed_url || buildLocationMapEmbedUrl(address),
    location.map_link_url || buildLocationMapLinkUrl(address),
    '18:00',
    '21:00',
    spec.arrivalNotes,
    spec.arrivalNotes,
    spec.isPublished,
    spec.showPublicRoster,
  );

  const eventId = created.lastInsertRowid;
  const slug = usablePublicSlug(eventId, spec.publicSlug);
  if (slug) {
    db.prepare('UPDATE events SET public_slug = ? WHERE id = ?').run(slug, eventId);
    reserveEventPublicSlug(eventId, slug);
  }
  return db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
}

function ensureResponse(participant, event, response) {
  const existing = db.prepare(
    'SELECT id FROM responses WHERE participant_id = ? AND event_id = ?',
  ).get(participant.id, event.id);
  if (existing) return;

  db.prepare(`
    INSERT INTO responses (participant_id, event_id, status, comment, attendee_names, change_count)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(
    participant.id,
    event.id,
    response.status,
    response.comment || null,
    serializeNames(response.attendeeNames || []),
  );
}

const keys = fourthSaturdayKeys();
const title = 'Dunedin Euchre Night';

let locationRows;
let participantByEmail;
let pastEvent;
let upcomingEvent;
let upcomingNextEvent;

db.transaction(() => {
  locationRows = LOCATIONS.map(ensureLocation);
  participantByEmail = new Map(
    PARTICIPANTS.map(participant => [participant.email.toLowerCase(), ensureParticipant(participant)]),
  );

  const [communityCenter, pavilion] = locationRows;

  pastEvent = ensureEvent({
    title,
    eventDate: keys.past,
    location: communityCenter,
    arrivalNotes: 'Doors open at 5:30 PM. Please park in the main lot.',
    isPublished: 1,
    showPublicRoster: 1,
    publicSlug: `dunedin-euchre-${keys.past}`,
  });

  upcomingEvent = ensureEvent({
    title,
    eventDate: keys.upcoming,
    location: communityCenter,
    arrivalNotes: 'Doors open at 5:30 PM. Please park in the main lot.',
    isPublished: 1,
    showPublicRoster: 1,
    publicSlug: `dunedin-euchre-${keys.upcoming}`,
  });

  upcomingNextEvent = ensureEvent({
    title,
    eventDate: keys.upcomingNext,
    location: pavilion,
    arrivalNotes: 'Meet at the pavilion. Bring a layer — it can be breezy near the water.',
    isPublished: 0,
    showPublicRoster: 0,
    publicSlug: null,
  });

  const byEmail = email => participantByEmail.get(email.toLowerCase());

  const upcomingResponses = [
    ['cjharris1956@icloud.com', { status: 'yes', attendeeNames: ['CJ Harris'] }],
    ['alice.al.lubowicz@example.com', { status: 'yes', attendeeNames: ['Alice Lubowicz', 'Al Lubowicz'], comment: 'See you there!' }],
    ['barb.cloudman@example.com', { status: 'yes', attendeeNames: ['Barb Cloudman'], comment: "Gary has a family thing that evening, so it'll just be me this month. Thanks for organizing — looking forward to it!" }],
    ['charlotte.chuck.skene@example.com', { status: 'maybe', attendeeNames: [], comment: "Possibly — depends on Chuck's work schedule, will confirm by Friday." }],
    ['pat.obrien@example.com', { status: 'no', attendeeNames: [], comment: "Sorry, we can't make it this month." }],
    ['bob@example.com', { status: 'yes', attendeeNames: ['Bob Smith'] }],
    ['frank.delgado@example.com', { status: 'no', attendeeNames: [] }],
    ['grace.nguyen@example.com', { status: 'maybe', attendeeNames: [] }],
    ['iris.patel@example.com', { status: 'yes', attendeeNames: ['Iris Patel'], comment: 'Bringing snacks to share!' }],
    // dana.w@example.com and henry.walsh@example.com intentionally unanswered.
  ];

  const pastResponses = [
    ['cjharris1956@icloud.com', { status: 'yes', attendeeNames: ['CJ Harris'] }],
    ['alice.al.lubowicz@example.com', { status: 'yes', attendeeNames: ['Alice Lubowicz', 'Al Lubowicz'] }],
    ['barb.cloudman@example.com', { status: 'yes', attendeeNames: ['Barb Cloudman', 'Gary Cloudman'] }],
    ['charlotte.chuck.skene@example.com', { status: 'yes', attendeeNames: ['Charlotte Skene', 'Chuck Skene'], comment: 'Great evening!' }],
    ['pat.obrien@example.com', { status: 'yes', attendeeNames: ["Pat O'Brien"] }],
    ['bob@example.com', { status: 'no', attendeeNames: [] }],
    ['dana.w@example.com', { status: 'yes', attendeeNames: ['Dana Whitfield'] }],
    ['frank.delgado@example.com', { status: 'maybe', attendeeNames: [] }],
    ['grace.nguyen@example.com', { status: 'yes', attendeeNames: ['Grace Nguyen'] }],
    ['henry.walsh@example.com', { status: 'no', attendeeNames: [] }],
    // iris.patel@example.com intentionally unanswered for the past event.
  ];

  for (const [email, response] of upcomingResponses) {
    ensureResponse(byEmail(email), upcomingEvent, response);
  }
  for (const [email, response] of pastResponses) {
    ensureResponse(byEmail(email), pastEvent, response);
  }
})();

function countByIds(ids, existsStmt) {
  return ids.reduce((total, id) => total + (existsStmt.get(id) ? 1 : 0), 0);
}

const locationCount = countByIds(locationRows.map(row => row.id), db.prepare('SELECT 1 FROM locations WHERE id = ?'));
const participantCount = countByIds([...participantByEmail.values()].map(row => row.id), db.prepare('SELECT 1 FROM participants WHERE id = ?'));
const eventIds = [pastEvent.id, upcomingEvent.id, upcomingNextEvent.id];
const eventCount = countByIds(eventIds, db.prepare('SELECT 1 FROM events WHERE id = ?'));
const responseCount = db.prepare(`
  SELECT COUNT(*) AS n FROM responses WHERE event_id IN (?, ?, ?)
`).get(...eventIds).n;

const adminEmail = process.env.ADMIN_EMAIL || 'admin@dunedin-euchre.local';

console.log('Dev seed complete (idempotent):');
console.log(`  Locations:   ${locationCount} seeded -> ${locationRows.map(row => row.name).join(', ')}`);
console.log(`  Participants: ${participantCount} seeded (${PARTICIPANTS.filter(p => p.active).length} active, ${PARTICIPANTS.filter(p => !p.active).length} inactive)`);
console.log(`  Events:      ${eventCount} seeded -> past ${pastEvent.event_date} (published), upcoming ${upcomingEvent.event_date} (published), next ${upcomingNextEvent.event_date} (draft)`);
console.log(`  Responses:   ${responseCount} on seeded events`);
console.log(`Log in: open http://localhost:3456/admin and request a link for ${adminEmail}, then check http://localhost:8025 for the local mail sink.`);
