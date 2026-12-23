const crypto = require('crypto');

// Bunny.net "Token Authentication" (basic, SHA256) for private documents.
//
// Only files under /documents/ (insurance, certifications, qualifications) are
// private. /images/ (profile photos) and /legal-documents/ stay public, so they
// are never signed. DB values stay UNSIGNED — links are signed per response, are
// short-lived, and are only put into AUTHENTICATED responses (the expert's own
// profile, or an admin). Never add this to a public endpoint.
//
// Bunny algorithm: token = base64url( sha256_raw( securityKey + path + expires ) )
// where `path` is the URL path (no host, no query) and `expires` is a unix time.
// Docs: https://docs.bunny.net/docs/cdn-token-authentication-basic
//
// Until BUNNY_TOKEN_KEY is set this is a NO-OP (URLs returned unchanged), so the
// code can be deployed BEFORE token auth is switched on in the Bunny dashboard.

const PRIVATE_SEGMENT = '/documents/';
const TTL_SECONDS = 10 * 60; // 10 minutes — links are regenerated on every page load, so this is invisible to users

function signDocumentUrl(url, ttlSeconds = TTL_SECONDS) {
  const key = process.env.BUNNY_TOKEN_KEY;
  const cdnBase = process.env.BUNNY_CDN_BASE_URL;
  if (!url || !key || !cdnBase || !url.startsWith(`${cdnBase}/`)) return url;

  const parsed = new URL(url);
  if (!parsed.pathname.includes(PRIVATE_SEGMENT)) return url;

  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const token = crypto
    .createHash('sha256')
    .update(key + parsed.pathname + expires)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');

  return `${parsed.origin}${parsed.pathname}?token=${token}&expires=${expires}`;
}

// Signs document_url on a qualification / certification / insurance row (or null).
function signDocRecord(rec) {
  if (rec && rec.document_url) rec.document_url = signDocumentUrl(rec.document_url);
  return rec;
}

// Signs every document on an expert object that carries the relations.
function signExpertDocuments(expert) {
  if (!expert) return expert;
  (expert.qualifications || []).forEach(signDocRecord);
  (expert.certifications || []).forEach(signDocRecord);
  signDocRecord(expert.insurance);
  return expert;
}

module.exports = { signDocumentUrl, signDocRecord, signExpertDocuments };
