'use strict';

const MAX_PARTY_MEMBERS = 8;

function normalizeName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function splitNames(value) {
  if (Array.isArray(value)) {
    return value.flatMap(item => splitNames(item));
  }

  return String(value || '')
    .split(/[\n,;]+/)
    .map(normalizeName)
    .filter(Boolean);
}

function uniqueNames(names) {
  const seen = new Set();
  const result = [];

  for (const name of Array.isArray(names) ? names : []) {
    const normalized = normalizeName(name);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }

  return result;
}

function parseStoredNames(value) {
  if (!value) return [];

  if (Array.isArray(value)) {
    return uniqueNames(value);
  }

  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return uniqueNames(parsed);
    }
  } catch (error) {
    // Fall through to plain-text parsing for legacy or hand-edited values.
  }

  return uniqueNames(splitNames(value));
}

function inferHouseholdPartyMembers(value) {
  const normalized = normalizeName(value);
  if (!normalized) return [];

  const match = normalized.match(/^(.*?)\s(?:and|&|\+)\s(.*?)$/i);
  if (!match) return [normalized];

  const left = normalizeName(match[1]);
  const right = normalizeName(match[2]);
  if (!(left && right)) return [normalized];

  const leftWords = left.split(' ');
  const rightWords = right.split(' ');
  const leftHasSurname = leftWords.length > 1;
  const rightSurname = rightWords.length > 1 ? rightWords[rightWords.length - 1] : '';
  const expandedLeft = !leftHasSurname && rightSurname ? `${left} ${rightSurname}` : left;

  return uniqueNames([expandedLeft, right]);
}

function parsePartyMembersInput(value, fallbackName = '') {
  const parsed = uniqueNames(splitNames(value));
  if (parsed.length > 0) return parsed;

  return inferHouseholdPartyMembers(fallbackName);
}

function getPartyMembersValidationError(partyMembers) {
  if (!Array.isArray(partyMembers) || partyMembers.length === 0) {
    return 'At least one party member name is required.';
  }

  if (partyMembers.length > MAX_PARTY_MEMBERS) {
    return `Party members are limited to ${MAX_PARTY_MEMBERS} names per invite.`;
  }

  return null;
}

function serializeNames(names) {
  return JSON.stringify(uniqueNames(names));
}

function buildParticipantDisplayName(names) {
  const normalized = uniqueNames(names);
  if (normalized.length === 0) return '';
  if (normalized.length === 1) return normalized[0];

  if (normalized.length === 2) {
    const [first, second] = normalized;
    const firstWords = first.split(' ');
    const secondWords = second.split(' ');
    const firstSurname = firstWords.length > 1 ? firstWords[firstWords.length - 1] : '';
    const secondSurname = secondWords.length > 1 ? secondWords[secondWords.length - 1] : '';

    if (firstSurname && firstSurname.toLowerCase() === secondSurname.toLowerCase()) {
      return `${firstWords.slice(0, -1).join(' ')} and ${second}`;
    }
  }

  return formatNameList(normalized);
}

function getParticipantPartyMembers(participant) {
  const stored = parseStoredNames(participant && participant.party_members);
  if (stored.length > 1) return stored;
  if (stored.length === 1) {
    const inferredStored = inferHouseholdPartyMembers(stored[0]);
    if (inferredStored.length > 1) return inferredStored;
    return stored;
  }

  const fallback = normalizeName(participant && participant.name);
  return inferHouseholdPartyMembers(fallback);
}

function sanitizeSelectedAttendees(participant, selectedNames) {
  const partyMembers = getParticipantPartyMembers(participant);
  const allowed = new Set(partyMembers.map(name => name.toLowerCase()));

  return parseStoredNames(selectedNames).filter(name => allowed.has(name.toLowerCase()));
}

function getSelectedAttendeeNames(response, participant) {
  if (!response || response.status !== 'yes') return [];

  const selected = sanitizeSelectedAttendees(participant, parseStoredNames(response.attendee_names));
  return selected.length > 0 ? selected : getParticipantPartyMembers(participant);
}

function buildPartyResponseView(record) {
  const partyMembers = getParticipantPartyMembers(record);
  const attendeeNames = getSelectedAttendeeNames(record, record);
  const attendeeKeys = new Set(attendeeNames.map(name => name.toLowerCase()));

  let maybeNames = [];
  let declinedNames = [];
  let pendingNames = [];

  if (!record || !record.status) {
    pendingNames = partyMembers.slice();
  } else if (record.status === 'maybe') {
    maybeNames = partyMembers.slice();
  } else if (record.status === 'no') {
    declinedNames = partyMembers.slice();
  } else if (record.status === 'yes') {
    declinedNames = partyMembers.filter(name => !attendeeKeys.has(name.toLowerCase()));
  }

  return {
    ...record,
    party_members: serializeNames(partyMembers),
    partyMembers,
    partySize: partyMembers.length,
    attendeeNames,
    maybeNames,
    declinedNames,
    pendingNames
  };
}

function expandRosterIndividuals(roster) {
  const expanded = [];

  for (const entry of Array.isArray(roster) ? roster : []) {
    for (const name of entry.attendeeNames || []) {
      expanded.push({ name, status: 'yes' });
    }
    for (const name of entry.maybeNames || []) {
      expanded.push({ name, status: 'maybe' });
    }
    for (const name of entry.declinedNames || []) {
      expanded.push({ name, status: 'no' });
    }
  }

  return expanded;
}

function getEntryPartySize(entry) {
  if (!entry) return 0;
  if (Array.isArray(entry.partyMembers)) return entry.partyMembers.length;
  if (Number.isFinite(entry.partySize)) return entry.partySize;
  return getParticipantPartyMembers(entry).length;
}

function getIndividualCounts(roster) {
  const entries = Array.isArray(roster) ? roster : [];
  const counts = { yes: 0, maybe: 0, no: 0, pending: 0, invited: 0, responded: 0 };

  for (const entry of entries) {
    counts.yes += (entry.attendeeNames || []).length;
    counts.maybe += (entry.maybeNames || []).length;
    counts.no += (entry.declinedNames || []).length;
    counts.pending += (entry.pendingNames || []).length;
    counts.invited += getEntryPartySize(entry);
  }

  counts.responded = counts.invited - counts.pending;

  // Address/household-level figures, kept alongside the person-level ones
  // above: one roster entry is one email address. A single household reply
  // can account for several people, so the two units must never be summed
  // or labelled interchangeably.
  counts.addresses = entries.length;
  counts.addressesResponded = entries.filter(entry => Boolean(entry.status)).length;
  counts.addressesPending = counts.addresses - counts.addressesResponded;
  counts.people = counts.invited;
  counts.totalPeople = counts.invited;
  counts.totalAddresses = counts.addresses;
  counts.peopleResponded = counts.responded;
  counts.respondedAddresses = counts.addressesResponded;
  return counts;
}

function formatPeopleLabel(count) {
  const normalized = Number(count) || 0;
  return `${normalized} ${normalized === 1 ? 'person' : 'people'}`;
}

function formatAddressLabel(count) {
  const normalized = Number(count) || 0;
  return `${normalized} ${normalized === 1 ? 'address' : 'addresses'}`;
}

function formatAddressesAndPeople(addressCount, peopleCount) {
  return `${formatAddressLabel(addressCount)} (${formatPeopleLabel(peopleCount)})`;
}

function formatAddressesRepresentingPeople(addressCount, peopleCount) {
  const normalized = Number(addressCount) || 0;
  return `${normalized} email address${normalized === 1 ? '' : 'es'} representing ${formatPeopleLabel(peopleCount)}`;
}

function getAudienceCounts(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const addressCount = list.length;
  const peopleCount = list.reduce((sum, entry) => sum + getEntryPartySize(entry), 0);
  return {
    addressCount,
    peopleCount,
    label: formatAddressesAndPeople(addressCount, peopleCount),
    sentence: formatAddressesRepresentingPeople(addressCount, peopleCount)
  };
}

function formatAddressReplySummary(counts) {
  const source = counts || {};
  const peopleResponded = Number.isFinite(source.peopleResponded)
    ? source.peopleResponded
    : (Number(source.yes || 0) + Number(source.maybe || 0) + Number(source.no || 0));
  const addressesResponded = Number(
    source.addressesResponded ?? source.respondedAddresses ?? 0
  );
  const addresses = Number(source.addresses ?? source.totalAddresses ?? 0);
  return `${formatPeopleLabel(peopleResponded)} accounted for (${addressesResponded} of ${formatAddressLabel(addresses)} replied)`;
}

function formatPeopleSummary(counts) {
  const source = counts || {};
  const coming = Number(source.yes || 0);
  const declined = Number(source.no || 0);
  const maybe = Number(source.maybe || 0);
  const noReply = Number(source.none ?? source.pending ?? 0);
  const totalPeople = Number.isFinite(source.totalPeople)
    ? source.totalPeople
    : (coming + declined + maybe + noReply);
  const addresses = Number(source.addresses ?? source.totalAddresses ?? 0);
  return `${coming} coming, ${declined} declined, ${maybe} maybe, ${noReply} no reply — `
    + `${formatPeopleLabel(totalPeople)} on today's active list (${formatAddressLabel(addresses)}). `
    + `${formatAddressReplySummary(source)}.`;
}

function formatNameList(names) {
  const normalized = uniqueNames(names);
  if (normalized.length === 0) return '';
  if (normalized.length === 1) return normalized[0];
  if (normalized.length === 2) return `${normalized[0]} and ${normalized[1]}`;
  return `${normalized.slice(0, -1).join(', ')}, and ${normalized[normalized.length - 1]}`;
}

module.exports = {
  MAX_PARTY_MEMBERS,
  buildParticipantDisplayName,
  buildPartyResponseView,
  expandRosterIndividuals,
  formatAddressLabel,
  formatAddressReplySummary,
  formatAddressesAndPeople,
  formatAddressesRepresentingPeople,
  formatNameList,
  formatPeopleLabel,
  formatPeopleSummary,
  getAudienceCounts,
  getEntryPartySize,
  getIndividualCounts,
  getParticipantPartyMembers,
  getPartyMembersValidationError,
  getSelectedAttendeeNames,
  parsePartyMembersInput,
  parseStoredNames,
  sanitizeSelectedAttendees,
  serializeNames
};
