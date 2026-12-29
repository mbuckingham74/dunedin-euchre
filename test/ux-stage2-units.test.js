'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  buildPartyResponseView,
  formatAddressLabel,
  formatAddressReplySummary,
  formatAddressesAndPeople,
  formatAddressesRepresentingPeople,
  formatPeopleLabel,
  formatPeopleSummary,
  getAudienceCounts,
  getIndividualCounts
} = require('../services/party');

const rootDir = path.join(__dirname, '..');

function readView(relativePath) {
  return fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
}

// UX-10 fixture: one two-person household plus three single players.
function fixtureParticipants() {
  return [
    {
      name: 'Alice and Bob',
      email: 'alice-bob@example.com',
      party_members: JSON.stringify(['Alice', 'Bob'])
    },
    { name: 'Carol', email: 'carol@example.com', party_members: JSON.stringify(['Carol']) },
    { name: 'Dan', email: 'dan@example.com', party_members: JSON.stringify(['Dan']) },
    { name: 'Eve', email: 'eve@example.com', party_members: JSON.stringify(['Eve']) }
  ];
}

function fixtureRoster() {
  const [household, ...singles] = fixtureParticipants();
  return [
    buildPartyResponseView({
      ...household,
      status: 'yes',
      attendee_names: JSON.stringify(['Alice'])
    }),
    ...singles.map(participant => buildPartyResponseView({ ...participant, status: null }))
  ];
}

test('address/people labels handle singular and plural cleanly', () => {
  assert.equal(formatPeopleLabel(1), '1 person');
  assert.equal(formatPeopleLabel(2), '2 people');
  assert.equal(formatPeopleLabel(5), '5 people');
  assert.equal(formatPeopleLabel(0), '0 people');

  assert.equal(formatAddressLabel(1), '1 address');
  assert.equal(formatAddressLabel(4), '4 addresses');

  assert.equal(formatAddressesAndPeople(1, 1), '1 address (1 person)');
  assert.equal(formatAddressesAndPeople(1, 2), '1 address (2 people)');
  assert.equal(formatAddressesAndPeople(4, 5), '4 addresses (5 people)');

  assert.equal(formatAddressesRepresentingPeople(1, 1), '1 email address representing 1 person');
  assert.equal(formatAddressesRepresentingPeople(1, 2), '1 email address representing 2 people');
  assert.equal(
    formatAddressesRepresentingPeople(4, 5),
    '4 email addresses representing 5 people'
  );
});

test('getAudienceCounts reconciles the UX-10 fixture as 4 addresses / 5 people', () => {
  const audience = getAudienceCounts(fixtureParticipants());

  assert.equal(audience.addressCount, 4);
  assert.equal(audience.peopleCount, 5);
  assert.equal(audience.label, '4 addresses (5 people)');
  assert.equal(audience.sentence, '4 email addresses representing 5 people');
});

test('getAudienceCounts handles stored, mapped, and roster-view entries', () => {
  assert.deepEqual(
    getAudienceCounts([{ name: 'Alice' }]),
    {
      addressCount: 1,
      peopleCount: 1,
      label: '1 address (1 person)',
      sentence: '1 email address representing 1 person'
    }
  );
  assert.equal(getAudienceCounts([{ name: 'Alice and Bob' }]).label, '1 address (2 people)');
  assert.equal(
    getAudienceCounts([{ partyMembers: ['Alice', 'Bob'] }, { partyMembers: ['Carol'] }]).label,
    '2 addresses (3 people)'
  );
  assert.equal(getAudienceCounts(fixtureRoster()).label, '4 addresses (5 people)');
  assert.equal(getAudienceCounts([]).label, '0 addresses (0 people)');
});

test('split household counts as people in the snapshot and one replied address', () => {
  const counts = getIndividualCounts(fixtureRoster());

  // People-level: Alice coming, Bob declined, Carol/Dan/Eve no reply.
  assert.equal(counts.yes, 1);
  assert.equal(counts.no, 1);
  assert.equal(counts.maybe, 0);
  assert.equal(counts.pending, 3);
  assert.equal(counts.invited, 5);
  assert.equal(counts.people, 5);
  assert.equal(counts.totalPeople, 5);
  assert.equal(counts.responded, 2);
  assert.equal(counts.peopleResponded, 2);

  // Address/household-level: only the Alice-and-Bob address replied.
  assert.equal(counts.addresses, 4);
  assert.equal(counts.totalAddresses, 4);
  assert.equal(counts.addressesResponded, 1);
  assert.equal(counts.respondedAddresses, 1);
  assert.equal(counts.addressesPending, 3);
});

test('people summary sentence names people, active list, addresses, and replied addresses', () => {
  const individual = getIndividualCounts(fixtureRoster());
  const counts = { ...individual, none: individual.pending };

  assert.equal(
    formatPeopleSummary(counts),
    "1 coming, 1 declined, 0 maybe, 3 no reply — 5 people on today's active list (4 addresses). "
      + '2 people accounted for (1 of 4 addresses replied).'
  );
  assert.equal(
    formatAddressReplySummary(counts),
    '2 people accounted for (1 of 4 addresses replied)'
  );
});

test('touched templates use the unit helpers instead of conflated counts', () => {
  const dashboard = readView('views/admin/dashboard.ejs');
  assert.ok(dashboard.includes('formatPeopleSummary(counts)'));
  // formatPeopleSummary already includes the address-reply sentence; the template must not duplicate it.
  assert.doesNotMatch(dashboard, /formatAddressReplySummary\(counts\)/);
  assert.ok(dashboard.includes('<span class="count-lbl">Coming</span>'));
  assert.ok(dashboard.includes('<span class="count-lbl">Maybe</span>'));
  assert.ok(dashboard.includes('<span class="count-lbl">Can\'t come</span>'));
  assert.ok(dashboard.includes('<span class="count-lbl">No reply yet</span>'));
  assert.ok(dashboard.includes('activeAudience.addressCount'));
  assert.doesNotMatch(dashboard, /invited player/);
  assert.doesNotMatch(dashboard, /<%= respondedCount %> responded/);

  const invitePreview = readView('views/admin/invite-preview.ejs');
  assert.ok(invitePreview.includes('inviteAudience.label'));
  assert.ok(invitePreview.includes('inviteAudience.sentence'));
  assert.doesNotMatch(invitePreview, /inviteParticipants\.length.*invitee/);

  const inviteStatus = readView('views/admin/invite-status.ejs');
  assert.ok(inviteStatus.includes('inviteAudience.label'));
  assert.ok(inviteStatus.includes('Delivered (addresses)'));
  assert.ok(inviteStatus.includes('active addresses show confirmed delivery'));

  const participants = readView('views/admin/participants.ejs');
  assert.ok(participants.includes('activeAudience.addressCount'));
  assert.ok(participants.includes('formatPeopleLabel(activeAudience.peopleCount)'));

  const roster = readView('views/admin/roster.ejs');
  assert.ok(roster.includes('activeAudience.addressCount'));
  assert.ok(roster.includes('formatPeopleLabel(activeAudience.peopleCount)'));

  for (const relativePath of [
    'views/admin/dashboard.ejs',
    'views/admin/invite-preview.ejs',
    'views/admin/invite-status.ejs',
    'views/admin/participants.ejs',
    'views/admin/roster.ejs'
  ]) {
    assert.doesNotMatch(readView(relativePath), /\son[a-z]+\s*=/i, `${relativePath} has an inline handler`);
  }
});
