'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const rootDir = path.join(__dirname, '..');
const viewsDir = path.join(rootDir, 'views');
const adminJsSource = fs.readFileSync(path.join(rootDir, 'public/js/admin.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(rootDir, 'server.js'), 'utf8');

function listEjsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(dir, entry.name);
    return entry.isDirectory() ? listEjsFiles(entryPath) : [entryPath];
  }).filter(filePath => filePath.endsWith('.ejs'));
}

function readView(relativePath) {
  return fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
}

test('no inline event handler attributes remain in any view template', () => {
  const offenders = [];
  for (const filePath of listEjsFiles(viewsDir)) {
    const source = fs.readFileSync(filePath, 'utf8');
    const matches = source.match(/\son[a-z]+\s*=/gi) || [];
    for (const match of matches) {
      offenders.push(`${path.relative(rootDir, filePath)}: ${match.trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('CSP is not loosened with scriptSrcAttr', () => {
  assert.doesNotMatch(serverSource, /scriptSrcAttr/);
});

test('consequential forms use data-confirm instead of inline onsubmit handlers', () => {
  const expectations = [
    ['views/admin/dashboard.ejs', 'data-confirm="Delete this event and all of its RSVP responses? This cannot be undone."'],
    ['views/admin/event-edit.ejs', 'data-confirm="Delete this event and all of its RSVP responses? This cannot be undone."'],
    ['views/admin/testing.ejs', 'data-confirm="Clear all responses for this [TEST] event?"'],
    ['views/admin/notifications.ejs', 'data-confirm="Send this test email to the configured admin addresses only?"'],
    ['views/admin/notifications.ejs', 'data-confirm="Restore the original wording for this email?"'],
    ['views/admin/invite-status.ejs', 'data-confirm="Send the live RSVP invite to <%= entry.participant.email %>?"'],
    ['views/admin/invite-preview.ejs', 'data-confirm="Queue the reminder email for <%= formatReminderTimestamp(defaultReminderSchedule.scheduledAt) %>?"'],
    ['views/admin/invite-preview.ejs', 'data-confirm="Send RSVP emails now to <%= inviteAudience.sentence %>?"']
  ];

  for (const [relativePath, expected] of expectations) {
    assert.ok(readView(relativePath).includes(expected), `${relativePath} should contain ${expected}`);
  }
});

test('delete-location submit button inside the update form uses data-confirm', () => {
  const source = readView('views/admin/locations.ejs');
  assert.match(source, /formaction="\/admin\/locations\/<%= location\.id %>\/delete"/);
  assert.ok(source.includes('data-confirm="Delete this saved location? Existing events will keep their current venue details."'));
  assert.doesNotMatch(source, /\sonclick\s*=/i);
});

test('admin views that need the rewired listeners load admin.js via assetPath', () => {
  const views = [
    'views/admin/dashboard.ejs',
    'views/admin/events.ejs',
    'views/admin/stats.ejs',
    'views/admin/participants.ejs',
    'views/admin/locations.ejs',
    'views/admin/testing.ejs',
    'views/admin/notifications.ejs',
    'views/admin/event-edit.ejs',
    'views/admin/invite-status.ejs',
    'views/admin/invite-preview.ejs'
  ];

  for (const relativePath of views) {
    assert.ok(
      readView(relativePath).includes("<%= assetPath('/js/admin.js') %>"),
      `${relativePath} should load admin.js`
    );
  }
});

test('toggle, modal, and sort controls use data attributes instead of inline handlers', () => {
  const dashboard = readView('views/admin/dashboard.ejs');
  assert.equal((dashboard.match(/data-form-toggle="create-form"/g) || []).length, 2);
  assert.doesNotMatch(dashboard, /function toggleForm/);

  const events = readView('views/admin/events.ejs');
  assert.match(events, /data-scheduled-create-open="<%= entry\.dateKey %>"/);
  assert.match(events, /data-scheduled-create-modal="<%= entry\.dateKey %>"/);
  assert.match(events, /data-scheduled-create-close="<%= entry\.dateKey %>"/);
  assert.doesNotMatch(events, /function openScheduledCreateModal/);

  const stats = readView('views/admin/stats.ejs');
  assert.match(stats, /data-sort-col="attendance" data-sort-dir="desc"/);
  assert.match(stats, /data-sort-col="attendance" data-sort-dir="asc"/);
  assert.match(stats, /data-sort-col="name" data-sort-dir="asc"/);
  assert.doesNotMatch(stats, /function sortTable/);

  const participants = readView('views/admin/participants.ejs');
  assert.match(participants, /data-modal-backdrop="edit-modal"/);
  assert.match(participants, /data-modal-backdrop="response-modal"/);
  assert.match(participants, /data-close-modal="edit-modal"/);
  assert.match(participants, /data-close-modal="response-modal"/);
  // Page-specific helpers remain available (also used by the Escape handler).
  assert.match(participants, /function closeEditModal\(/);
  assert.match(participants, /function closeResponseModal\(/);
});

test('admin.js wires the data-* replacements', () => {
  for (const expected of [
    'form[data-confirm]',
    'button[data-confirm], input[data-confirm]',
    '[data-form-toggle]',
    '[data-scheduled-create-open]',
    '[data-scheduled-create-close]',
    '[data-scheduled-create-modal]',
    '[data-close-modal]',
    '[data-modal-backdrop]',
    '[data-sort-col]',
    '[data-bulk-schedule-select]'
  ]) {
    assert.ok(adminJsSource.includes(expected), `admin.js should reference ${expected}`);
  }
});

function fakeElement({ dataset = {}, style = {} } = {}) {
  const element = {
    dataset,
    style,
    handlers: {},
    attributes: {},
    focused: 0,
    addEventListener(type, handler) {
      element.handlers[type] = handler;
    },
    setAttribute(name, value) {
      element.attributes[name] = value;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(element.attributes, name)
        ? element.attributes[name]
        : null;
    },
    focus() {
      element.focused += 1;
    },
    querySelector() {
      return null;
    }
  };
  return element;
}

function loadAdmin({ bySelector = {}, byId = {}, querySelectorResult = null, windowExtra = {} } = {}) {
  const documentListeners = {};
  const documentFake = {
    querySelectorAll(selector) {
      return bySelector[selector] || [];
    },
    querySelector() {
      return querySelectorResult;
    },
    getElementById(id) {
      return byId[id] || null;
    },
    addEventListener(type, handler) {
      documentListeners[type] = handler;
    },
    body: {
      classList: {
        toggles: [],
        toggle(name, force) {
          this.toggles.push([name, force]);
        }
      }
    }
  };
  const windowFake = {
    location: { hash: '', href: 'http://localhost/admin/events?createDate=2026-01-24' },
    confirm: () => true,
    history: { replaceState() {} },
    ...windowExtra
  };
  vm.runInNewContext(adminJsSource, {
    document: documentFake,
    window: windowFake,
    URL,
    console
  });
  return { windowFake, documentFake, documentListeners };
}

test('button[data-confirm] click handler cancels form submission when declined', () => {
  let accepted = false;
  let confirmedMessage = null;
  const deleteButton = fakeElement({
    dataset: { confirm: 'Delete this saved location? Existing events will keep their current venue details.' }
  });
  loadAdmin({
    bySelector: { 'button[data-confirm], input[data-confirm]': [deleteButton] },
    windowExtra: {
      confirm: message => {
        confirmedMessage = message;
        return accepted;
      }
    }
  });

  let prevented = false;
  deleteButton.handlers.click({ preventDefault: () => { prevented = true; } });
  assert.equal(confirmedMessage, 'Delete this saved location? Existing events will keep their current venue details.');
  assert.equal(prevented, true);

  accepted = true;
  prevented = false;
  deleteButton.handlers.click({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false);
});

test('dashboard toggle opens the create form and returns focus to the opener on cancel', () => {
  const createForm = fakeElement({ style: { display: 'none' } });
  let scrolled = false;
  createForm.scrollIntoView = () => { scrolled = true; };
  createForm.contains = node => node === cancelButton;

  const opener = fakeElement({ dataset: { formToggle: 'create-form' } });
  const cancelButton = fakeElement({ dataset: { formToggle: 'create-form' } });

  loadAdmin({
    bySelector: { '[data-form-toggle]': [opener, cancelButton] },
    byId: { 'create-form': createForm }
  });

  opener.handlers.click();
  assert.equal(createForm.style.display, 'block');
  assert.equal(scrolled, true);
  assert.equal(opener.attributes['aria-expanded'], 'true');
  assert.equal(cancelButton.attributes['aria-expanded'], 'true');

  cancelButton.handlers.click();
  assert.equal(createForm.style.display, 'none');
  assert.equal(opener.focused, 1);
  assert.equal(opener.attributes['aria-expanded'], 'false');
});

test('scheduled create modal opens, ignores inner clicks, closes on backdrop/cancel/Escape', () => {
  const dateKey = '2026-01-24';
  const focusTarget = fakeElement();
  const modal = fakeElement({
    dataset: { scheduledCreateModal: dateKey },
    style: { display: 'none' }
  });
  modal.querySelector = () => focusTarget;

  const opener = fakeElement({ dataset: { scheduledCreateOpen: dateKey } });
  const cancelButton = fakeElement({ dataset: { scheduledCreateClose: dateKey } });
  const innerBox = fakeElement();

  const { documentListeners } = loadAdmin({
    bySelector: {
      '[data-scheduled-create-open]': [opener],
      '[data-scheduled-create-close]': [cancelButton],
      '[data-scheduled-create-modal]': [modal],
      '.scheduled-create-modal': [modal]
    },
    byId: { [`create-modal-${dateKey}`]: modal }
  });

  opener.handlers.click();
  assert.equal(modal.style.display, 'flex');
  assert.equal(focusTarget.focused, 1);

  // Clicks inside the box bubble to the overlay but must not close it.
  modal.handlers.click({ target: innerBox });
  assert.equal(modal.style.display, 'flex');

  modal.handlers.click({ target: modal });
  assert.equal(modal.style.display, 'none');

  opener.handlers.click();
  assert.equal(modal.style.display, 'flex');
  cancelButton.handlers.click();
  assert.equal(modal.style.display, 'none');

  opener.handlers.click();
  assert.equal(modal.style.display, 'flex');
  documentListeners.keydown({ key: 'Escape' });
  assert.equal(modal.style.display, 'none');
});

test('participant modal cancel/backdrop wiring delegates to page close helpers', () => {
  let editClosed = 0;
  let responseClosed = 0;
  const editCancel = fakeElement({ dataset: { closeModal: 'edit-modal' } });
  const responseCancel = fakeElement({ dataset: { closeModal: 'response-modal' } });
  const editOverlay = fakeElement({ dataset: { modalBackdrop: 'edit-modal' } });
  const responseOverlay = fakeElement({ dataset: { modalBackdrop: 'response-modal' } });
  const innerBox = fakeElement();

  loadAdmin({
    bySelector: {
      '[data-close-modal]': [editCancel, responseCancel],
      '[data-modal-backdrop]': [editOverlay, responseOverlay]
    },
    windowExtra: {
      closeEditModal: () => { editClosed += 1; },
      closeResponseModal: () => { responseClosed += 1; }
    }
  });

  editCancel.handlers.click();
  assert.equal(editClosed, 1);

  responseCancel.handlers.click();
  assert.equal(responseClosed, 1);

  editOverlay.handlers.click({ target: innerBox });
  assert.equal(editClosed, 1);

  editOverlay.handlers.click({ target: editOverlay });
  assert.equal(editClosed, 2);

  responseOverlay.handlers.click({ target: responseOverlay });
  assert.equal(responseClosed, 2);
});

test('stats sort buttons reorder mixed rows ascending, descending, and by name', () => {
  const makeRow = (name, attendance, changes) => fakeElement({
    dataset: { name, attendance: String(attendance), changes: String(changes) }
  });
  let orderedRows = [
    makeRow('Charlie', 50, 2),
    makeRow('alice', -1, -1),
    makeRow('Bob', 90, 5),
    makeRow('dana', 70, 1)
  ];
  const tbody = {
    querySelectorAll() {
      return orderedRows.slice();
    },
    appendChild(row) {
      orderedRows = orderedRows.filter(existing => existing !== row);
      orderedRows.push(row);
    }
  };
  const names = () => orderedRows.map(row => row.dataset.name);

  const attendanceDesc = fakeElement({ dataset: { sortCol: 'attendance', sortDir: 'desc' } });
  const attendanceAsc = fakeElement({ dataset: { sortCol: 'attendance', sortDir: 'asc' } });
  const nameAsc = fakeElement({ dataset: { sortCol: 'name', sortDir: 'asc' } });

  loadAdmin({
    bySelector: { '[data-sort-col]': [attendanceDesc, attendanceAsc, nameAsc] },
    querySelectorResult: tbody
  });

  attendanceDesc.handlers.click();
  assert.deepEqual(names(), ['Bob', 'dana', 'Charlie', 'alice']);

  attendanceAsc.handlers.click();
  assert.deepEqual(names(), ['alice', 'Charlie', 'dana', 'Bob']);

  nameAsc.handlers.click();
  assert.deepEqual(names(), ['alice', 'Bob', 'Charlie', 'dana']);
});

test('bulk schedule select buttons check and uncheck only enabled date checkboxes in their form', () => {
  const inputs = [
    { disabled: false, checked: false },
    { disabled: true, checked: false },
    { disabled: false, checked: true }
  ];
  const form = {
    querySelectorAll(selector) {
      assert.equal(selector, 'input[name="event_dates"]');
      return inputs;
    }
  };
  const selectAllButton = fakeElement({ dataset: { bulkScheduleSelect: 'all' } });
  selectAllButton.closest = selector => (selector === '.bulk-schedule-form' ? form : null);
  const clearAllButton = fakeElement({ dataset: { bulkScheduleSelect: 'none' } });
  clearAllButton.closest = selector => (selector === '.bulk-schedule-form' ? form : null);

  loadAdmin({
    bySelector: { '[data-bulk-schedule-select]': [selectAllButton, clearAllButton] }
  });

  selectAllButton.handlers.click();
  assert.deepEqual(inputs.map(input => input.checked), [true, false, true]);

  // Park the disabled checkbox as checked so Clear all must leave it alone.
  inputs[1].checked = true;
  clearAllButton.handlers.click();
  assert.deepEqual(inputs.map(input => input.checked), [false, true, false]);
});
