'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  isAdminAuthenticated,
  isDevAuthBypassEnabled,
  requireAdmin
} = require('../middleware/auth');

function setEnvValue(key, value) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function withEnv(overrides, fn) {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalDevBypassAuth = process.env.DEV_BYPASS_AUTH;
  try {
    if (Object.hasOwn(overrides, 'NODE_ENV')) {
      setEnvValue('NODE_ENV', overrides.NODE_ENV);
    }
    if (Object.hasOwn(overrides, 'DEV_BYPASS_AUTH')) {
      setEnvValue('DEV_BYPASS_AUTH', overrides.DEV_BYPASS_AUTH);
    }
    return fn();
  } finally {
    setEnvValue('NODE_ENV', originalNodeEnv);
    setEnvValue('DEV_BYPASS_AUTH', originalDevBypassAuth);
  }
}

function mockRes() {
  return {
    redirectedTo: null,
    redirect(url) {
      this.redirectedTo = url;
    }
  };
}

function assertRequiresAuth() {
  const req = { session: {} };
  const res = mockRes();
  let nextCalled = false;

  assert.equal(isDevAuthBypassEnabled(), false);
  assert.equal(isAdminAuthenticated(req), false);

  requireAdmin(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.redirectedTo, '/admin');
}

test('DEV_BYPASS_AUTH=true with NODE_ENV=production still requires auth', () => {
  withEnv({ NODE_ENV: 'production', DEV_BYPASS_AUTH: 'true' }, assertRequiresAuth);
});

test('DEV_BYPASS_AUTH=true with NODE_ENV=test still requires auth', () => {
  withEnv({ NODE_ENV: 'test', DEV_BYPASS_AUTH: 'true' }, assertRequiresAuth);
});

test('DEV_BYPASS_AUTH=true with NODE_ENV unset still requires auth', () => {
  withEnv({ NODE_ENV: undefined, DEV_BYPASS_AUTH: 'true' }, assertRequiresAuth);
});

test('DEV_BYPASS_AUTH unset with NODE_ENV=development still requires auth', () => {
  withEnv({ NODE_ENV: 'development', DEV_BYPASS_AUTH: undefined }, assertRequiresAuth);
});

test('DEV_BYPASS_AUTH=false with NODE_ENV=development still requires auth', () => {
  withEnv({ NODE_ENV: 'development', DEV_BYPASS_AUTH: 'false' }, assertRequiresAuth);
});

test('DEV_BYPASS_AUTH=true with NODE_ENV=development bypasses auth', () => {
  withEnv({ NODE_ENV: 'development', DEV_BYPASS_AUTH: 'true' }, () => {
    const req = { session: {} };
    const res = mockRes();
    let nextCalled = false;

    assert.equal(isDevAuthBypassEnabled(), true);
    assert.equal(isAdminAuthenticated(req), true);

    requireAdmin(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.redirectedTo, null);
  });
});
