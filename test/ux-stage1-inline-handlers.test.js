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
const cssSource = fs.readFileSync(path.join(rootDir, 'public/css/styles.css'), 'utf8');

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
    'views/admin/roster.ejs',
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
  assert.equal((dashboard.match(/data-form-toggle="create-form"/g) || []).length, 3);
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
  const roster = readView('views/admin/roster.ejs');
  assert.doesNotMatch(participants, /data-modal-backdrop="edit-modal"/);
  assert.match(participants, /data-modal-backdrop="response-modal"/);
  assert.doesNotMatch(participants, /data-close-modal="edit-modal"/);
  assert.match(participants, /data-close-modal="response-modal"/);
  assert.match(roster, /data-modal-backdrop="edit-modal"/);
  assert.match(roster, /data-close-modal="edit-modal"/);
  assert.doesNotMatch(roster, /data-modal-backdrop="response-modal"/);
  // Page-specific helpers remain available (also used by the Escape handler).
  assert.doesNotMatch(participants, /function closeEditModal\(/);
  assert.match(participants, /function closeResponseModal\(/);
  assert.match(roster, /function closeEditModal\(/);
  assert.ok(roster.includes("<%= assetPath('/js/admin.js') %>"));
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
    '[data-bulk-schedule-select]',
    '[data-nav-menu-toggle]',
    'select[data-auto-submit]'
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

function loadAdmin({ bySelector = {}, byId = {}, querySelectorResult = null, windowExtra = {}, activeElement = undefined } = {}) {
  const documentListeners = {};
  const documentFake = {
    activeElement,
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

test('select[data-auto-submit] submits its form on change via requestSubmit with submit fallback', () => {
  let requestSubmitCalls = 0;
  let submitCalls = 0;
  let fallbackCalls = 0;

  const withRequestSubmit = fakeElement();
  withRequestSubmit.form = {
    requestSubmit: () => { requestSubmitCalls += 1; },
    submit: () => { submitCalls += 1; }
  };
  const withSubmitOnly = fakeElement();
  withSubmitOnly.form = {
    submit: () => { fallbackCalls += 1; }
  };
  const withoutForm = fakeElement();

  loadAdmin({
    bySelector: { 'select[data-auto-submit]': [withRequestSubmit, withSubmitOnly, withoutForm] }
  });

  withRequestSubmit.handlers.change();
  assert.equal(requestSubmitCalls, 1);
  assert.equal(submitCalls, 0);

  withSubmitOnly.handlers.change();
  assert.equal(fallbackCalls, 1);

  // A select outside any form is a no-op rather than an error.
  withoutForm.handlers.change();
});

test('dashboard template uses a single card with an auto-submit month switcher and conditional Recent replies', () => {
  const dashboard = readView('views/admin/dashboard.ejs');
  const nav = readView('views/partials/admin-nav.ejs');

  assert.match(dashboard, /class="card admin-card dashboard-single-card"/);
  assert.doesNotMatch(dashboard, /dashboard-hero-card|dashboard-checklist-card|dashboard-rsvp-card/);
  assert.match(dashboard, /<label for="dashboard-event-select" class="sr-only">Switch month<\/label>/);
  assert.match(dashboard, /<select id="dashboard-event-select" name="eventId" class="form-input dashboard-switch-select" data-auto-submit>/);
  assert.match(dashboard, /<noscript><button type="submit" class="btn-secondary btn-sm">Load<\/button><\/noscript>/);
  assert.match(dashboard, /formatShortEventDate\(item\.event_date\)/);
  assert.match(dashboard, /<% if \(recentResponses\.length > 0\) \{ %>/);
  assert.doesNotMatch(dashboard, /No replies yet/);
  assert.doesNotMatch(dashboard, /onclick\s*=|onsubmit\s*=|onchange\s*=/i);

  assert.match(nav, /href="\/admin\/roster" class="nav-link<%= active === 'roster' \? ' nav-active' : '' %>">Roster<\/a>/);
  assert.match(nav, /href="\/admin\/dashboard" class="nav-link<%= \(active === 'dashboard' \|\| active === 'participants'\) \? ' nav-active' : '' %>">Next Game<\/a>/);
  assert.doesNotMatch(nav, />Players<\/a>/);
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

test('admin nav and dashboard templates use no inline event handlers and wire the More menu by data attributes', () => {
  const nav = readView('views/partials/admin-nav.ejs');
  const dashboard = readView('views/admin/dashboard.ejs');

  for (const [relativePath, source] of [
    ['views/partials/admin-nav.ejs', nav],
    ['views/admin/dashboard.ejs', dashboard]
  ]) {
    assert.doesNotMatch(source, /\son[a-z]+\s*=/i, `${relativePath} has an inline handler`);
  }

  assert.match(nav, /data-nav-menu-toggle/);
  assert.match(nav, /aria-expanded="false"/);
  assert.match(nav, /aria-controls="admin-nav-more-menu"/);
  assert.match(nav, /id="admin-nav-more-menu"[^>]*data-nav-menu/);
  assert.ok(adminJsSource.includes('[data-nav-menu-toggle]'));
});

test('admin nav More menu opens and closes on toggle, outside click, and Escape with focus restored', () => {
  const insideTarget = fakeElement();
  const outsideTarget = fakeElement();
  const menu = fakeElement();
  menu.hidden = true;
  menu.contains = node => node === insideTarget;

  const toggle = fakeElement({ dataset: { navMenuToggle: '' } });
  toggle.setAttribute('aria-controls', 'admin-nav-more-menu');
  toggle.setAttribute('aria-expanded', 'false');
  const wrapper = {
    contains(node) {
      return node === toggle || node === menu || node === insideTarget;
    }
  };
  toggle.closest = selector => (selector === '.admin-nav-more' ? wrapper : null);

  const { documentListeners } = loadAdmin({
    bySelector: { '[data-nav-menu-toggle]': [toggle] },
    byId: { 'admin-nav-more-menu': menu }
  });

  // Toggle click opens the menu and updates aria-expanded.
  toggle.handlers.click();
  assert.equal(menu.hidden, false);
  assert.equal(toggle.attributes['aria-expanded'], 'true');

  // A second toggle click closes it again.
  toggle.handlers.click();
  assert.equal(menu.hidden, true);
  assert.equal(toggle.attributes['aria-expanded'], 'false');

  // Clicks inside the nav wrapper keep the menu open.
  toggle.handlers.click();
  documentListeners.click({ target: insideTarget });
  assert.equal(menu.hidden, false);

  // Clicks outside the nav wrapper close it.
  documentListeners.click({ target: outsideTarget });
  assert.equal(menu.hidden, true);
  assert.equal(toggle.attributes['aria-expanded'], 'false');

  // Escape closes the menu and returns focus to the toggle button.
  toggle.handlers.click();
  assert.equal(menu.hidden, false);
  documentListeners.keydown({ key: 'Escape' });
  assert.equal(menu.hidden, true);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.equal(toggle.focused, 1);

  // Other keys leave an open menu alone.
  toggle.handlers.click();
  documentListeners.keydown({ key: 'Tab' });
  assert.equal(menu.hidden, false);
});

function fakeParticipantMenu({ open = false, inside = [] } = {}) {
  const summary = fakeElement();
  const menu = fakeElement();
  menu.open = open;
  if (open) menu.attributes.open = '';
  menu.summary = summary;
  menu.removeAttribute = name => {
    delete menu.attributes[name];
    if (name === 'open') menu.open = false;
  };
  menu.hasAttribute = name => Object.prototype.hasOwnProperty.call(menu.attributes, name);
  menu.contains = node => inside.includes(node);
  menu.querySelector = selector => (selector === 'summary' ? summary : null);
  return menu;
}

test('participant action menus close on an outside click', () => {
  const insideTarget = fakeElement();
  const outsideTarget = fakeElement();
  const menu1 = fakeParticipantMenu({ open: true, inside: [insideTarget] });
  const menu2 = fakeParticipantMenu({ open: true });

  const { documentListeners } = loadAdmin({
    bySelector: {
      '.participant-actions-menu[open]': [menu1, menu2],
      '.participant-actions-menu': [menu1, menu2]
    }
  });

  // A click inside an open menu keeps that menu open.
  documentListeners.click({ target: insideTarget });
  assert.equal(menu1.open, true);
  assert.equal(menu2.open, false);

  // A click outside every open menu closes them all.
  menu2.open = true;
  menu2.attributes.open = '';
  documentListeners.click({ target: outsideTarget });
  assert.equal(menu1.open, false);
  assert.equal(menu2.open, false);
  assert.equal(menu1.hasAttribute('open'), false);
  assert.equal(menu2.hasAttribute('open'), false);
});

test('opening a second participant action menu closes the first', () => {
  const insideSecond = fakeElement();
  const menu1 = fakeParticipantMenu({ open: true });
  const menu2 = fakeParticipantMenu({ open: false, inside: [insideSecond] });

  const { documentListeners } = loadAdmin({
    bySelector: {
      '.participant-actions-menu[open]': [menu1, menu2],
      '.participant-actions-menu': [menu1, menu2]
    }
  });

  // Native <details> toggle for the second menu closes the first.
  menu2.open = true;
  menu2.attributes.open = '';
  assert.equal(typeof menu2.handlers.toggle, 'function');
  menu2.handlers.toggle();
  assert.equal(menu1.open, false);
  assert.equal(menu2.open, true);

  // The document click path (click on the second summary) does the same.
  menu1.open = true;
  menu1.attributes.open = '';
  documentListeners.click({ target: insideSecond });
  assert.equal(menu1.open, false);
  assert.equal(menu2.open, true);
});

test('Escape closes participant action menus and restores focus to the summary when focus was inside', () => {
  const focusedButton = fakeElement();
  const menu = fakeParticipantMenu({ open: true, inside: [focusedButton] });

  const { documentListeners } = loadAdmin({
    activeElement: focusedButton,
    bySelector: {
      '.participant-actions-menu[open]': [menu],
      '.participant-actions-menu': [menu]
    }
  });

  documentListeners.keydown({ key: 'Escape' });
  assert.equal(menu.open, false);
  assert.equal(menu.summary.focused, 1);
});

test('Escape closes participant action menus without moving focus when focus was outside or absent', () => {
  const outsideFocus = fakeElement();
  const menu = fakeParticipantMenu({ open: true });

  const outside = loadAdmin({
    activeElement: outsideFocus,
    bySelector: {
      '.participant-actions-menu[open]': [menu],
      '.participant-actions-menu': [menu]
    }
  });
  outside.documentListeners.keydown({ key: 'Escape' });
  assert.equal(menu.open, false);
  assert.equal(menu.summary.focused, 0);

  // Minimal fake VM safety: no activeElement and no menu.contains.
  const bareMenu = fakeParticipantMenu({ open: true });
  bareMenu.contains = undefined;
  const bare = loadAdmin({
    bySelector: {
      '.participant-actions-menu[open]': [bareMenu],
      '.participant-actions-menu': [bareMenu]
    }
  });
  bare.documentListeners.keydown({ key: 'Escape' });
  assert.equal(bareMenu.open, false);
  assert.equal(bareMenu.summary.focused, 0);
});

test('clicking Edit member closes its owning participant action menu', () => {
  const menu = fakeParticipantMenu({ open: true });
  const editButton = fakeElement();
  editButton.closest = selector => (selector === '.participant-actions-menu' ? menu : null);

  const orphanButton = fakeElement();
  orphanButton.closest = () => null;

  loadAdmin({
    bySelector: {
      '.edit-participant-btn': [editButton, orphanButton],
      '.participant-actions-menu': [menu],
      '.participant-actions-menu[open]': [menu]
    }
  });

  editButton.handlers.click();
  assert.equal(menu.open, false);
  assert.equal(menu.hasAttribute('open'), false);

  // A button outside any menu is a no-op rather than an error.
  orphanButton.handlers.click();
});

test('participants template is Event Attendees only and roster template hooks up add/edit labels', () => {
  const participants = readView('views/admin/participants.ejs');
  const roster = readView('views/admin/roster.ejs');

  assert.doesNotMatch(participants, /aria-label="More actions for/);
  assert.doesNotMatch(participants, /participant-actions-menu/);
  assert.equal((participants.match(/aria-label="Edit RSVP for <%= p\.name %> for <%= selectedEvent\.event_date %>"/g) || []).length, 1);
  assert.ok(participants.includes('>Edit RSVP for <%= selectedEvent.event_date %></button>'));
  assert.ok(participants.includes('for="participants-event-select"'));
  assert.ok(participants.includes('id="participants-event-select"'));
  assert.doesNotMatch(participants, /for="add-participant-email"/);
  assert.doesNotMatch(participants, /for="edit-email"/);
  assert.ok(participants.includes('for="response-status"'));
  assert.ok(participants.includes('for="response-comment"'));
  assert.ok(participants.includes('btn-secondary btn-sm participant-event-load'));
  assert.ok(participants.includes('class="participant-event-url"'));
  assert.doesNotMatch(participants, /\son[a-z]+\s*=/i);
  assert.ok(roster.includes('for="add-participant-email"'));
  assert.ok(roster.includes('id="add-participant-email"'));
  assert.ok(roster.includes('for="edit-email"'));
  assert.ok(roster.includes('id="edit-email"'));
  assert.ok(roster.includes('id="add-party-member-list"'));
  assert.ok(roster.includes('data-party-open="add"'));
  assert.ok(roster.includes('data-party-draft="add"'));
  assert.ok(roster.includes('data-party-save="add"'));
  assert.ok(roster.includes('data-party-cancel="add"'));
  assert.ok(roster.includes('id="edit-party-member-list"'));
  assert.ok(roster.includes('data-party-open="edit"'));
  assert.doesNotMatch(roster, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(roster, /Viewing RSVPs/);
  assert.doesNotMatch(roster, /preview\?participantId=/);
});

test('participants and roster table CSS wrap button rows, rebalance columns, and keep the email field usable', () => {
  assert.match(cssSource, /\.participant-rsvp-links \{\n[^}]*flex-wrap: wrap;\n[^}]*min-width: 0;/);
  assert.match(cssSource, /\.participant-actions \{\n[^}]*flex-wrap: wrap;[\s\S]*?min-width: 0;/);
  assert.match(cssSource, /\.participant-player-column \{ width: 30%; \}/);
  assert.match(cssSource, /\.participant-response-column \{ width: 28%; \}/);
  assert.match(cssSource, /\.participant-link-column \{ width: 22%; \}/);
  assert.match(cssSource, /\.participant-actions-column \{ width: 20%; \}/);
  assert.match(cssSource, /\.roster-table \{ table-layout: fixed; \}/);
  assert.match(cssSource, /\.roster-player-column \{ width: 26%; \}/);
  assert.match(cssSource, /\.roster-email-column \{ width: 31%; \}/);
  assert.match(cssSource, /\.roster-status-column \{ width: 11%; \}/);
  assert.match(cssSource, /\.roster-actions-column \{ width: 32%; \}/);
  assert.match(cssSource, /\.roster-actions \{\n[^}]*flex-wrap: wrap;/);
  assert.match(cssSource, /\.roster-table tbody tr:nth-child\(odd\) td \{ background: #ffffff; \}/);
  assert.match(cssSource, /\.roster-table tbody tr:nth-child\(even\) td \{ background: #f2f8fb; \}/);
  assert.match(cssSource, /\.roster-table td \{\n[^}]*border-bottom: 1px solid #bfd7e2;/);
  assert.match(cssSource, /\.roster-table thead th \{\n\s*border-bottom: 2px solid #a9c7d6;/);
  assert.match(cssSource, /\.roster-table tbody tr\.row-active td:first-child \{ border-left-color: #0096c7; \}/);
  assert.match(cssSource, /\.roster-table tbody tr\.row-inactive td:first-child \{ border-left-color: #94a3b8; \}/);
  assert.match(cssSource, /\.roster-table tbody tr\.row-inactive td \{ opacity: 0\.62; \}/);
  assert.match(cssSource, /\.participants-table tbody tr:nth-child\(even\) td \{ background: #f2f8fb; \}/);
  assert.equal((cssSource.match(/\.participants-table-wrap \{ overflow: visible; \}/g) || []).length, 1);
  assert.doesNotMatch(cssSource, /max-width: 1180px\) and \(min-width: 901px\)/);
  assert.match(cssSource, /#add-member \.participants-add-email \{\n\s*flex: 1 1 240px;\n\s*min-width: 220px;/);
});
