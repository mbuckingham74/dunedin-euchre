'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');


const {
  buildMonthlyEventHistory,
  getFourthSaturdayDateKey,
  getFourthSaturdaysForYear,
  hasEventStarted
} = require('../services/events');

test('getFourthSaturdayDateKey returns the fourth Saturday for a month', () => {
  assert.equal(getFourthSaturdayDateKey(2026, 2), '2026-03-28');
  assert.equal(getFourthSaturdayDateKey(2026, 3), '2026-04-25');
  assert.equal(getFourthSaturdayDateKey(2027, 1), '2027-02-27');
});

test('getFourthSaturdaysForYear returns all 12 fourth Saturdays for 2027', () => {
  const slots = getFourthSaturdaysForYear(2027);

  assert.equal(slots.length, 12);
  assert.deepEqual(
    slots.map(slot => slot.dateKey),
    [
      '2027-01-23',
      '2027-02-27',
      '2027-03-27',
      '2027-04-24',
      '2027-05-22',
      '2027-06-26',
      '2027-07-24',
      '2027-08-28',
      '2027-09-25',
      '2027-10-23',
      '2027-11-27',
      '2027-12-25'
    ]
  );
  assert.deepEqual(slots.map(slot => slot.monthIndex), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(slots[0].formattedDate, 'Saturday, January 23, 2027');
});

test('getFourthSaturdaysForYear can exclude past dates', () => {
  assert.deepEqual(
    getFourthSaturdaysForYear(2026, { includePast: false, referenceDate: '2026-12-29' }),
    []
  );

  const remaining = getFourthSaturdaysForYear(2027, { includePast: false, referenceDate: '2027-06-27' });
  assert.deepEqual(
    remaining.map(slot => slot.dateKey),
    ['2027-07-24', '2027-08-28', '2027-09-25', '2027-10-23', '2027-11-27', '2027-12-25']
  );
});

test('getFourthSaturdaysForYear returns no slots for an invalid year', () => {
  assert.deepEqual(getFourthSaturdaysForYear('2027'), []);
  assert.deepEqual(getFourthSaturdaysForYear(2027.5), []);
  assert.deepEqual(getFourthSaturdaysForYear(null), []);
});

test('buildMonthlyEventHistory keeps tonight in upcoming and generates 12 scheduled months', () => {
  const history = buildMonthlyEventHistory([
    { id: 1, event_date: '2026-02-28', title: 'February Euchre' },
    { id: 2, event_date: '2026-03-28', title: 'March Euchre' },
    { id: 3, event_date: '2026-04-25', title: 'April Euchre' }
  ], {
    referenceDate: '2026-03-28',
    monthsAhead: 12
  });

  assert.equal(history.pastEntries.length, 1);
  assert.equal(history.pastEntries[0].dateKey, '2026-02-28');
  assert.equal(history.upcomingEntries.length, 12);
  assert.equal(history.upcomingEntries[0].dateKey, '2026-03-28');
  assert.equal(history.upcomingEntries[0].isToday, true);
  assert.equal(history.upcomingEntries[1].dateKey, '2026-04-25');
  assert.equal(history.upcomingEntries[11].dateKey, '2027-02-27');
});

test('buildMonthlyEventHistory shows empty scheduled months and moves past-today schedules forward', () => {
  const history = buildMonthlyEventHistory([
    { id: 1, event_date: '2026-01-24', title: 'January Euchre' },
    { id: 2, event_date: '2026-03-28', title: 'March Euchre' }
  ], {
    referenceDate: '2026-03-29',
    monthsAhead: 2
  });

  assert.deepEqual(
    history.pastEntries.map(entry => ({ dateKey: entry.dateKey, hasEvent: entry.hasEvent })),
    [
      { dateKey: '2026-01-24', hasEvent: true },
      { dateKey: '2026-02-28', hasEvent: false },
      { dateKey: '2026-03-28', hasEvent: true }
    ]
  );
  assert.deepEqual(
    history.upcomingEntries.map(entry => entry.dateKey),
    ['2026-04-25', '2026-05-23']
  );
});

test('buildMonthlyEventHistory reconciles every non-test game by its actual date (UX-08)', () => {
  const history = buildMonthlyEventHistory([
    { id: 1, event_date: '2026-02-15', title: 'Past Sunday Game' },
    { id: 2, event_date: '2026-04-25', title: 'Upcoming Ordinary Saturday Game' },
    { id: 3, event_date: '2026-05-24', title: 'Upcoming Sunday Game' },
    { id: 4, event_date: '2026-06-27', title: 'Shared Saturday Game A' },
    { id: 5, event_date: '2026-06-27', title: 'Shared Saturday Game B' },
    { id: 6, event_date: '2026-06-27', title: '[TEST] Hidden Test Game' }
  ], {
    referenceDate: '2026-03-28',
    monthsAhead: 3
  });

  // Every real non-test game appears exactly once; the [TEST] game never does.
  const flattenedIds = history.entries.flatMap(entry => entry.events.map(event => event.id));
  assert.deepEqual([...flattenedIds].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(
    [...history.pastEntries, ...history.upcomingEntries].flatMap(entry => entry.events.map(event => event.id)).sort(),
    [1, 2, 3, 4, 5]
  );

  // Entries stay in chronological order by actual / suggested date.
  const dateKeys = history.entries.map(entry => entry.dateKey);
  assert.deepEqual(dateKeys, [...dateKeys].sort());

  // Past: the off-pattern Sunday booking, then the empty fourth-Saturday
  // slot for that month (2026-02-28) as a suggested gap with no event.
  assert.deepEqual(
    history.pastEntries.map(entry => ({
      dateKey: entry.dateKey,
      hasEvent: entry.hasEvent,
      isSuggestedSlot: entry.isSuggestedSlot
    })),
    [
      { dateKey: '2026-02-15', hasEvent: true, isSuggestedSlot: false },
      { dateKey: '2026-02-28', hasEvent: false, isSuggestedSlot: true }
    ]
  );

  // Upcoming: suggested slots for Mar-May (monthsAhead: 3), with the
  // ordinary April game merged into its slot, the May Sunday booking shown
  // in addition to May's empty suggested Saturday, and the June shared
  // Saturday included even though it falls beyond the suggested window.
  assert.deepEqual(
    history.upcomingEntries.map(entry => entry.dateKey),
    ['2026-03-28', '2026-04-25', '2026-05-23', '2026-05-24', '2026-06-27']
  );

  const byDateKey = new Map(history.entries.map(entry => [entry.dateKey, entry]));

  const ordinary = byDateKey.get('2026-04-25');
  assert.equal(ordinary.hasEvent, true);
  assert.equal(ordinary.isSuggestedSlot, false);
  assert.deepEqual(ordinary.events.map(event => event.id), [2]);

  const suggestedMay = byDateKey.get('2026-05-23');
  assert.equal(suggestedMay.hasEvent, false);
  assert.equal(suggestedMay.isSuggestedSlot, true);
  assert.equal(suggestedMay.primaryEvent, null);

  const sunday = byDateKey.get('2026-05-24');
  assert.equal(sunday.hasEvent, true);
  assert.equal(sunday.isSuggestedSlot, false);
  assert.deepEqual(sunday.events.map(event => event.id), [3]);

  const shared = byDateKey.get('2026-06-27');
  assert.equal(shared.hasEvent, true);
  assert.deepEqual(shared.events.map(event => event.id), [4, 5]);
  assert.equal(shared.primaryEvent.id, 4);
});

test('hasEventStarted compares event start times in the configured timezone', () => {
  const event = {
    event_date: '2026-04-25',
    start_time: '18:00'
  };

  assert.equal(
    hasEventStarted(event, {
      referenceDate: new Date('2026-04-25T21:59:00Z'),
      timeZone: 'America/New_York'
    }),
    false
  );
  assert.equal(
    hasEventStarted(event, {
      referenceDate: new Date('2026-04-25T22:00:00Z'),
      timeZone: 'America/New_York'
    }),
    true
  );
});
