'use strict';

const crypto = require('crypto');

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

function generateCsrfToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function csrfMiddleware(req, res, next) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = generateCsrfToken();
  }
  res.locals._csrf = req.session.csrfToken;
  next();
}

function getSubmittedCsrfToken(req) {
  return (req.body && req.body._csrf) || (req.headers && req.headers['x-csrf-token']);
}

function hasValidCsrfToken(req) {
  if (SAFE_METHODS.includes(req.method)) {
    return true;
  }
  const submitted = getSubmittedCsrfToken(req);
  return Boolean(submitted && req.session && submitted === req.session.csrfToken);
}

function sendCsrfForbidden(req, res) {
  if (req.xhr) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
  }
  return res.status(403).send(
    '<h1 style="font-family:sans-serif;padding:2rem">Invalid or missing CSRF token. Refresh the page and try again.</h1>'
  );
}

function validateCsrfToken(req, res, next) {
  if (SAFE_METHODS.includes(req.method)) {
    return next();
  }
  if (!hasValidCsrfToken(req)) {
    return sendCsrfForbidden(req, res);
  }
  next();
}

function isMultipartFormData(req) {
  const contentType = req.headers && req.headers['content-type'];
  return typeof contentType === 'string'
    && contentType.toLowerCase().includes('multipart/form-data');
}

function getPathname(req) {
  const rawUrl = req.originalUrl || req.url || '';
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return String(rawUrl).split('?')[0];
  }
}

// Only the venue create/update routes submit multipart bodies. For those
// POSTs req.body is not available until multer has parsed the request, so
// server-level validation is deferred and re-run after multer in
// routes/admin.js. Every other route keeps strict pre-parse validation.
function shouldDeferCsrfValidation(req) {
  if (req.method !== 'POST' || !isMultipartFormData(req)) {
    return false;
  }

  const pathname = getPathname(req);
  const normalized = pathname.length > 1 && pathname.endsWith('/')
    ? pathname.slice(0, -1)
    : pathname;

  return normalized === '/admin/locations'
    || /^\/admin\/locations\/[^/]+\/update$/.test(normalized);
}

function validateCsrfTokenUnlessDeferred(req, res, next) {
  if (shouldDeferCsrfValidation(req)) {
    return next();
  }
  return validateCsrfToken(req, res, next);
}

module.exports = {
  csrfMiddleware,
  generateCsrfToken,
  getSubmittedCsrfToken,
  hasValidCsrfToken,
  isMultipartFormData,
  sendCsrfForbidden,
  shouldDeferCsrfValidation,
  validateCsrfToken,
  validateCsrfTokenUnlessDeferred
};
