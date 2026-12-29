'use strict';

function normalizeAddress(value) {
  const normalized = (value || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n');

  return normalized || '';
}

function buildMapQuery(address) {
  return normalizeAddress(address).replace(/\n+/g, ', ');
}

function buildMapEmbedUrl(address) {
  const query = buildMapQuery(address);
  return query
    ? `https://www.google.com/maps?output=embed&q=${encodeURIComponent(query)}&z=14`
    : '';
}

function buildMapLinkUrl(address) {
  const query = buildMapQuery(address);
  return query
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`
    : '';
}

function updateSavedLocationPreview(select) {
  const preview = select.form.querySelector('[data-location-preview]');
  if (!preview) return;

  const option = select.options[select.selectedIndex];
  const hasSelection = Boolean(select.value && option);
  const nameEl = preview.querySelector('[data-location-preview-name]');
  const addressEl = preview.querySelector('[data-location-preview-address]');
  const linkEl = preview.querySelector('[data-location-preview-link]');
  const photoWrap = preview.querySelector('[data-location-preview-photo-wrap]');
  const photoEl = preview.querySelector('[data-location-preview-photo]');
  const mapEl = preview.querySelector('[data-location-preview-map]');

  preview.hidden = !hasSelection;
  if (!hasSelection) return;

  const { name, address, photo, mapEmbed, mapLink } = option.dataset;
  nameEl.textContent = name || '';
  addressEl.textContent = address || '';

  if (mapLink) {
    linkEl.href = mapLink;
    linkEl.hidden = false;
  } else {
    linkEl.hidden = true;
  }

  if (photo) {
    photoEl.src = photo;
    photoWrap.hidden = false;
  } else {
    photoEl.removeAttribute('src');
    photoWrap.hidden = true;
  }

  if (mapEmbed) {
    mapEl.src = mapEmbed;
    mapEl.hidden = false;
  } else {
    mapEl.removeAttribute('src');
    mapEl.hidden = true;
  }
}

function updateAddressPreview(input) {
  const preview = input.form.querySelector('[data-address-preview]');
  if (!preview) return;

  const address = normalizeAddress(input.value);
  const textEl = preview.querySelector('[data-address-preview-text]');
  const linkEl = preview.querySelector('[data-address-preview-link]');
  const mapEl = preview.querySelector('[data-address-preview-map]');

  if (!address) {
    preview.hidden = true;
    mapEl.removeAttribute('src');
    linkEl.hidden = true;
    return;
  }

  const mapLink = buildMapLinkUrl(address);
  const mapEmbed = buildMapEmbedUrl(address);

  textEl.textContent = address;
  linkEl.href = mapLink;
  linkEl.hidden = !mapLink;
  mapEl.src = mapEmbed;
  preview.hidden = false;
}

function revealLocationCreateForm(button) {
  const formCardId = button.getAttribute('aria-controls');
  if (!formCardId) return;

  const formCard = document.getElementById(formCardId);
  if (!formCard) return;

  formCard.hidden = false;
  button.setAttribute('aria-expanded', 'true');

  formCard.scrollIntoView({
    behavior: 'smooth',
    block: 'start'
  });

  const nameInput = formCard.querySelector('[data-location-create-name]');
  if (nameInput) {
    nameInput.focus();
  }
}

function dismissFlashMessage(flash) {
  if (!flash || flash.classList.contains('flash-msg-hiding')) return;

  flash.classList.add('flash-msg-hiding');
  window.setTimeout(() => {
    flash.remove();
  }, 400);
}

function setNotificationEditorOpen(button, isOpen) {
  const editorId = button.getAttribute('aria-controls');
  const editor = editorId ? document.getElementById(editorId) : null;
  const card = button.closest('.notification-card');
  if (!editor || !card) return;

  editor.hidden = !isOpen;
  button.setAttribute('aria-expanded', String(isOpen));
  button.textContent = isOpen ? 'Close' : 'Edit';
  card.classList.toggle('notification-card-editing', isOpen);
}

document.querySelectorAll('form[data-confirm]').forEach(form => {
  form.addEventListener('submit', event => {
    if (!window.confirm(form.dataset.confirm)) event.preventDefault();
  });
});

// Confirmations for standalone submit buttons/inputs that post a surrounding
// form via formaction (e.g. Delete Location inside the update-location form).
document.querySelectorAll('button[data-confirm], input[data-confirm]').forEach(control => {
  control.addEventListener('click', event => {
    if (!window.confirm(control.dataset.confirm)) event.preventDefault();
  });
});

// Auto-submitting selects (e.g. the dashboard month switcher). The form
// carries a <noscript> Load button for JS-disabled browsers.
document.querySelectorAll('select[data-auto-submit]').forEach(select => {
  select.addEventListener('change', () => {
    if (select.form) select.form.requestSubmit ? select.form.requestSubmit() : select.form.submit();
  });
});

// Admin "More" dropdown menu in the top navigation.
function getNavMenuForToggle(toggle) {
  if (!toggle || typeof toggle.getAttribute !== 'function') return null;
  const menuId = toggle.getAttribute('aria-controls');
  return menuId ? document.getElementById(menuId) : null;
}

function setNavMenuOpen(toggle, menu, isOpen) {
  if (!menu) return;
  menu.hidden = !isOpen;
  if (toggle && typeof toggle.setAttribute === 'function') {
    toggle.setAttribute('aria-expanded', String(isOpen));
  }
}

document.querySelectorAll('[data-nav-menu-toggle]').forEach(toggle => {
  toggle.addEventListener('click', () => {
    const menu = getNavMenuForToggle(toggle);
    if (!menu) return;
    setNavMenuOpen(toggle, menu, Boolean(menu.hidden));
  });
});

// Manage Roster row action menus: close any open menu that does not contain
// the click target (covers outside clicks and opening a second row's menu).
// Accepts either a click target element, an options object
// ({ target, restoreFocus }), or (target, { restoreFocus }). With
// restoreFocus (Escape), focus returns to the closed menu's <summary> when
// focus was inside that menu. Safe for minimal fakes where
// document.activeElement may be undefined or menu.contains may be missing.
function closeOpenParticipantActionMenus(targetOrOptions, maybeOptions) {
  let target = null;
  let restoreFocus = false;

  if (targetOrOptions && typeof targetOrOptions === 'object'
    && ('restoreFocus' in targetOrOptions || 'target' in targetOrOptions)) {
    target = targetOrOptions.target || null;
    restoreFocus = Boolean(targetOrOptions.restoreFocus);
  } else if (targetOrOptions) {
    target = targetOrOptions;
  }
  if (maybeOptions && typeof maybeOptions === 'object') {
    if ('target' in maybeOptions) target = maybeOptions.target || target;
    if ('restoreFocus' in maybeOptions) restoreFocus = Boolean(maybeOptions.restoreFocus);
  }

  if (typeof document.querySelectorAll !== 'function') return;

  const activeElement = typeof document !== 'undefined' ? document.activeElement : undefined;

  document.querySelectorAll('.participant-actions-menu[open]').forEach(menu => {
    if (!menu) return;
    const containsTarget = Boolean(target && typeof menu.contains === 'function' && menu.contains(target));
    const containsFocus = Boolean(restoreFocus && activeElement
      && typeof menu.contains === 'function' && menu.contains(activeElement));

    if (containsTarget) return;

    if (typeof menu.removeAttribute === 'function') {
      menu.removeAttribute('open');
    } else {
      menu.open = false;
    }

    if (containsFocus && typeof menu.querySelector === 'function') {
      const summary = menu.querySelector('summary');
      if (summary && typeof summary.focus === 'function') {
        summary.focus();
      }
    }
  });
}

// Opening one row's menu closes the others (native <details> does not), and
// Edit member closes its owning menu so the popover is not left open behind
// the edit modal.
if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('.participant-actions-menu').forEach(menu => {
    if (!menu || typeof menu.addEventListener !== 'function') return;
    menu.addEventListener('toggle', () => {
      const isOpen = menu.open === true
        || (typeof menu.hasAttribute === 'function' && menu.hasAttribute('open'));
      if (!isOpen) return;
      document.querySelectorAll('.participant-actions-menu[open]').forEach(other => {
        if (!other || other === menu) return;
        if (typeof other.removeAttribute === 'function') {
          other.removeAttribute('open');
        } else {
          other.open = false;
        }
      });
    });
  });

  document.querySelectorAll('.edit-participant-btn').forEach(button => {
    if (!button || typeof button.addEventListener !== 'function') return;
    button.addEventListener('click', () => {
      const menu = typeof button.closest === 'function'
        ? button.closest('.participant-actions-menu')
        : null;
      if (!menu) return;
      if (typeof menu.removeAttribute === 'function') {
        menu.removeAttribute('open');
      } else {
        menu.open = false;
      }
    });
  });
}

if (typeof document.addEventListener === 'function') {
  document.addEventListener('click', event => {
    const target = event && event.target;
    if (!target) return;

    document.querySelectorAll('[data-nav-menu-toggle]').forEach(toggle => {
      const menu = getNavMenuForToggle(toggle);
      if (!menu || menu.hidden) return;

      const wrapper = typeof toggle.closest === 'function'
        ? toggle.closest('.admin-nav-more')
        : null;
      let insideWrapper = false;
      if (wrapper && typeof wrapper.contains === 'function') {
        insideWrapper = wrapper.contains(target);
      } else if (menu && typeof menu.contains === 'function') {
        insideWrapper = menu.contains(target) || target === toggle;
      } else {
        insideWrapper = target === toggle;
      }

      if (!insideWrapper) {
        setNavMenuOpen(toggle, menu, false);
      }
    });

    closeOpenParticipantActionMenus(target);
  });
}

// Dashboard "+ New Event" / Cancel toggle for the create-event form.
const dashboardFormToggleOpeners = {};

function toggleForm(id, opener) {
  const el = document.getElementById(id);
  if (!el || !el.style) return;

  const willOpen = el.style.display === 'none';
  if (willOpen) {
    if (opener) dashboardFormToggleOpeners[id] = opener;
    el.style.display = 'block';
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  } else {
    el.style.display = 'none';
    const storedOpener = dashboardFormToggleOpeners[id];
    const closedFromInside = opener && el.contains && el.contains(opener);
    if (closedFromInside && storedOpener && typeof storedOpener.focus === 'function') {
      storedOpener.focus();
    }
  }

  document.querySelectorAll('[data-form-toggle]').forEach(toggle => {
    if (toggle.dataset.formToggle === id && typeof toggle.setAttribute === 'function') {
      toggle.setAttribute('aria-expanded', String(willOpen));
    }
  });
}

document.querySelectorAll('[data-form-toggle]').forEach(button => {
  button.addEventListener('click', () => {
    const targetId = button.dataset.formToggle
      || (typeof button.getAttribute === 'function' ? button.getAttribute('aria-controls') : null);
    toggleForm(targetId, button);
  });
});

// Scheduled-event create modal (Events page). Backdrop clicks close only when
// the overlay itself is the click target, so clicks inside the box never close it.
let scheduledCreateOpener = null;

function syncScheduledCreateBodyState() {
  if (!document.body || !document.body.classList) return;

  const anyOpen = Array.from(document.querySelectorAll('.scheduled-create-modal'))
    .some(modal => modal.style.display !== 'none');

  document.body.classList.toggle('modal-open', anyOpen);
}

function clearCreateDateParam() {
  if (!window.location || !window.history || typeof window.history.replaceState !== 'function') return;

  const url = new URL(window.location.href);
  if (!url.searchParams.has('createDate')) return;

  url.searchParams.delete('createDate');
  const query = url.searchParams.toString();
  const nextUrl = `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
  window.history.replaceState({}, '', nextUrl);
}

function openScheduledCreateModal(dateKey, opener) {
  const modal = document.getElementById(`create-modal-${dateKey}`);
  if (!modal) return;

  if (opener) scheduledCreateOpener = opener;

  document.querySelectorAll('.scheduled-create-modal').forEach(entry => {
    entry.style.display = 'none';
  });

  modal.style.display = 'flex';
  syncScheduledCreateBodyState();

  const focusTarget = typeof modal.querySelector === 'function'
    ? modal.querySelector('[data-scheduled-create-focus]')
    : null;
  if (focusTarget && typeof focusTarget.focus === 'function') {
    focusTarget.focus();
  }
}

function closeScheduledCreateModal(dateKey, event) {
  const modal = document.getElementById(`create-modal-${dateKey}`);
  if (!modal) return;

  if (!event || event.target === modal) {
    modal.style.display = 'none';
    syncScheduledCreateBodyState();
    clearCreateDateParam();
    if (scheduledCreateOpener && typeof scheduledCreateOpener.focus === 'function') {
      scheduledCreateOpener.focus();
    }
    scheduledCreateOpener = null;
  }
}

document.querySelectorAll('[data-scheduled-create-open]').forEach(button => {
  button.addEventListener('click', () => {
    openScheduledCreateModal(button.dataset.scheduledCreateOpen, button);
  });
});

document.querySelectorAll('[data-scheduled-create-close]').forEach(button => {
  button.addEventListener('click', () => {
    closeScheduledCreateModal(button.dataset.scheduledCreateClose);
  });
});

document.querySelectorAll('[data-scheduled-create-modal]').forEach(modal => {
  modal.addEventListener('click', event => {
    closeScheduledCreateModal(modal.dataset.scheduledCreateModal, event);
  });
});

if (typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', event => {
    if (!event || event.key !== 'Escape') return;

    const openModal = Array.from(document.querySelectorAll('.scheduled-create-modal'))
      .find(modal => modal.style.display !== 'none');

    if (openModal) {
      openModal.style.display = 'none';
      syncScheduledCreateBodyState();
      clearCreateDateParam();
      if (scheduledCreateOpener && typeof scheduledCreateOpener.focus === 'function') {
        scheduledCreateOpener.focus();
      }
      scheduledCreateOpener = null;
    }

    document.querySelectorAll('[data-nav-menu-toggle]').forEach(toggle => {
      const menu = getNavMenuForToggle(toggle);
      if (!menu || menu.hidden) return;
      setNavMenuOpen(toggle, menu, false);
      if (typeof toggle.focus === 'function') {
        toggle.focus();
      }
    });

    closeOpenParticipantActionMenus({ restoreFocus: true });
  });
}

syncScheduledCreateBodyState();

const initiallyOpenScheduledModal = Array.from(document.querySelectorAll('.scheduled-create-modal'))
  .find(modal => modal.style.display !== 'none');

if (initiallyOpenScheduledModal && typeof initiallyOpenScheduledModal.querySelector === 'function') {
  const focusTarget = initiallyOpenScheduledModal.querySelector('[data-scheduled-create-focus]');
  if (focusTarget && typeof focusTarget.focus === 'function') {
    focusTarget.focus();
  }
}

// Participant edit/response modals: prefer the page's own close helpers when
// present (they also reset page-specific state); otherwise hide by id.
function closeAdminModal(modalId) {
  if (modalId === 'edit-modal' && typeof window.closeEditModal === 'function') {
    window.closeEditModal();
    return;
  }
  if (modalId === 'response-modal' && typeof window.closeResponseModal === 'function') {
    window.closeResponseModal();
    return;
  }

  const modal = document.getElementById(modalId);
  if (modal && modal.style) modal.style.display = 'none';
}

document.querySelectorAll('[data-close-modal]').forEach(button => {
  button.addEventListener('click', () => {
    closeAdminModal(button.dataset.closeModal);
  });
});

document.querySelectorAll('[data-modal-backdrop]').forEach(overlay => {
  overlay.addEventListener('click', event => {
    if (event.target === overlay) {
      closeAdminModal(overlay.dataset.modalBackdrop);
    }
  });
});

// Stats table sorting (moved from the inline script formerly in stats.ejs).
function sortTable(col, dir) {
  const tbody = document.querySelector('#stats-table tbody');
  if (!tbody) return;

  const rows = Array.from(tbody.querySelectorAll('tr'));
  rows.sort((a, b) => {
    if (col === 'name') {
      const aName = (a.dataset && a.dataset.name) || '';
      const bName = (b.dataset && b.dataset.name) || '';
      return dir === 'asc'
        ? aName.localeCompare(bName)
        : bName.localeCompare(aName);
    }
    const key = col === 'attendance' ? 'attendance' : 'changes';
    const aValue = parseFloat(a.dataset ? a.dataset[key] : '');
    const bValue = parseFloat(b.dataset ? b.dataset[key] : '');
    const aSortValue = Number.isNaN(aValue) ? 0 : aValue;
    const bSortValue = Number.isNaN(bValue) ? 0 : bValue;
    return dir === 'desc' ? bSortValue - aSortValue : aSortValue - bSortValue;
  });
  rows.forEach(row => tbody.appendChild(row));
}

document.querySelectorAll('[data-sort-col]').forEach(button => {
  button.addEventListener('click', () => {
    sortTable(button.dataset.sortCol, button.dataset.sortDir || 'asc');
  });
});

// Copy-to-clipboard for RSVP links
document.querySelectorAll('.btn-copy').forEach(btn => {
  btn.addEventListener('click', async () => {
    const text = btn.dataset.copy;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = 'Copy';
        btn.classList.remove('copied');
      }, 2000);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = 'Copy';
        btn.classList.remove('copied');
      }, 2000);
    }
  });
});

document.querySelectorAll('[data-location-select]').forEach(select => {
  updateSavedLocationPreview(select);
  select.addEventListener('change', () => updateSavedLocationPreview(select));
});

document.querySelectorAll('[data-location-address-input]').forEach(input => {
  updateAddressPreview(input);
  input.addEventListener('input', () => updateAddressPreview(input));
});

document.querySelectorAll('[data-location-form-toggle]').forEach(button => {
  const formCardId = button.getAttribute('aria-controls');
  const formCard = formCardId ? document.getElementById(formCardId) : null;

  if (!formCard) return;

  button.setAttribute('aria-expanded', String(!formCard.hidden));
  button.addEventListener('click', () => revealLocationCreateForm(button));
});

const notificationEditButtons = [...document.querySelectorAll('[data-notification-edit-toggle]')];
notificationEditButtons.forEach(button => {
  button.addEventListener('click', () => {
    const shouldOpen = button.getAttribute('aria-expanded') !== 'true';
    notificationEditButtons.forEach(otherButton => {
      setNotificationEditorOpen(otherButton, shouldOpen && otherButton === button);
    });
  });
});

if (window.location.hash.startsWith('#notification-')) {
  const selectedNotification = document.getElementById(window.location.hash.slice(1));
  const selectedButton = selectedNotification
    ? selectedNotification.querySelector('[data-notification-edit-toggle]')
    : null;
  if (selectedButton) {
    setNotificationEditorOpen(selectedButton, true);
  }
}

document.querySelectorAll('[data-bulk-schedule-select]').forEach(button => {
  button.addEventListener('click', () => {
    const form = typeof button.closest === 'function'
      ? button.closest('.bulk-schedule-form')
      : null;
    if (!form || typeof form.querySelectorAll !== 'function') return;

    const shouldCheck = button.dataset && button.dataset.bulkScheduleSelect === 'all';
    form.querySelectorAll('input[name="event_dates"]').forEach(input => {
      if (!input.disabled) {
        input.checked = shouldCheck;
      }
    });
  });
});

document.querySelectorAll('.flash-msg').forEach(flash => {
  window.setTimeout(() => dismissFlashMessage(flash), 15000);
});
