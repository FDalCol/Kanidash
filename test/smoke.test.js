#!/usr/bin/env node
/*
 * smoke.test.js — Shenasa smoke tests (no framework).
 *
 * Full DOM tests run under jsdom when it is installed (npm install).
 * The production app itself is real-only (no mock backend); tests inject a
 * fake API and an authenticated session purely for testing purposes.
 *
 * Without jsdom (e.g. offline installs) the pure-logic tests still run and
 * the DOM suite is reported as SKIPPED, so `npm run check` stays useful.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const HOST_SCRIPTS = require('./host-script-variants.js');
const JS_FILES = ['config.js', 'i18n.js', 'store.js', 'validation.js', 'hostscript.js', 'qrcode.js',
  'api.js', 'ui.js', 'auth.js', 'pages.js', 'app.js'];

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ok    ${name}`); })
    .catch((err) => {
      failed++;
      failures.push({ name, err });
      console.error(`  FAIL  ${name}\n        ${err && err.message ? err.message : err}`);
    });
}
function skip(name, reason) {
  skipped++;
  console.log(`  skip  ${name} (${reason})`);
}
function assert(cond, msg) { if (!cond) throw new Error('assertion failed: ' + msg); }
function assertEq(a, b, msg) {
  if (a !== b) throw new Error(`assertion failed: ${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}
function assertIncludes(haystack, needle, msg) {
  if (String(haystack).indexOf(needle) < 0) {
    throw new Error(`assertion failed: ${msg} (${JSON.stringify(needle)} not found)`);
  }
}
function assertNotIncludes(haystack, needle, msg) {
  if (String(haystack).indexOf(needle) >= 0) {
    throw new Error(`assertion failed: ${msg} (${JSON.stringify(needle)} unexpectedly present)`);
  }
}
function readFile(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Evaluate the browser scripts inside a minimal window-like context.
function loadModules(extraWindow) {
  const win = Object.assign({
    console,
    setTimeout,
    clearTimeout,
    Promise,
    location: { search: '', hash: '', pathname: '/', href: 'http://localhost/' },
    // Standard window globals real browsers always provide.
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    sessionStorage: memoryStorage(),
    localStorage: memoryStorage(),
    addEventListener() {},
    removeEventListener() {},
    // Minimal document stub: app.js defers boot to DOMContentLoaded, which
    // never fires in this harness, so no DOM is touched during module load.
    document: {
      readyState: 'loading',
      addEventListener() {},
      removeEventListener() {},
      getElementById() { return null; },
      documentElement: { setAttribute() {} }
    }
  }, extraWindow || {});
  const context = vm.createContext(win);
  for (const f of JS_FILES) vm.runInContext(readFile(path.join('js', f)), context, { filename: f });
  return win;
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear()
  };
}

async function main() {
  console.log('smoke tests\n===========');

  // ------------------------------------------------------------------
  // Pure-logic tests (no DOM required)
  // ------------------------------------------------------------------
  const env = loadModules();

  await test('config: defaults present and public (no secrets)', () => {
    assertEq(env.SHENASA_CONFIG.apiUrl, 'https://idm.example.com/v1', 'default apiUrl');
    assertEq(env.SHENASA_CONFIG.oidcClientId, 'shenasa_admin_ui', 'default clientId');
    assert(/^(light|dark|auto)$/.test(env.SHENASA_CONFIG.theme), 'theme enum');
    assertNotIncludes(JSON.stringify(env.SHENASA_CONFIG), 'secret', 'no secret keys');
    assertNotIncludes(JSON.stringify(env.SHENASA_CONFIG), 'password', 'no passwords');
  });

  await test('config: URL overrides only allowed keys', () => {
    const merged = env.ShenaConfig.resolve({}, '?apiUrl=https://idm.test/v1&theme=dark&evil=%22%3Ebad');
    assertEq(merged.apiUrl, 'https://idm.test/v1', 'apiUrl override');
    assertEq(merged.theme, 'dark', 'theme override');
    assert(!('evil' in merged), 'unknown keys rejected');
    const badTheme = env.ShenaConfig.resolve({}, '?theme=gothic');
    assertEq(badTheme.theme, 'light', 'invalid theme rejected');
  });

  await test('config: OAuth base strips trailing /v1 (origin root)', () => {
    assertEq(env.ShenaConfig.oauthBaseOf('https://idm.test/v1'), 'https://idm.test', 'strip /v1');
    assertEq(env.ShenaConfig.oauthBaseOf('https://idm.test/v1/'), 'https://idm.test', 'strip /v1/');
    assertEq(env.ShenaConfig.oauthBaseOf('https://idm.test'), 'https://idm.test', 'leave bare origin');
  });

  await test('validation: create-user rules', () => {
    const bad = env.Validation.personForm({ name: 'BAD NAME!', displayname: '', mail: 'not-an-email', validFrom: 'nope' });
    assert(!bad.ok, 'invalid form rejected');
    assert(bad.errors.name, 'username error reported');
    assert(bad.errors.displayname, 'displayname error reported');
    assert(bad.errors.mail, 'email error reported');
    assert(bad.errors.validFrom, 'date error reported');
    const good = env.Validation.personForm({
      name: 'alice_d-1', displayname: 'Alice', mail: 'alice@example.test', validFrom: '2026-01-01', expire: '2027-01-01'
    });
    assert(good.ok, 'valid form accepted: ' + JSON.stringify(good.errors));
    assert(env.Validation.inviteDays('7').ok, 'valid day count accepted');
    assert(!env.Validation.inviteDays('900').ok, 'days out of range rejected');
    assert(!('inviteForm' in env.Validation), 'invitation form removed (Kanidm has no invitations API)');
  });

  await test('validation: usernames follow the server INAME_RE — dots allowed', () => {
    // Server rule (v1.10.5 value.rs): ^[a-z][a-z0-9-_\.]{0,63}$ + reserved
    // names {"root","dn=token"} — a previous client regex wrongly banned dots.
    assert(env.Validation.username('m.mirzamohammadi').ok, 'dotted username accepted (firstname.lastname)');
    assert(env.Validation.username('alice.smith_1-x').ok, 'mixed separators accepted');
    assert(env.Validation.username('a').ok, 'single letter accepted');
    assert(!env.Validation.username('1alice').ok, 'must start with a letter');
    assert(!env.Validation.username('-alice').ok, 'leading hyphen rejected');
    assert(!env.Validation.username('.alice').ok, 'leading dot rejected');
    assert(!env.Validation.username('_alice').ok, 'leading underscore rejected');
    assert(!env.Validation.username('Alice').ok, 'uppercase rejected (server lowercases)');
    assert(!env.Validation.username('root').ok, 'reserved name rejected');
    assert(!env.Validation.username('m.m ir').ok, 'spaces rejected');
    const g = env.Validation.groupForm({ name: 'team.one', description: 'ok' });
    assert(g.ok, 'dotted group name accepted');
    const tooLong = env.Validation.groupForm({ name: 'team', description: 'x'.repeat(300) });
    assert(!tooLong.ok && tooLong.errors.description, 'description length capped');
  });

  await test('RBAC: role mapping and gating helpers', () => {
    const roles = env.Store.rolesFromGroups(['idm_admins@idm.example.test', 'staff@idm.example.test']);
    assert(roles.indexOf('idm_admins') >= 0, 'SPN domain stripped');
    assert(roles.indexOf('staff') >= 0, 'non-role group kept');
    env.Store.user = { roles: ['idm_people_admins'] };
    assert(env.Store.canManagePeople(), 'people admin manages people');
    assert(!env.Store.canManageGroups(), 'people admin cannot manage groups');
    assert(env.Store.canReadPii(), 'people admin reads PII');
    assert(env.Store.canResetAnyPassword(), 'people admin resets passwords');
    env.Store.user = { roles: ['idm_service_desk'] };
    assert(env.Store.canImpersonate(), 'service desk can impersonate');
    assert(!env.Store.canManagePeople(), 'service desk cannot manage people');
    // idm_admins receives NO builtin people ACPs (dl14/access.rs): it can
    // change MEMBERSHIP of the built-in idm_* role groups only.
    env.Store.user = { roles: ['idm_admins'] };
    assert(!env.Store.canManagePeople(), 'idm_admins cannot manage persons (needs idm_people_admins)');
    assert(!env.Store.canManageGroups(), 'idm_admins cannot create/edit ordinary groups');
    assert(env.Store.canEditGroupMembers(), 'idm_admins edits members of the role groups it entry-manages');
    assert(!env.Store.canRecycleBin(), 'idm_admins cannot see the recycle bin');
    env.Store.user = { roles: ['idm_recycle_bin_admins'] };
    assert(env.Store.canRecycleBin(), 'recycle bin role grants recycle bin');
    env.Store.user = { roles: [] };
    assert(!env.Store.canManagePeople(), 'no roles: nothing allowed');
    assert(!env.Store.canSelfEditMail(), 'no roles: no self mail edit');
    env.Store.user = null;
  });

  await test('XSS: esc() neutralises markup', () => {
    const out = env.Ui.esc('<img src=x onerror=alert(1)>"');
    assertNotIncludes(out, '<img', 'no live tag survives esc()');
    assertIncludes(out, '&lt;img', 'angle brackets escaped');
    assertIncludes(out, '&quot;', 'quotes escaped');
  });

  await test('QR: square matrix within v1-10 and SVG output', () => {
    const m = env.QRCode.toModules('HELLO WORLD', 'L');
    assertEq(m.length, 21, 'v1 size 21');
    for (const row of m) assertEq(row.length, 21, 'square matrix');
    const big = env.QRCode.toModules('https://idm.example.test/ui/reset?token=' + 'ab'.repeat(60), 'M');
    assert(big.length >= 41, 'larger version selected for longer data');
    const svg = env.QRCode.toSVG('HELLO WORLD', { ecl: 'M', moduleSize: 5 });
    assertIncludes(svg, '<svg', 'SVG root');
    assertIncludes(svg, '<path', 'modules path');
    let threw = false;
    try { env.QRCode.toModules('x'.repeat(500), 'L'); } catch (e) { threw = true; }
    assert(threw, 'oversize data throws');
  });

  await test('SSO: authorise URL on origin root with PKCE S256', () => {
    const url = env.Auth.buildAuthorizeUrl('https://idm.example.test', {
      clientId: 'shenasa_admin_ui',
      redirectUri: 'https://shenasa.example.test/oauth2/redirect',
      scope: 'openid profile email',
      state: 'STATE123',
      nonce: 'NONCE456',
      challenge: 'CHALLENGE789'
    });
    assert(url.startsWith('https://idm.example.test/ui/oauth2?'), 'authorise UI on ORIGIN ROOT');
    assertNotIncludes(url, '/v1/oauth2', 'never under /v1');
    assertNotIncludes(url, '/oauth2/authorize', 'never the American-spelled JSON endpoint');
    assertIncludes(url, 'response_type=code', 'code flow');
    assertIncludes(url, 'code_challenge=CHALLENGE789', 'PKCE challenge');
    assertIncludes(url, 'code_challenge_method=S256', 'PKCE S256');
    assertIncludes(url, 'state=STATE123', 'state');
    assertIncludes(url, 'nonce=NONCE456', 'nonce');
    assertIncludes(url, 'redirect_uri=' + encodeURIComponent('https://shenasa.example.test/oauth2/redirect'), 'redirect uri encoded');
    assertIncludes(url, 'scope=' + encodeURIComponent('openid profile email'), 'scope encoded');
  });

  await test('passkey login: Kanidm stepped /v1/auth flow', async () => {
    const calls = [];
    const fakeAssertion = {
      id: 'cred-id',
      rawId: new Uint8Array([9]).buffer,
      type: 'public-key',
      response: {
        clientDataJSON: new Uint8Array([1]).buffer,
        authenticatorData: new Uint8Array([2]).buffer,
        signature: new Uint8Array([3]).buffer,
        userHandle: null
      }
    };
    const env2 = loadModules({
      isSecureContext: true,
      PublicKeyCredential: function () {},
      navigator: {
        credentials: {
          get: async (opts) => {
            // Realm-agnostic check: buffers created inside the vm sandbox are
            // not instanceof the outer realm's ArrayBuffer.
            assert(opts.publicKey.challenge && typeof opts.publicKey.challenge.byteLength === 'number' &&
              opts.publicKey.challenge.byteLength > 0, 'challenge decoded from base64url to bytes');
            assertEq(opts.publicKey.rpId, 'idm.example.test', 'rpId passed through');
            return fakeAssertion;
          }
        }
      },
      fetch: async (url, init) => {
        calls.push({ url, init });
        const body = init && init.body ? JSON.parse(init.body) : {};
        let payload;
        if (url === 'https://idm.example.test/v1/auth') {
          if (body.step && body.step.init === 'alice') {
            payload = { state: { choose: ['password', 'passkey'] } };
          } else if (body.step && body.step.begin === 'passkey') {
            payload = { state: { 'continue': [{ passkey: { publicKey: { challenge: 'Y2hhbGxlbmdl', rpId: 'idm.example.test', timeout: 60000, userVerification: 'preferred' } } }] } };
          } else if (body.step && body.step.cred && body.step.cred.passkey) {
            assertEq(body.step.cred.passkey.id, 'cred-id', 'assertion id forwarded');
            payload = { state: { success: 'tok-123' } };
          } else {
            throw new Error('unexpected /v1/auth payload ' + JSON.stringify(body));
          }
        } else if (url === 'https://idm.example.test/v1/self') {
          assertEq(init.headers.Authorization, 'Bearer tok-123', '/v1/self called with the fresh token');
          // REAL Kanidm 1.10 shape: WhoamiResponse { youare: Entry }.
          payload = { youare: { attrs: { name: ['alice'], displayname: ['Alice A'], mail: ['alice@example.test'], memberof: ['idm_admins@idm.example.test'] } } };
        } else {
          throw new Error('unexpected url ' + url);
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      }
    });
    env2.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await env2.Auth.passkeyLogin('alice');
    assertEq(env2.Store.user.name, 'alice', 'user name taken from /v1/self');
    assertEq(env2.Store.user.display_name, 'Alice A', 'display name');
    assertEq(env2.Store.user.token, 'tok-123', 'session token stored');
    assertEq(env2.Store.user.authMethod, 'passkey', 'auth method recorded');
    assert(env2.Store.hasRole('idm_admins'), 'roles derived from whoami youare.memberof');
    assertEq(calls.filter(c => c.url === 'https://idm.example.test/v1/auth').length, 3, 'init + begin + cred steps');

    // Rejections surface clean errors.
    let threw = null;
    try { await env2.Auth.passkeyLogin('  '); } catch (e) { threw = e; }
    assert(threw && /account name/i.test(threw.message), 'empty username rejected locally');

    // An account without passkey gets a clear message (choose lacks "passkey").
    const env3 = loadModules({
      isSecureContext: true,
      PublicKeyCredential: function () {},
      navigator: { credentials: { get: async () => { throw new Error('should not reach the ceremony'); } } },
      fetch: async (url, init) => {
        const body = init && init.body ? JSON.parse(init.body) : {};
        if (body.step && body.step.init === 'bob') {
          return { ok: true, status: 200, text: async () => JSON.stringify({ state: { choose: ['password'] } }) };
        }
        throw new Error('flow must stop after init');
      }
    });
    env3.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    threw = null;
    try { await env3.Auth.passkeyLogin('bob'); } catch (e) { threw = e; }
    assert(threw && /no passkey/i.test(threw.message), 'missing passkey enrolment explained: ' + (threw && threw.message));
  });

  await test('SSO callback: no OAuth2 bearer on /v1, cookie session used', async () => {
    // Kanidm's OIDC access token is client-key signed and invalid on /v1;
    // the web-session cookie from the authorise journey authenticates
    // instead. This test pins that behaviour.
    const b64url = (s) => Buffer.from(s).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const idToken = b64url('{"alg":"none"}') + '.' + b64url(JSON.stringify({
      sub: 'alice', preferred_username: 'alice', displayname: 'Alice Claims',
      email: 'alice-claims@example.test',
      iss: 'https://idm.example.test/oauth2/openid/shenasa_admin_ui',
      aud: 'shenasa_admin_ui',
      exp: Math.floor(Date.now() / 1000) + 3600,
      groups: ['idm_people_admins@idm.example.test'], nonce: 'N-1'
    })) + '.x';
    const calls = [];
    const env4 = loadModules({
      location: { search: '?code=CODE-1&state=S-1', hash: '', pathname: '/admin/', href: 'https://idm.example.test/admin/' },
      fetch: async (url, init) => {
        calls.push({ url, init });
        if (url === 'https://idm.example.test/oauth2/token') {
          return { ok: true, status: 200, json: async () => ({ access_token: 'OAUTH-AT-MUST-NOT-GO-TO-V1', id_token: idToken }) };
        }
        if (url === 'https://idm.example.test/v1/self') {
          assert(!init.headers.Authorization, 'NO Authorization header sent to /v1 (cookie auth only)');
          // REAL Kanidm 1.10 shape: WhoamiResponse { youare: Entry }.
          return { ok: true, status: 200, text: async () => JSON.stringify({ youare: { attrs: { name: ['alice'], displayname: ['Alice Self'], mail: ['alice@example.test'], memberof: ['idm_admins@idm.example.test'] } } }) };
        }
        throw new Error('unexpected url ' + url);
      }
    });
    env4.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    env4.sessionStorage.setItem('shenasa.pkce', JSON.stringify({ verifier: 'V', state: 'S-1', nonce: 'N-1' }));
    const done = await env4.Auth.handleRedirectCallback('?code=CODE-1&state=S-1');
    assert(done === true, 'callback handled');
    assertEq(env4.Store.user.token, '', 'OIDC access token NOT stored for API use');
    assertEq(env4.Store.user.authMethod, 'sso', 'auth method');
    assertEq(env4.Store.user.name, 'alice', 'identity canonicalised from /v1/self');
    assertEq(env4.Store.user.display_name, 'Alice Self', 'display name from /v1/self (not claims)');
    assert(env4.Store.hasRole('idm_admins'), 'roles from whoami youare.memberof');

    // If the cookie is not usable, the id_token claims are the fallback.
    const env4b = loadModules({
      location: { search: '?code=CODE-1&state=S-1', hash: '', pathname: '/admin/', href: 'https://idm.example.test/admin/' },
      fetch: async (url) => {
        if (url === 'https://idm.example.test/oauth2/token') {
          return { ok: true, status: 200, json: async () => ({ access_token: 'AT', id_token: idToken }) };
        }
        if (url === 'https://idm.example.test/v1/self') {
          return { ok: false, status: 401, text: async () => '' };
        }
        throw new Error('unexpected url ' + url);
      }
    });
    env4b.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    env4b.sessionStorage.setItem('shenasa.pkce', JSON.stringify({ verifier: 'V', state: 'S-1', nonce: 'N-1' }));
    await env4b.Auth.handleRedirectCallback('?code=CODE-1&state=S-1');
    assert(env4b.Store.hasRole('idm_people_admins'), 'claims groups are the fallback when whoami is unreachable');
    assertEq(env4b.Store.user.display_name, 'Alice Claims', 'claims identity fallback');

    // State/nonce protection still enforced.
    env4.sessionStorage.setItem('shenasa.pkce', JSON.stringify({ verifier: 'V', state: 'S-1', nonce: 'N-1' }));
    let threw = null;
    try { await env4.Auth.handleRedirectCallback('?code=CODE-2&state=WRONG'); } catch (e) { threw = e; }
    assert(threw && /state/i.test(threw.message), 'bad state rejected');
  });

  await test('OIDC claims validation: iss/aud/exp/nonce are all enforced', () => {
    const w = loadModules();
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    const expected = () => ({ issuer: w.Auth.expectedIssuer(), audience: w.ShenaConfig.clientId(), nonce: 'N' });
    const ok = {
      iss: 'https://idm.example.test/oauth2/openid/shenasa_admin_ui',
      aud: 'shenasa_admin_ui',
      exp: Math.floor(Date.now() / 1000) + 600,
      nonce: 'N'
    };
    assertEq(w.Auth.validateClaims(ok, expected()), true, 'well-formed claims accepted');
    assertEq(w.Auth.expectedIssuer(), 'https://idm.example.test/oauth2/openid/shenasa_admin_ui', 'issuer derived like discovery');
    const cases = [
      [{ ...ok, iss: 'https://evil.example.test/anything' }, /issuer/i, 'foreign issuer rejected'],
      [{ ...ok, aud: 'some_other_client' }, /aud|client/i, 'foreign audience rejected'],
      [{ ...ok, aud: ['other', 'also_other'] }, /aud|client/i, 'audience list without us rejected'],
      [{ ...ok, aud: ['other', 'shenasa_admin_ui'] }, true, 'audience list containing us accepted'],
      [{ ...ok, exp: Math.floor(Date.now() / 1000) - 5 }, /expired/i, 'expired token rejected'],
      [{ ...ok, exp: undefined }, /expired|expiry/i, 'missing expiry rejected'],
      [{ ...ok, nonce: 'OTHER' }, /nonce/i, 'nonce mismatch rejected'],
      [{ ...ok, nonce: undefined }, /nonce/i, 'missing nonce rejected']
    ];
    for (const [claims, re, msg] of cases) {
      let err = null;
      try { w.Auth.validateClaims(claims, expected()); } catch (e) { err = e; }
      if (re === true) assert(!err, msg);
      else assert(err && re.test(err.message), msg + ' (got: ' + (err && err.message) + ')');
    }
    assert(!w.Auth.validateClaims ? false : true, 'validator exists');
    let err = null;
    try { w.Auth.validateClaims(null, expected()); } catch (e) { err = e; }
    assert(err && /no claims/i.test(err.message), 'null claims rejected');
  });

  await test('session restore: tampered storage shapes cannot forge roles', () => {
    const w = loadModules();
    w.sessionStorage.setItem('shenasa.session', JSON.stringify({
      name: 'mallory', token: {}, authMethod: 'sso',
      roles: 'idm_admins' // string, not array — classic shape attack
    }));
    const u = w.Store.restore();
    assert(u, 'session restored');
    assertEq(u.roles.length, 0, 'string roles downgraded to empty array');
    assert(!w.Store.hasRole('idm_admins'), 'forged roles rejected');
    assertEq(u.authMethod, 'sso', 'authMethod kept');
    w.Store.clear();
    w.sessionStorage.setItem('shenasa.session', '{"name":"x","authMethod":"weird","roles":["idm_admins",42]}');
    const u2 = w.Store.restore();
    assertEq(u2.authMethod, 'sso', 'unknown authMethod coerced to sso');
    assertEq(u2.roles.length, 1, 'non-string role entries dropped');
    assert(w.Store.hasRole('idm_admins'), 'legitimate string role kept');
    w.Store.clear();
    w.sessionStorage.setItem('shenasa.session', 'not json{');
    assertEq(w.Store.restore(), null, 'corrupt JSON ignored');
  });

  await test('sign-out: closes the Kanidm server session (GET /ui/logout), not just local state', async () => {
    // Same-origin (single-origin topology): the SPA fetches /ui/logout
    // itself — Kanidm's view_logout_get calls handle_logout AND destroys
    // the auth-session/bearer cookies, so the SSO session really ends.
    const fetches = [];
    const w = loadModules({
      location: { origin: 'https://idm.example.test', search: '', hash: '', pathname: '/admin/', href: 'https://idm.example.test/admin/', assign() { throw new Error('must not navigate on same-origin'); } },
      fetch: async (url, init) => {
        fetches.push({ url, init });
        return { ok: true, status: 200, text: async () => '<html>login</html>' };
      }
    });
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    w.Store.setUser({ name: 'alice', roles: [], token: '', authMethod: 'sso' });
    const res = await w.Auth.signOut();
    assertEq(res.serverLogout, true, 'server session closed');
    assert(!w.Store.user, 'local session cleared');
    assertEq(fetches.length, 1, 'exactly one logout request');
    assertEq(fetches[0].url, 'https://idm.example.test/ui/logout', 'GET /ui/logout on the origin root');
    assertEq(fetches[0].init.credentials, 'include', 'cookie carried so it can be destroyed server-side');

    // Cross-origin (two-domain topology): fetch would be CORS-blocked, so
    // the caller gets a logoutUrl for a top-level navigation instead.
    let navigated = null;
    const w2fetches = [];
    const w2 = loadModules({
      location: { origin: 'https://admin.example.test', search: '', hash: '', pathname: '/', href: 'https://admin.example.test/', assign(u) { navigated = u; } },
      fetch: async (url, init) => { w2fetches.push({ url, init }); return { ok: true, status: 200, text: async () => '' }; }
    });
    w2.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    w2.Store.setUser({ name: 'alice', roles: [], token: '', authMethod: 'sso' });
    const res2 = await w2.Auth.signOut();
    assertEq(res2.serverLogout, false, 'no ajax logout cross-origin');
    assertEq(res2.logoutUrl, 'https://idm.example.test/ui/logout', 'navigation URL handed back');
    assertEq(w2fetches.length, 0, 'no cross-origin fetch attempted');
    assert(!w2.Store.user, 'local session cleared cross-origin too');
  });

  await test('store: write-scope parsing mirrors server AccessScope rules', () => {
    const w = loadModules({});
    // Kanidm 1.10 UatPurpose serialization:
    //   "readonly"                                -> AccessScope::ReadOnly
    //   {"readwrite":{"expiry":null}}             -> ReadOnly (privilege-capable, not stepped-up)
    //   {"readwrite":{"expiry":<epoch secs>}}     -> ReadWrite only while now < expiry
    assertEq(w.Store.parseUatPurpose('readonly'), 0, 'readonly has no write window');
    assertEq(w.Store.parseUatPurpose({ readwrite: { expiry: null } }), 0, 'privilege-capable (expiry None) is NOT writable');
    const future = Math.floor(Date.now() / 1000) + 600; // server default privilege window is 600s
    assertEq(w.Store.parseUatPurpose({ readwrite: { expiry: future } }), future, 'r/w window parsed');
    assertEq(w.Store.parseUatPurpose(undefined), 0, 'missing purpose is read-only');
    w.Store.setWriteExpiry(future);
    assert(w.Store.canWriteNow(), 'writable inside window');
    assert(!w.Store.canWriteNow((future + 1) * 1000), 'read-only after the window closes');
    w.Store.setWriteExpiry(0);
    assert(!w.Store.canWriteNow(), 'no window, no writes');
  });

  await test('store: server version detection + Kanidm compatibility matrix (1.10, 1.11, 1.12)', () => {
    const w = loadModules({});
    assertEq(w.Store.serverCompat(), 'unknown', 'no header captured yet -> unknown (never an error)');
    // Supported range — both verified source trees (see README):
    w.Store.setServerVersion('1.10.5');
    assertEq(w.Store.serverCompat(), 'supported', '1.10.x supported');
    w.Store.setServerVersion('1.11.0');
    assertEq(w.Store.serverCompat(), 'supported', '1.11.x supported');
    const p = w.Store.serverVersionParsed();
    assertEq(p.major, 1, 'parsed major'); assertEq(p.minor, 11, 'parsed minor'); assertEq(p.patch, 0, 'parsed patch');
    assertEq([w.Store.serverOlderThan(1, 12, 4), w.Store.serverOlderThan(1, 11, 0), w.Store.serverOlderThan(1, 10, 9), w.Store.serverOlderThan(1, 11, 1)].join(), 'true,false,false,true', 'version comparison');
    w.Store.setServerVersion('1.12.4');
    assertEq(w.Store.serverCompat(), 'supported', '1.12.x supported');
    // Outside the verified range -> unsupported (honest, not a crash):
    for (const bad of ['1.9.4', '1.13.0', '1.13.0-dev', '2.0.0', '0.9.9']) {
      w.Store.setServerVersion(bad);
      assertEq(w.Store.serverCompat(), 'unsupported', bad + ' -> unsupported');
    }
    // Whitespace is trimmed; garbage/non-strings are rejected and keep the
    // previous value (a forged header must not flip the badge):
    w.Store.setServerVersion('  1.10.5  ');
    assertEq(w.Store.serverVersion, '1.10.5', 'header value trimmed');
    w.Store.setServerVersion('garbage string with spaces');
    assertEq(w.Store.serverVersion, '1.10.5', 'garbage rejected, previous kept');
    w.Store.setServerVersion('<script>alert(1)</script>');
    assertEq(w.Store.serverVersion, '1.10.5', 'markup rejected');
    w.Store.setServerVersion(123);
    assertEq(w.Store.serverVersion, '1.10.5', 'non-string rejected');
  });

  await test('API client: X-KANIDM-VERSION header feeds the compatibility store', async () => {
    // The server stamps EVERY response (global version middleware in 1.10
    // and 1.11 — server/core/src/https/middleware/mod.rs).
    const w = loadModules({
      fetch: async () => ({
        ok: true, status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === 'x-kanidm-version' ? '1.11.0' : null) },
        text: async () => '[]'
      })
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.listPeople();
    assertEq(w.Store.serverVersion, '1.11.0', 'version captured from response header');
    assertEq(w.Store.serverCompat(), 'supported', 'detected 1.11 is supported');
    // Header absent/stripped (proxy, CORS expose) -> graceful 'unknown':
    const w2 = loadModules({
      fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '[]' })
    });
    w2.Store.user = { token: 'x' };
    w2.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w2.Api.listPeople();
    assertEq(w2.Store.serverCompat(), 'unknown', 'absent header degrades to unknown, no crash');
    // auth.js/api mocks without a headers property at all must not break:
    const w3 = loadModules({
      fetch: async () => ({ ok: true, status: 200, text: async () => '[]' })
    });
    w3.Store.user = { token: 'x' };
    w3.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w3.Api.listPeople();
    assertEq(w3.Store.serverCompat(), 'unknown', 'no headers object tolerated');
  });

  // Live compatibility check: the REAL Api client over a fake fetch, with
  // response shapes as served by Kanidm (lists of entries, /domain too).
  function compatFetch(overrides, version) {
    const e = (attrs) => ({ attrs });
    const me = e({ name: ['alice'], uuid: ['u1'], class: ['person', 'account'], memberof: ['idm_admins@idm.example.test'] });
    const bodies = Object.assign({
      '/self': { youare: me },
      '/self/_uat': { session_id: 's', purpose: { readwrite: { expiry: 1893456000 } } },
      // Second entry: only partly readable, as with a mail-only ACP.
      '/person': [me, e({ mail: ['bob@example.test'] })],
      // An empty group has no `member` attribute at all.
      '/group': [e({ name: ['empty'], class: ['group'] }), e({ name: ['staff'], class: ['group'], member: ['alice@idm.example.test'] })],
      '/service_account': [e({ name: ['svc'], class: ['service_account'] })],
      '/oauth2': [e({ name: ['shenasa'], class: ['oauth2_resource_server'] })],
      '/domain': [e({ name: ['domain_local'], class: ['domain_info'], domain_display_name: ['Example'] })],
      '/recycle_bin': [e({ uuid: ['u9'], class: ['recycled'] })]
    }, overrides || {});
    const log = [];
    let inFlight = 0;
    const fetch = async (url, init) => {
      const p = String(url).replace('https://idm.example.test/v1', '');
      const entry = { method: (init && init.method) || 'GET', path: p, body: init && init.body };
      log.push(entry);
      entry.inFlight = ++inFlight;
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      const b = bodies[p];
      if (b === 'network') throw new Error('refused https://idm.example.test');
      const status = b && b.httpStatus ? b.httpStatus : (b === undefined ? 404 : 200);
      return {
        ok: status < 400, status, statusText: 'status ' + status,
        // Unknown routes fall through to a handler without this header.
        headers: { get: (h) => (String(h).toLowerCase() === 'x-kanidm-version' && version !== null && b !== undefined ? (version || '1.11.2') : null) },
        text: async () => JSON.stringify(b && b.httpStatus ? { message: b.message } : b)
      };
    };
    return { fetch, log };
  }
  function compatWindow(overrides, version) {
    const f = compatFetch(overrides, version);
    const w = loadModules({ fetch: f.fetch });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    return { w, log: f.log };
  }
  const compatOutcomes = (run) => {
    const out = {};
    run.results.forEach((r) => { out[r.path] = r; });
    return out;
  };

  await test('compat check: all OK — sequential GETs only, no side-effect endpoints', async () => {
    const { w, log } = compatWindow();
    const run = await w.ShenaCompat.run();
    assertEq(JSON.stringify(run.counts), '{"ok":9,"unverifiable":0,"failed":0}', '8 endpoints + version header OK: ' + JSON.stringify(run.results));
    assertEq(run.version, '1.11.2', 'version detected live');
    assertEq(log.map((r) => r.path).join(' '),
      '/self /self/_uat /person /group /service_account /oauth2 /domain /recycle_bin', 'exact endpoint list');
    assert(log.every((r) => r.method === 'GET' && r.body === undefined), 'nothing but GET, no body');
    assert(log.every((r) => r.inFlight === 1), 'one request at a time');
    assert(!log.some((r) => /_update_intent|_basic_secret|reauth/.test(r.path)), 'no GET with side effects or secrets');
    // Both UatPurpose variants, incl. a read/write session without expiry.
    for (const purpose of ['readonly', { readwrite: { expiry: null } }]) {
      const r = await compatWindow({ '/self/_uat': { purpose } }).w.ShenaCompat.run();
      assertEq(compatOutcomes(r)['/v1/self/_uat'].outcome, 'ok', 'purpose ' + JSON.stringify(purpose));
    }
  });

  await test('compat check: 403 and empty lists are Not verifiable; 404, 5xx, network and bad shapes Fail', async () => {
    const { w } = compatWindow({
      '/self/_uat': { purpose: 'superuser' },
      '/person': { httpStatus: 500, message: 'boom' },
      '/group': [{ attrs: { name: ['staff'], class: ['group'] } }],
      '/service_account': { httpStatus: 403, message: 'accessdenied' },
      '/oauth2': [],
      '/domain': 'network',
      '/recycle_bin': { httpStatus: 404, message: 'gone' }
    });
    const run = await w.ShenaCompat.run();
    const o = compatOutcomes(run);
    assertEq(o['/v1/self'].outcome, 'ok', 'one failure does not stop the others');
    assertEq(o['/v1/service_account'].outcome, 'unverifiable', '403 = role, not an error');
    assertEq(o['/v1/oauth2'].outcome, 'unverifiable', '200 [] = Kanidm hides unreadable entries');
    assertEq(o['/v1/recycle_bin'].outcome, 'failed', '404');
    assertIncludes(o['/v1/recycle_bin'].reason, '404', 'status in the detail');
    assertEq(o['/v1/person'].outcome, 'failed', '5xx');
    assertEq(o['/v1/domain'].outcome, 'failed', 'network');
    assertEq(o['/v1/domain'].status, 0, 'normalised to ApiError status 0');
    assertEq(o['/v1/group'].outcome, 'failed', 'field missing from every entry');
    assertIncludes(o['/v1/group'].reason, 'member', 'names the missing field');
    assertEq(o['/v1/self/_uat'].outcome, 'failed', 'purpose not interpretable');
    assertEq(JSON.stringify(run.counts), '{"ok":2,"unverifiable":2,"failed":5}', 'counts');
    const bad = compatOutcomes(await compatWindow({ '/person': { people: [] }, '/group': [{ name: 'flat' }], '/self': {} }).w.ShenaCompat.run());
    assertEq(bad['/v1/person'].outcome, 'failed', 'object instead of a list');
    assertIncludes(bad['/v1/group'].reason, 'attrs', 'entry without attrs');
    assertEq(bad['/v1/self'].outcome, 'failed', 'whoami without an entry');
  });

  await test('compat check: version header must be seen during the run; 401 aborts', async () => {
    const { w } = compatWindow({}, null);
    w.Store.setServerVersion('1.10.5'); // cached from an earlier response
    const run = await w.ShenaCompat.run();
    assertEq(compatOutcomes(run)['X-KANIDM-VERSION'].outcome, 'failed', 'a cached version does not count');
    assertEq(run.version, null, 'no version claimed');
    assertEq(w.Store.serverCompat(), 'supported', 'existing badge logic untouched');
    const gone = compatWindow({ '/self/_uat': { httpStatus: 401 } });
    let err = null;
    try { await gone.w.ShenaCompat.run(); } catch (e) { err = e; }
    assertEq(err && err.status, 401, 'expired session is not reported as incompatibility');
    assertEq(gone.log.length, 2, 'no further requests after a 401');
  });

  await test('compat check: report holds endpoints, statuses and outcomes, no personal data', async () => {
    const { w } = compatWindow({
      '/service_account': { httpStatus: 403, message: 'denied for alice@idm.example.test' },
      '/recycle_bin': { httpStatus: 404, message: 'no such thing for alice' },
      '/oauth2': 'network'
    });
    const text = w.ShenaCompat.report(await w.ShenaCompat.run());
    assertIncludes(text, '1.11.2', 'version');
    assert(/\d{4}-\d\d-\d\dT\d\d:\d\d/.test(text), 'date and time');
    assertIncludes(text, 'OK: 6 · Not verifiable: 1 · Failed: 2', 'counts');
    assertIncludes(text, '[OK] /v1/person', 'ok line');
    assertIncludes(text, '[Not verifiable] /v1/service_account — HTTP 403', '403 line');
    assertIncludes(text, '[Failed] /v1/recycle_bin — HTTP 404', '404 line');
    assertIncludes(text, 'only tests reads', 'limits stated');
    for (const secret of ['alice', 'bob', 'staff', 'svc', 'example.test', 'token']) {
      assertNotIncludes(text, secret, 'report must not contain ' + secret);
    }
  });

  await test('step-up: POST /v1/reauth + passkey swaps in the r/w reissued token', async () => {
    // REAL reauth flow (verified against kanidm v1.10.5 reauth.rs +
    // libs/client reauth_passkey_begin/complete):
    //   POST /v1/reauth  body: "token"     -> {"state":{"continue":[{"passkey":<challenge>}]}}
    //   WebAuthn ceremony
    //   POST /v1/auth    {step:{cred:{passkey:…}}} -> {"state":{"success":"<reissued token>"}}
    // The reissued UAT is ReadWrite{expiry: now+600} — writes pass the
    // AccessScope gate that previously 403'd them.
    const calls = [];
    const fakeAssertion = {
      id: 'cred-id', rawId: new Uint8Array([1]).buffer, type: 'public-key',
      response: {
        clientDataJSON: new Uint8Array([1]).buffer,
        authenticatorData: new Uint8Array([2]).buffer,
        signature: new Uint8Array([3]).buffer,
        userHandle: null
      }
    };
    const w = loadModules({
      isSecureContext: true,
      PublicKeyCredential: function () {},
      navigator: { credentials: { get: async () => fakeAssertion } },
      fetch: async (url, init) => {
        calls.push({ url, init });
        const body = init && init.body ? JSON.parse(init.body) : {};
        let payload = {};
        if (url === 'https://idm.example.test/v1/reauth') {
          assertEq(init.method, 'POST', 'reauth is a POST');
          assertEq(body, 'token', 'AuthIssueSession::Token serializes as bare "token"');
          assertEq(init.headers.Authorization, 'Bearer old-token', 'current session token attached');
          payload = { sessionid: 're-1', state: { 'continue': [{ passkey: { publicKey: { challenge: 'Y2hhbGxlbmdl', rpId: 'idm.example.test', timeout: 60000 } } }] } };
        } else if (url === 'https://idm.example.test/v1/auth') {
          assert(body.step && body.step.cred && body.step.cred.passkey, 'answered with passkey credential');
          payload = { sessionid: 're-1', state: { success: 'rw-token' } };
        } else if (url === 'https://idm.example.test/v1/self/_uat') {
          assertEq(init.headers.Authorization, 'Bearer rw-token', 'scope check uses the NEW token');
          payload = { session_id: 's-1', purpose: { readwrite: { expiry: Math.floor(Date.now() / 1000) + 600 } } };
        } else {
          throw new Error('unexpected url ' + url);
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      }
    });
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    w.Store.setUser({ name: 'alice', display_name: 'Alice', mail: '', roles: ['idm_people_admins'], token: 'old-token', authMethod: 'passkey' });
    const ok = await w.Auth.stepUp();
    assertEq(ok, true, 'write window is active after step-up');
    assertEq(w.Store.user.token, 'rw-token', 'reissued r/w token swapped in');
    // Roles/identity survive the token swap.
    assert(w.Store.hasRole('idm_people_admins'), 'roles preserved across step-up');
    // A choose-style first answer is handled too (begin passkey first).
    const w2 = loadModules({
      isSecureContext: true,
      PublicKeyCredential: function () {},
      navigator: { credentials: { get: async () => fakeAssertion } },
      fetch: async (url, init) => {
        const body = init && init.body ? JSON.parse(init.body) : {};
        let payload = {};
        if (url === 'https://idm.example.test/v1/reauth') {
          payload = { sessionid: 're-2', state: { choose: ['passkey'] } };
        } else if (url === 'https://idm.example.test/v1/auth' && body.step && body.step.begin === 'passkey') {
          payload = { sessionid: 're-2', state: { 'continue': [{ passkey: { publicKey: { challenge: 'Y2hhbGxlbmdl', rpId: 'x' } } }] } };
        } else if (url === 'https://idm.example.test/v1/auth' && body.step && body.step.cred) {
          payload = { sessionid: 're-2', state: { success: 'rw-token-2' } };
        } else if (url === 'https://idm.example.test/v1/self/_uat') {
          payload = { session_id: 's-2', purpose: { readwrite: { expiry: Math.floor(Date.now() / 1000) + 600 } } };
        } else {
          throw new Error('unexpected ' + url + ' ' + JSON.stringify(body));
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      }
    });
    w2.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    w2.Store.setUser({ name: 'bob', display_name: 'Bob', mail: '', roles: [], token: 'old-2', authMethod: 'sso' });
    assertEq(await w2.Auth.stepUp(), true, 'choose-then-begin variant also steps up');
    assertEq(w2.Store.user.token, 'rw-token-2', 'token swapped in choose variant');
  });

  await test('403 toast: read-only session points at step-up, not at roles', async () => {
    const toasts = [];
    const w = loadModules({
      document: {
        // readyState 'loading' keeps app.js boot() deferred (never fires).
        readyState: 'loading',
        addEventListener() {},
        createElement: () => ({
          setAttribute() {}, className: '',
          classList: { add() {}, remove() {} },
          set textContent(v) { toasts.push(v); },
          appendChild() {}, addEventListener() {}, style: {},
          parentNode: null, ownerDocument: null
        }),
        querySelector: () => null,
        body: { appendChild() {} }
      }
    });
    w.Store.setUser({ name: 'a', display_name: 'A', mail: '', roles: ['idm_people_admins'], token: 't', authMethod: 'passkey' });
    w.Store.setWriteExpiry(0); // interactive session = read-only
    w.Ui.handleError({ status: 403, message: '' }, 'people');
    assert(toasts.some((m) => /read-only/i.test(m) && /Unlock write access/i.test(m)),
      'read-only session: 403 explains the step-up, got: ' + JSON.stringify(toasts));
    assert(!toasts.some((m) => /idm_people_admins role/i.test(m)),
      'roles hint must NOT fire while the session is the real cause');
    // With an active write window, the original tier explanation applies.
    toasts.length = 0;
    w.Store.setWriteExpiry(Math.floor(Date.now() / 1000) + 600);
    w.Ui.handleError({ status: 403, message: '' }, 'people');
    assert(toasts.some((m) => /idm_people_admins/i.test(m)), 'with r/w window, role tiers are explained again');
  });

  await test('API client: 401 normalisation', async () => {
    const w = loadModules({
      fetch: async () => ({ status: 401, ok: false, text: async () => '{"message":"unauthorized"}', statusText: 'Unauthorized' })
    });
    w.Store.user = { token: 'x' };
    let err = null;
    try { await w.Api.listPeople(); } catch (e) { err = e; }
    assert(err, '401 throws');
    assertEq(err.status, 401, '401 status');
    assertEq(err.message, 'session expired', '401 message');
    assertEq(err.code, '401', '401 code');
    // Features with no Kanidm 1.10 REST surface must NOT exist as stubs —
    // dead "501 not mapped" shims (audit, invitations, other sessions,
    // recycle restore/purge, SCIM import) were removed outright.
    for (const gone of ['listAudit', 'createInvite', 'listInvites', 'revokeInvite',
      'restorePerson', 'restoreGroup', 'purge', 'listSessions', 'revokeSession',
      'revokeAllSessions', 'importScim', 'registerUserPasskey']) {
      assertEq(typeof w.Api[gone], 'undefined', `dead stub ${gone} removed`);
    }
  });

  await test('API client: recycle bin, self UAT and whoami unwrapping (real 1.10 endpoints)', async () => {
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, init });
        let payload = [];
        if (url === 'https://idm.example.test/v1/recycle_bin') payload = [{ attrs: { name: ['old'], uuid: ['u-1'], class: ['person', 'recycled', 'object'] } }];
        if (url === 'https://idm.example.test/v1/recycle_bin/u-1/_revive') payload = {};
        if (url === 'https://idm.example.test/v1/self/_uat') payload = { session_id: 's-1', purpose: 'ReadWrite' };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    const recycled = await w.Api.listRecycled();
    assertEq(recycled.length, 1, 'recycled entries listed');
    await w.Api.reviveRecycled('u-1');
    const uat = await w.Api.getSelfUat();
    assertEq(uat.session_id, 's-1', 'UAT returned');
    const urls = calls.map((c) => c.url);
    assertIncludes(urls, 'https://idm.example.test/v1/recycle_bin', 'GET /v1/recycle_bin');
    assertIncludes(urls, 'https://idm.example.test/v1/recycle_bin/u-1/_revive', 'POST _revive by uuid');
    assertIncludes(urls, 'https://idm.example.test/v1/self/_uat', 'GET /v1/self/_uat');
    const revive = calls.find((c) => c.url.indexOf('_revive') >= 0);
    assertEq(revive.init.method, 'POST', 'revive is a POST');
    assertEq(revive.init.body, undefined, 'revive has no body');
    // whoami WhoamiResponse { youare: Entry } unwrapping + bare tolerance.
    const wrapped = { youare: { attrs: { name: ['alice'] } } };
    assertEq(w.Api.selfEntry(wrapped).attrs.name[0], 'alice', 'youare unwrapped');
    const bare = { attrs: { name: ['bob'] } };
    assertEq(w.Api.selfEntry(bare).attrs.name[0], 'bob', 'bare entry tolerated');
  });

  await test('API client: OAuth2 / service-account / domain wiring (verified 1.10+1.11 contracts)', async () => {
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.listOauth2Clients();
    await w.Api.getOauth2Client('next cloud');
    await w.Api.createOauth2PublicClient({ name: 'nc', displayname: 'NC', originLanding: 'https://c.example.test/cb' });
    await w.Api.createOauth2BasicClient({ name: 'api', displayname: 'API', originLanding: 'https://a.example.test/' });
    await w.Api.updateOauth2Client('nc', { displayname: 'NC2', oauth2_rs_origin: ['https://c.example.test/cb'] });
    await w.Api.deleteOauth2Client('nc');
    await w.Api.getOauth2BasicSecret('api');
    await w.Api.setOauth2ScopeMap('wiki', 'it team', ['openid', 'profile']);
    await w.Api.deleteOauth2ScopeMap('wiki', 'it team');
    await w.Api.setOauth2SupScopeMap('wiki', 'it', ['openid']);
    await w.Api.deleteOauth2SupScopeMap('wiki', 'it');
    await w.Api.setOauth2ClaimMap('wiki', 'department', 'it', ['eng']);
    await w.Api.deleteOauth2ClaimMap('wiki', 'department', 'it');
    await w.Api.listServiceAccounts();
    await w.Api.createServiceAccount({ name: 'svc-ci', displayname: 'CI', entryManagedBy: 'svc-managers' });
    await w.Api.listApiTokens('svc-ci');
    await w.Api.generateApiToken('svc-ci', { label: 'ci', expiry: null, readWrite: true, compact: false });
    await w.Api.deleteApiToken('svc-ci', 'tok-1');
    await w.Api.getDomain();

    const at = (m, path) => calls.find((c) => c.method === m && c.url === 'https://idm.example.test/v1' + path);
    assert(at('GET', '/oauth2'), 'GET /v1/oauth2');
    assert(at('GET', '/oauth2/next%20cloud'), 'client name URL-encoded in path');
    assert(at('POST', '/oauth2/_public'), 'create public client endpoint');
    assert(at('POST', '/oauth2/_basic'), 'create basic client endpoint');
    var pub = at('POST', '/oauth2/_public');
    var pubBody = JSON.parse(pub.body);
    assertEq(pubBody.attrs.name[0], 'nc', 'create body is the attrs envelope');
    assertEq(pubBody.attrs.oauth2_rs_origin_landing[0], 'https://c.example.test/cb', 'landing in attrs');
    assertEq(pubBody.attrs.oauth2_strict_redirect_uri[0], 'true', 'strict redirect uri default true (bootstrap-verified shape)');
    var patch = at('PATCH', '/oauth2/nc');
    assert(patch, 'PATCH /oauth2/{rs}');
    assertEq(JSON.parse(patch.body).attrs.oauth2_rs_origin[0], 'https://c.example.test/cb', 'PATCH replace-per-attr envelope');
    assert(at('DELETE', '/oauth2/nc'), 'DELETE client');
    assert(at('GET', '/oauth2/api/_basic_secret'), 'GET basic secret');
    var sm = at('POST', '/oauth2/wiki/_scopemap/it%20team');
    assert(sm, 'scope map POST path (group segment encoded)');
    assertEq(JSON.parse(sm.body)[1], 'profile', 'scope map body is a BARE array of scopes');
    assert(at('DELETE', '/oauth2/wiki/_scopemap/it%20team'), 'scope map DELETE');
    assert(at('POST', '/oauth2/wiki/_sup_scopemap/it'), 'sup scope map POST');
    assert(at('DELETE', '/oauth2/wiki/_sup_scopemap/it'), 'sup scope map DELETE');
    assert(at('POST', '/oauth2/wiki/_claimmap/department/it'), 'claim map POST /_claimmap/{claim}/{group}');
    assert(at('DELETE', '/oauth2/wiki/_claimmap/department/it'), 'claim map DELETE');
    assert(at('GET', '/service_account'), 'list service accounts');
    var svc = at('POST', '/service_account');
    assert(svc, 'create service account POST');
    assertEq(JSON.parse(svc.body).attrs.entry_managed_by[0], 'svc-managers', 'entry_managed_by REQUIRED in create body');
    assert(at('GET', '/service_account/svc-ci/_api_token'), 'list API tokens');
    var gen = at('POST', '/service_account/svc-ci/_api_token');
    var genBody = JSON.parse(gen.body);
    assertEq(genBody.label, 'ci', 'token label');
    assertEq(genBody.expiry, null, 'no expiry serialises as null (ApiTokenGenerate serde timestamp option)');
    assertEq(genBody.read_write, true, 'read_write flag');
    assertEq(genBody.compact, false, 'compact flag');
    assert(at('DELETE', '/service_account/svc-ci/_api_token/tok-1'), 'delete API token by id');
    assert(at('GET', '/domain'), 'GET /v1/domain');
  });

  await test('API client: members-per-group — label field, builtin groups excluded, sorted', () => {
    const g = (name, members, extra) => ({ attrs: Object.assign({ name: [name], member: members }, extra || {}) });
    // builtin by class (base.rs:84-88) and/or reserved UUID range (uuids.rs DYNAMIC_RANGE_MINIMUM_UUID)
    assert(env.Api.isBuiltin(g('idm_admins', [], { class: ['group', 'object', 'Builtin'], uuid: ['00000000-0000-0000-0000-000000000001'] })), 'class + UUID');
    assert(env.Api.isBuiltin(g('old', [], { class: ['group'], uuid: ['00000000-0000-0000-0000-000000000035'] })), 'UUID prefix alone');
    assert(env.Api.isBuiltin(g('marked', [], { class: ['builtin'] })), 'class alone');
    assert(!env.Api.isBuiltin(g('idm_lookalike', [], { class: ['group'], uuid: ['00000000-0000-0000-0001-000000000000'] })),
      'first dynamic UUID and an idm_ name are NOT builtin');
    assert(!env.Api.isBuiltin(g('ops', [], { uuid: ['a1b2c3d4-0000-4000-8000-000000000000'] })), 'normal group');
    const out = env.Api.membersPerGroup([
      g('system_admins', ['admin'], { class: ['builtin', 'group'] }),
      g('beta', ['a', 'b']),
      g('alpha', ['a', 'b']),
      g('big', ['a', 'b', 'c']),
      g('empty', [])
    ]);
    assertEq(JSON.stringify(out),
      JSON.stringify([{ label: 'big', count: 3 }, { label: 'alpha', count: 2 }, { label: 'beta', count: 2 }, { label: 'empty', count: 0 }]),
      'label + count, builtin dropped, by count then name');
    assertEq(env.Api.membersPerGroup([]).length, 0, 'empty input');
  });

  await test('API client: group payloads never send displayname (ACP-illegal on groups)', async () => {
    // Groups have no writable displayname upstream: dl14/dl15
    // idm_acp_group_manage create/modify attrs = Name/Description/Mail/
    // Member/EntryManagedBy (no DisplayName) and the delegation ACP
    // idm_acp_group_entry_manager allows Description/Member only — sending
    // it was a guaranteed 403 for group admins (caught by the first real
    // CI integration run on kanidm/server:1.11.0).
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.createGroup({ name: 'team', displayname: 'Team', description: 'd', entryManagedBy: 'staff' });
    await w.Api.updateGroup('team', { displayname: 'T2', description: 'd2' });
    const cAttrs = JSON.parse(calls[0].body).attrs;
    assert(calls[0].url === 'https://idm.example.test/v1/group', 'group create URL');
    assert(Array.isArray(cAttrs.name) && cAttrs.name[0] === 'team', 'group create sends name');
    assert(!('displayname' in cAttrs), 'group create MUST NOT send displayname (403 upstream)');
    assert(cAttrs.description && cAttrs.description[0] === 'd', 'group create description');
    const uAttrs = JSON.parse(calls[1].body).attrs;
    assert(!('displayname' in uAttrs), 'group update MUST NOT send displayname (403 upstream)');
    assert(uAttrs.description && uAttrs.description[0] === 'd2', 'group update description');
  });

  await test('RBAC: oauth2 + service-account role gates', () => {
    const w = loadModules({});
    w.Store.setUser({ name: 'a', roles: ['idm_oauth2_admins'], token: 'x', authMethod: 'sso' });
    assert(w.Store.canManageOauth2(), 'idm_oauth2_admins -> manage oauth2');
    assert(!w.Store.canManageServiceAccounts(), 'oauth role != service accounts');
    w.Store.setUser({ name: 'b', roles: ['idm_service_account_admins'], token: 'x', authMethod: 'sso' });
    assert(w.Store.canManageServiceAccounts(), 'idm_service_account_admins -> manage svc accounts');
    assert(!w.Store.canManageOauth2(), 'svc role != oauth2');
    w.Store.setUser({ name: 'c', roles: ['idm_admins', 'idm_people_admins'], token: 'x', authMethod: 'sso' });
    assert(!w.Store.canManageOauth2(), 'idm_admins has NO oauth2 power (builtin ACPs)');
    assert(!w.Store.canManageServiceAccounts(), 'idm_admins has NO service-account power');
    w.Store.setUser({ name: 'd', roles: ['domain_admins'], token: 'x', authMethod: 'sso' });
    assert(w.Store.canDomainAdmin(), 'domain_admins -> domain settings');
    assert(!w.Store.canManageOauth2(), 'domain_admins != oauth2 power');
    w.Store.setUser({ name: 'e', roles: ['idm_admins'], token: 'x', authMethod: 'sso' });
    assert(!w.Store.canDomainAdmin(), 'idm_admins has NO domain power (upstream nesting: system_admins only — groups.rs)');
  });

  await test('API client: credential status + domain attr wiring (verified v1.3 contracts)', async () => {
    // GET /v1/person/{id}/_credential/_status (v1.rs:1541, identical
    // 1.10/1.11); domain _attr GET Option<Vec<String>> / PUT bare array,
    // booleans as "true"/"false" (v1.rs:2499+, libs/client/src/domain.rs).
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.getCredentialStatus('b ob');
    await w.Api.getDomainAttr('domain_allow_account_recovery');
    await w.Api.putDomainAttr('domain_allow_account_recovery', ['true']);
    assertEq(calls[0].url, 'https://idm.example.test/v1/person/b%20ob/_credential/_status', 'cred status URL encoded');
    assertEq(calls[0].method, 'GET', 'cred status method');
    assertEq(calls[1].url, 'https://idm.example.test/v1/domain/_attr/domain_allow_account_recovery', 'domain attr URL');
    assertEq(calls[2].method, 'PUT', 'domain attr PUT method');
    assertEq(calls[2].body, '["true"]', 'domain attr PUT bare-array body');
  });

  await test('RBAC: POSIX/SSH gate is idm_unix_admins only (canManageUnix)', () => {
    // Receiver of idm_acp_account_unix_extend / idm_acp_group_unix_manage /
    // idm_acp_hp_group_unix_manage (dl14+dl15 access.rs). idm_admins reaches
    // it only as a (default) member, i.e. through memberof.
    env.Store.user = { roles: ['idm_unix_admins'] };
    assert(env.Store.canManageUnix(), 'unix admin manages POSIX/SSH');
    env.Store.user = { roles: env.Store.rolesFromGroups(['idm_admins@idm.example.test', 'idm_unix_admins@idm.example.test']) };
    assert(env.Store.canManageUnix(), 'indirect membership (memberof) is enough');
    for (const r of ['idm_admins', 'idm_people_admins', 'idm_group_admins', 'idm_service_desk']) {
      env.Store.user = { roles: [r] };
      assert(!env.Store.canManageUnix(), r + ' alone has no unix ACP');
    }
    env.Store.user = null;
    assert(!env.Store.canManageUnix(), 'signed out: no unix gate');
  });

  await test('API client: POSIX + SSH key wiring (verified 1.10/1.11 contracts)', async () => {
    // v1.rs: person_id_unix_post :2011, group_id_unix_post :2437,
    // person_id_ssh_pubkeys_post :1660, person_id_ssh_pubkeys_tag_delete :1793.
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'null' };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.extendPersonUnix('b ob', {});
    await w.Api.extendPersonUnix('bob', { gidnumber: 70001, shell: '/bin/zsh' });
    await w.Api.extendPersonUnix('bob', { shell: '/bin/bash' });
    await w.Api.extendGroupUnix('dev ops', { gidnumber: 70002 });
    await w.Api.extendGroupUnix('ops', {});
    await w.Api.addSshPublicKey('bob', 'laptop', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample bob@laptop');
    await w.Api.deleteSshPublicKey('bob', 'work laptop#1?');
    await w.Api.clearPersonShell('b ob');
    await w.Api.clearServiceAccountShell('svc ci');
    const cleared = calls.splice(-2);
    assertEq(cleared.map((c) => c.method + ' ' + c.url).join(),
      'DELETE https://idm.example.test/v1/person/b%20ob/_attr/loginshell,DELETE https://idm.example.test/v1/service_account/svc%20ci/_attr/loginshell',
      'the login shell has its own request');
    assert(!cleared[0].body && !cleared[1].body, 'no body: the whole attribute');
    for (const kind of ['person', 'service_account']) {
      assertIncludes(readFile('docs/openapi.yaml'), '/v1/' + kind + '/{id}/_attr/loginshell:', 'documented in openapi.yaml');
    }
    assertEq(calls[0].url, 'https://idm.example.test/v1/person/b%20ob/_unix', 'person _unix URL encoded');
    assertEq(calls[0].method, 'POST', 'person _unix method');
    assertEq(calls[0].body, '{}', 'first enable without gid/shell sends an empty AccountUnixExtend');
    assertEq(calls[1].body, '{"gidnumber":70001,"shell":"/bin/zsh"}', 'gidnumber is a JSON number, shell a string');
    assertEq(calls[2].body, '{"shell":"/bin/bash"}', 'only present fields are sent (deny_unknown_fields safe)');
    assertEq(calls[3].url, 'https://idm.example.test/v1/group/dev%20ops/_unix', 'group _unix URL encoded');
    assertEq(calls[3].method, 'POST', 'group _unix method');
    assertEq(calls[3].body, '{"gidnumber":70002}', 'GroupUnixExtend body');
    assertEq(calls[4].body, '{}', 'group enable without gid');
    assertEq(calls[5].url, 'https://idm.example.test/v1/person/bob/_ssh_pubkeys', 'ssh POST URL');
    assertEq(calls[5].method, 'POST', 'ssh POST method');
    assertEq(calls[5].body, '["laptop","ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample bob@laptop"]', 'bare JSON tuple [tag, key]');
    assertEq(calls[6].url, 'https://idm.example.test/v1/person/bob/_ssh_pubkeys/work%20laptop%231%3F', 'tag encodeURIComponent-ed in the DELETE path');
    assertEq(calls[6].method, 'DELETE', 'ssh DELETE method');
    assertEq(calls[6].body, undefined, 'ssh DELETE has no body');
  });

  await test('API client: service-account POSIX + SSH key wiring (same handlers as persons)', async () => {
    // v1.rs (identical 1.10.5/1.11.0): service_account_id_unix_post :2037
    // (handle_idmaccountunixextend, AccountUnixExtend),
    // service_account_id_ssh_pubkeys_post :1689 (bare [tag, key]),
    // service_account_id_ssh_pubkeys_tag_delete :1829.
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'null' };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.extendServiceAccountUnix('svc ci', {});
    await w.Api.extendServiceAccountUnix('svc-ci', { gidnumber: 70100, shell: '/bin/sh' });
    await w.Api.extendServiceAccountUnix('svc-ci', { shell: '/usr/bin/nologin', bogus: 1 });
    await w.Api.addServiceAccountSshPublicKey('svc-ci', 'deploy', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISvc ci@deploy');
    await w.Api.deleteServiceAccountSshPublicKey('svc-ci', 'old key/1');
    assertEq(calls[0].url, 'https://idm.example.test/v1/service_account/svc%20ci/_unix', 'svc _unix URL encoded');
    assertEq(calls[0].method, 'POST', 'svc _unix method');
    assertEq(calls[0].body, '{}', 'svc enable without gid/shell');
    assertEq(calls[1].body, '{"gidnumber":70100,"shell":"/bin/sh"}', 'svc AccountUnixExtend body');
    assertEq(calls[2].body, '{"shell":"/usr/bin/nologin"}', 'unknown fields never sent (deny_unknown_fields)');
    assertEq(calls[3].url, 'https://idm.example.test/v1/service_account/svc-ci/_ssh_pubkeys', 'svc ssh POST URL');
    assertEq(calls[3].method, 'POST', 'svc ssh POST method');
    assertEq(calls[3].body, '["deploy","ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISvc ci@deploy"]', 'svc bare [tag, key] tuple');
    assertEq(calls[4].url, 'https://idm.example.test/v1/service_account/svc-ci/_ssh_pubkeys/old%20key%2F1', 'svc DELETE tag encoded');
    assertEq(calls[4].method, 'DELETE', 'svc ssh DELETE method');
    assertEq(calls[4].body, undefined, 'svc ssh DELETE has no body');
    assert(!calls.some((c) => c.method === 'GET'), 'the tag-less GET _ssh_pubkeys is never called');
  });

  await test('API client: ssh_publickey "tag: key" parsing + class helper', () => {
    // to_proto_string_clone_iter (valueset/ssh.rs:164) = format!("{tag}: {pk}").
    const p = env.Api.parseSshKeyValue('laptop: ssh-ed25519 AAAAC3Nz bob@laptop');
    assertEq(p.tag, 'laptop', 'tag before the first ": "');
    assertEq(p.key, 'ssh-ed25519 AAAAC3Nz bob@laptop', 'key after it');
    const c = env.Api.parseSshKeyValue('work: ssh-rsa AAAAB3Nz comment: with colon');
    assertEq(c.tag, 'work', 'split on the FIRST ": " only');
    assertEq(c.key, 'ssh-rsa AAAAB3Nz comment: with colon', 'comment colons survive');
    const u = env.Api.parseSshKeyValue('ssh-ed25519 AAAAC3Nz');
    assertEq(u.tag, null, 'no separator → untagged (cannot be deleted by tag)');
    assertEq(u.key, 'ssh-ed25519 AAAAC3Nz', 'untagged value kept whole');
    const entry = { attrs: { class: ['object', 'person', 'PosixAccount'], ssh_publickey: ['a: ssh-ed25519 AAAA1', 'b: ssh-ed25519 AAAA2'] } };
    const keys = env.Api.sshKeys(entry);
    assertEq(keys.length, 2, 'two keys parsed from the entry');
    assertEq(keys[1].tag, 'b', 'second tag');
    assert(env.Api.hasClass(entry, 'posixaccount'), 'class match is case-insensitive');
    assert(!env.Api.hasClass(entry, 'posixgroup'), 'absent class');
    assertEq(env.Api.sshKeys({ attrs: {} }).length, 0, 'no attribute → no keys');
  });

  await test('validation: POSIX gid ranges, login shell, SSH tag/key, private key, duplicate tag', () => {
    const V = env.Validation;
    // gidnumber.rs ranges: 1000–60000, 60578–61183, 65520–65533, 65536–2147483647.
    for (const ok of ['', '1000', '60000', '60578', '61183', '65520', '65533', '65536', '524288', '1879048192', '2147483647']) {
      assert(V.gidNumber(ok).ok, 'gid accepted: ' + ok);
    }
    for (const bad of ['999', '0', '60001', '60577', '61184', '65519', '65534', '65535', '2147483648', '-5', '12.5', 'abc', '1e4']) {
      assert(!V.gidNumber(bad).ok, 'gid rejected: ' + bad);
    }
    assertIncludes(V.gidNumber('65535').message, '65536–2147483647', 'range message lists the allowed ranges');
    assert(V.loginShell('').ok, 'empty shell = keep');
    assert(V.loginShell('/bin/bash').ok, 'absolute shell path');
    assert(!V.loginShell('bash').ok, 'relative shell rejected');
    assert(!V.loginShell('/bin/my shell').ok, 'whitespace rejected');
    assert(!V.loginShell('/bin/Bash').ok, 'uppercase rejected (server lowercases iutf8)');
    assert(!V.sshTag('').ok, 'tag required');
    assert(V.sshTag('work laptop').ok, 'plain tag');
    for (const bad of ['a:b', 'a/b', 'a\\b', 'line\nbreak', 'x'.repeat(65)]) assert(!V.sshTag(bad).ok, 'tag rejected: ' + JSON.stringify(bad));
    for (const ok of [
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq3 bob@laptop',
      'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ==',
      'ecdsa-sha2-nistp256 AAAAE2VjZHNh comment with spaces',
      'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5 yubikey',
      'sk-ecdsa-sha2-nistp256@openssh.com AAAAInNrLWVjZHNh',
      'ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjE=',
      'ssh-dss AAAAB3NzaC1kc3MAAACB old-host',
      'ssh-mldsa44-ed25519 AAAAE3NzaC1tbGRzYTQ0LWVkMjU1MTk= pq@laptop'
    ]) assert(V.sshPublicKey(ok).ok, 'public key accepted (sshkeys 0.4.0 KeyType::from_name): ' + ok.slice(0, 24));
    for (const pqCert of ['ssh-mldsa44-ed25519-cert AAAA x', 'ssh-mldsa44-ed25519-cert-v01@openssh.com AAAA x']) {
      assertEq(V.sshPublicKey(pqCert).message, env.t('validation.ssh.key.cert'), 'post-quantum certificate refused');
    }
    assert(!V.sshPublicKey('ssh-mldsa65-ed25519 AAAA').ok, 'other ML-DSA variants are unknown to the server');
    // Certificates resolve in from_name but are parsed with the plain-key
    // layout by PublicKey::from_string — refused with their own message.
    const cert = V.sshPublicKey('ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ= host-cert');
    assertEq(cert.message, env.t('validation.ssh.key.cert'), 'OpenSSH certificate refused');
    assert(!V.sshPublicKey('ssh-xmss@openssh.com AAAAFHNzaC14bXNz').ok, 'type unknown to sshkeys rejected');
    assert(!V.sshPublicKey('ssh-ed25519 AAAA===').ok, 'more than two padding characters rejected');
    assert(!V.sshPublicKey('').ok, 'key required');
    assert(!V.sshPublicKey('AAAAC3Nz no type').ok, 'missing key type rejected');
    assert(!V.sshPublicKey('ssh-ed25519 AAAA\nssh-ed25519 BBBB').ok, 'two lines rejected');
    const priv = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----';
    assertEq(V.sshPublicKey(priv).message, env.t('validation.ssh.key.private'), 'OpenSSH private key gets its own message');
    assert(V.looksLikePrivateKey('-----BEGIN RSA PRIVATE KEY-----'), 'PEM private key detected');
    assert(V.looksLikePrivateKey('PuTTY-User-Key-File-3: ssh-ed25519'), 'PuTTY private key detected');
    assert(!V.looksLikePrivateKey('ssh-ed25519 AAAA'), 'public key is not private');
    const good = { tag: 'desktop', key: 'ssh-ed25519 AAAAC3Nz' };
    assert(V.sshKeyForm(good, ['laptop']).ok, 'new tag accepted');
    const dup = V.sshKeyForm({ tag: ' laptop ', key: 'ssh-ed25519 AAAAC3Nz' }, ['laptop']);
    assert(!dup.ok && /already exists/.test(dup.errors.tag), 'duplicate tag blocked (server would silently ignore it)');
    assert(V.unixAccountForm({ gidnumber: '', shell: '' }).ok, 'empty POSIX form = server-derived gid');
    const bad = V.unixAccountForm({ gidnumber: '500', shell: 'zsh' });
    assert(!bad.ok && bad.errors.gidnumber && bad.errors.shell, 'both POSIX errors reported');
    assert(!V.unixGroupForm({ gidnumber: '65535' }).ok, 'group gid range enforced');
  });

  await test('403 toast: unix context names idm_unix_admins; read-only session still wins', () => {
    const toasts = [];
    const w = loadModules({
      document: {
        readyState: 'loading',
        addEventListener() {},
        createElement: () => ({
          setAttribute() {}, className: '',
          classList: { add() {}, remove() {} },
          set textContent(v) { toasts.push(v); },
          appendChild() {}, addEventListener() {}, style: {},
          parentNode: null, ownerDocument: null
        }),
        querySelector: () => null,
        body: { appendChild() {} }
      }
    });
    w.Store.setUser({ name: 'a', display_name: 'A', mail: '', roles: ['idm_unix_admins'], token: 't', authMethod: 'passkey' });
    w.Store.setWriteExpiry(Math.floor(Date.now() / 1000) + 600);
    w.Ui.handleError({ status: 403, message: '' }, 'unix');
    assert(toasts.some((m) => /idm_unix_admins/.test(m)), 'unix 403 explains the role, got: ' + JSON.stringify(toasts));
    toasts.length = 0;
    w.Store.setWriteExpiry(0);
    w.Ui.handleError({ status: 403, message: '' }, 'unix');
    assert(toasts.some((m) => /read-only/i.test(m)), 'read-only session: existing error.403.readonly path');
    assert(!toasts.some((m) => /idm_unix_admins/.test(m)), 'no role hint while the session is the cause');
  });

  await test('validation: oauth client / service account / api token forms', () => {
    const w = loadModules({});
    const V = w.Validation;
    assert(!V.oauthClientForm({ name: 'Bad Name', displayname: 'X', originLanding: 'https://a.example.test/' }).ok, 'id with caps rejected');
    assert(!V.oauthClientForm({ name: 'nc', displayname: 'X', originLanding: 'http://a.example.test/' }).ok, 'http landing rejected — Kanidm requires https');
    assert(!V.oauthClientForm({ name: 'nc', displayname: 'X', originLanding: 'not-a-url' }).ok, 'garbage landing rejected');
    assert(V.oauthClientForm({ name: 'nc', displayname: 'X', originLanding: 'https://a.example.test/cb' }).ok, 'https landing accepted');
    assert(!V.serviceAccountForm({ name: 'svc-ci', displayname: 'CI', entryManagedBy: '' }).ok, 'managed-by REQUIRED (server rejects empty)');
    assert(V.serviceAccountForm({ name: 'svc-ci', displayname: 'CI', entryManagedBy: 'svc-managers' }).ok, 'valid svc account form');
    assert(!V.apiTokenForm({ label: '', expiry: '' }).ok, 'token label required');
    assert(!V.apiTokenForm({ label: 'ci', expiry: 'next friday' }).ok, 'token expiry must be a real date when present');
    assert(V.apiTokenForm({ label: 'ci', expiry: '' }).ok, 'empty expiry = never expires (allowed)');
    assert(!V.tokenList('openid "profile"', 'scopes').ok, 'quote chars rejected in scope list');
    assert(V.tokenList('openid profile,email groups', 'scopes').ok, 'space/comma separated scopes ok');
    assertEq(V.parseTokenList('a b,c').length, 3, 'token list parser');
  });

  await test('validation: domain settings form', () => {
    const env = loadModules({});
    assert(env.Validation.domainSettingsForm({ domainDisplayName: 'Acme IdM' }).ok, 'plain name ok');
    assert(env.Validation.domainSettingsForm({ domainDisplayName: '' }).ok, 'empty = leave unset');
    assert(!env.Validation.domainSettingsForm({ domainDisplayName: 'x'.repeat(300) }).ok, 'overly long rejected');
  });

  await test('config: idleTimeoutMin parsing and clamping', () => {
    // Default = disabled.
    let w = loadModules({});
    assertEq(w.ShenaConfig.idleTimeoutMin(), 0, 'default 0 (disabled)');
    w.SHENASA_CONFIG.idleTimeoutMin = '30';
    assertEq(w.ShenaConfig.idleTimeoutMin(), 30, 'string minutes parsed');
    w.SHENASA_CONFIG.idleTimeoutMin = '99999';
    assertEq(w.ShenaConfig.idleTimeoutMin(), 1440, 'clamped at 24h');
    w.SHENASA_CONFIG.idleTimeoutMin = '-5';
    assertEq(w.ShenaConfig.idleTimeoutMin(), 0, 'negative means disabled');
    w.SHENASA_CONFIG.idleTimeoutMin = 'abc';
    assertEq(w.ShenaConfig.idleTimeoutMin(), 0, 'garbage means disabled');
    // Only allowed keys are persisted — idleTimeoutMin must be among them.
    w.ShenaConfig.save({ idleTimeoutMin: '15', sneakyKey: 'x' });
    const stored = JSON.parse(w.localStorage.getItem('shenasa.config'));
    assertEq(stored.idleTimeoutMin, '15', 'idle timeout persisted');
    assertEq(typeof stored.sneakyKey, 'undefined', 'unknown keys rejected');
    assertEq(typeof w.ShenaConfig.locale(), 'string', 'locale getter exists');
  });

  await test('config: rejects javascript/data/remote-http apiUrl and redirect', () => {
    const w = loadModules({});
    assert(w.ShenaConfig.isSafeHttpUrl('https://idm.example.com/v1'), 'https ok');
    assert(w.ShenaConfig.isSafeHttpUrl('http://localhost:8080/v1'), 'loopback http ok');
    assert(w.ShenaConfig.isSafeHttpUrl('http://127.0.0.1/v1'), '127.0.0.1 ok');
    assert(!w.ShenaConfig.isSafeHttpUrl('javascript:alert(1)'), 'javascript rejected');
    assert(!w.ShenaConfig.isSafeHttpUrl('data:text/html,x'), 'data rejected');
    assert(!w.ShenaConfig.isSafeHttpUrl('http://evil.example.com/v1'), 'remote http rejected');
    const merged = w.ShenaConfig.resolve({}, '?apiUrl=javascript:alert(1)&oidcRedirectUri=data:text/html,x');
    assertEq(merged.apiUrl, 'https://idm.example.com/v1', 'bad apiUrl falls back to default');
    assertEq(merged.oidcRedirectUri, 'https://idm.example.com/oauth2/redirect', 'bad redirect falls back');
    const q = w.ShenaConfig.parseQuery('?apiUrl=https://idm.test/v1&bad=%E0%A4%A');
    assertEq(q.apiUrl, 'https://idm.test/v1', 'valid pair kept beside a malformed one');
    assertEq(typeof q.bad, 'undefined', 'malformed percent-encoding dropped, no throw');
    assert(!w.Validation.serviceUrl('javascript:alert(1)', 'API').ok, 'serviceUrl rejects javascript');
    assert(w.Validation.serviceUrl('https://idm.example.com/v1', 'API').ok, 'serviceUrl accepts https');
  });

  await test('auth: SSO/logout refuse a non-http(s) origin', async () => {
    const w = loadModules({
      location: { origin: 'https://admin.example.test', assign() { throw new Error('must not navigate'); } }
    });
    w.SHENASA_CONFIG.apiUrl = 'javascript:alert(1)';
    let threw = null;
    try { await w.Auth.startSsoLogin(); } catch (e) { threw = e; }
    assert(threw && /https/i.test(threw.message), 'SSO start refuses javascript origin');
    w.Store.setUser({ name: 'a', roles: [], token: '', authMethod: 'sso' });
    const res = await w.Auth.signOut();
    assertEq(res.logoutUrl, null, 'logout URL suppressed for an unsafe origin');
  });

  await test('API client: empty mail PATCH is a purge array, not a skip', async () => {
    const calls = [];
    const w = loadModules({
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
      }
    });
    w.Store.user = { token: 'x' };
    w.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    await w.Api.updatePerson('alice', { mail: '' });
    const body = JSON.parse(calls[0].body);
    assert(Array.isArray(body.attrs.mail) && body.attrs.mail.length === 0,
      'empty mail serialises as [] (Kanidm attribute purge)');
  });

  await test('config: locale allow-list and sanitisation', () => {
    let w = loadModules({});
    assertEq(w.ShenaConfig.locale(), '', 'empty locale by default');
    // Saved like any other allowed key.
    w.ShenaConfig.save({ locale: 'de' });
    assertEq(JSON.parse(w.localStorage.getItem('shenasa.config')).locale, 'de', 'locale persisted');
    // Query/config values shaped like path traversal are dropped at load.
    w = loadModules({ location: { search: '?locale=..%2F..%2Fetc', hash: '', pathname: '/', href: 'http://localhost/' } });
    assertEq(w.ShenaConfig.locale(), '', 'traversal-shaped locale rejected');
    w = loadModules({ location: { search: '?locale=pt-BR', hash: '', pathname: '/', href: 'http://localhost/' } });
    assertEq(w.ShenaConfig.locale(), 'pt-BR', 'BCP-47 shaped locale accepted');
  });

  await test('api: in-flight GET de-duplication (no caching beyond flight)', async () => {
    const env = loadModules({});
    env.SHENASA_CONFIG.apiUrl = 'https://idm.example.test/v1';
    let fetches = 0;
    env.fetch = async () => {
      fetches++;
      return { status: 200, ok: true, statusText: 'OK', headers: { get: () => null }, text: async () => '[]' };
    };
    // Two concurrent identical GETs share ONE underlying fetch.
    await Promise.all([env.Api.listPeople(), env.Api.listPeople()]);
    assertEq(fetches, 1, 'concurrent identical GETs de-duplicated to one fetch');
    // After the first settles, the NEXT call is a real fetch again (cleared).
    await env.Api.listPeople();
    assertEq(fetches, 2, 'no caching beyond the in-flight window');
    // Writes are never de-duplicated.
    env.Store.setUser({ name: 'a', display_name: 'A', mail: '', roles: [], token: 't0k', authMethod: 'sso' });
    await Promise.allSettled([env.Api.listRecycled(), env.Api.listGroups()]);
    assertEq(fetches, 4, 'different endpoints run in parallel');
  });

  await test('deploy: security headers and no TLS verification bypass', () => {
    const caddy = readFile('deploy/Caddyfile.example');
    const nginx1 = readFile('deploy/nginx/single-origin.conf.example');
    const nginx2 = readFile('deploy/nginx/two-domain.conf.example');
    for (const [name, text] of [['Caddyfile', caddy], ['nginx single-origin', nginx1], ['nginx two-domain', nginx2]]) {
      const low = text.toLowerCase();
      assertIncludes(low, 'strict-transport-security', name + ' HSTS');
      assertIncludes(low, 'x-content-type-options', name + ' nosniff');
      assertIncludes(low, 'x-frame-options', name + ' frame deny');
      assertIncludes(low, 'referrer-policy', name + ' referrer policy');
      assertIncludes(low, 'permissions-policy', name + ' permissions policy');
      assertIncludes(low, 'content-security-policy', name + ' CSP');
    }
    // Clickjacking protection via the CSP HEADER (invalid inside <meta>).
    assertIncludes(caddy.toLowerCase(), "frame-ancestors 'none'", 'Caddy CSP header frame-ancestors');
    // No production config may disable TLS verification.
    const deployFiles = [
      'deploy/server.toml.example', 'deploy/docker-compose.yml', 'deploy/Caddyfile.example',
      'deploy/setup.sh', 'deploy/bootstrap.sh', 'deploy/seed.sh',
      'deploy/nginx/single-origin.conf.example', 'deploy/nginx/two-domain.conf.example'
    ];
    for (const f of deployFiles) {
      const text = readFile(f);
      if (/tls_insecure_skip_verify\s*=\s*true/i.test(text)) {
        throw new Error(`${f} enables tls_insecure_skip_verify`);
      }
    }
    const compose = readFile('deploy/docker-compose.yml');
    assertIncludes(compose, 'kanidm/server', 'compose uses real Kanidm image');
    // Docker Hub tags for kanidm/server have NO "v" prefix (verified against
    // the Docker Hub API: :1.10.5 exists, :v1.10.5 is HTTP 404). The tag
    // must be a concrete pinned release — never a bare/:latest/:devel drift
    // and never a nonexistent "vX.Y.Z" reference (F5 shipped this bug).
    const imgMatch = compose.match(/image:\s*kanidm\/server:([^\s"']+)/);
    assert(imgMatch, 'compose pins a kanidm/server tag');
    const imgTag = imgMatch[1];
    assert(/^\d+\.\d+\.\d+$/.test(imgTag), `compose tag "${imgTag}" is a pinned semver release`);
    assert(!/^v/.test(imgTag), `compose tag "${imgTag}" must not use the git-style "v" prefix (Docker Hub has none)`);
    assert(imgTag !== 'latest' && imgTag !== 'devel', 'compose tag is not a drifting channel');
    // The pinned release line must be one Shenasa declares support for —
    // parsed straight from js/store.js so the two can never drift apart.
    const storeSrc = readFile('js/store.js');
    const supBlock = storeSrc.match(/SUPPORTED_KANIDM:\s*\[\[([\s\S]*?)\]\]/);
    assert(supBlock, 'store.js exposes SUPPORTED_KANIDM');
    const supportedLines = [...supBlock[1].matchAll(/(\d+)\s*,\s*(\d+)/g)].map((m) => `${m[1]}.${m[2]}`);
    const pinnedLine = imgTag.split('.').slice(0, 2).join('.');
    assert(supportedLines.includes(pinnedLine),
      `compose pin ${imgTag} must sit on a supported Kanidm line (${supportedLines.join(' / ')})`);
    // setup.sh must structurally prevent Kanidm DOWNGRADES: refuse a pin
    // older than the deployed image, and diagnose the one-way-migration
    // crash loop on readiness timeout (MG0010DowngradeNotAllowed is the
    // exact upstream refusal, observed live: domain 15 → target 14).
    const setupSh = readFile('deploy/setup.sh');
    assertIncludes(setupSh, 'docker inspect', 'setup.sh reads the deployed image tag');
    assertIncludes(setupSh, 'sort -V', 'setup.sh semver-compares image tags');
    assertIncludes(setupSh, 'refusing to DOWNGRADE Kanidm', 'setup.sh aborts on an older image pin');
    assertIncludes(setupSh, 'MG0010DowngradeNotAllowed', 'setup.sh diagnoses the downgrade crash loop');
    assertIncludes(setupSh, 'upgrade-policy', 'setup.sh references the upstream upgrade policy');
    assertIncludes(setupSh, 'refusing to SKIP a Kanidm release', 'setup.sh aborts when a minor release would be skipped');
    // The SPA uses relative asset paths, so every single-origin config must
    // redirect the exact path /admin to /admin/ — otherwise the login page
    // renders blank (assets resolve to /js/... and 404 on the Kanidm proxy).
    // Regression: observed live on the first single-origin deployment.
    const singleOrigin = [
      ['setup.sh (generated Caddyfile)', setupSh],
      ['Caddyfile.example', caddy],
      ['nginx single-origin', nginx1]
    ];
    for (const [name, text] of singleOrigin) {
      assert(/redir \/admin \/admin\/ 308|return 301 \/admin\//.test(text),
        `${name} redirects /admin -> /admin/`);
    }
    assert(!/@admin path \/admin\s/.test(setupSh),
      'setup.sh must not serve the SPA on the exact /admin path (no trailing slash)');
    // v1.3 CSP tightening: every served CSP uses style-src 'self' with NO
    // unsafe-inline — inline styles must have been fully eliminated.
    for (const [cspName, cspText] of [
      ['setup.sh (generated Caddyfile)', setupSh], ['Caddyfile.example', caddy],
      ['Caddyfile.ui', readFile('deploy/Caddyfile.ui')],
      ['nginx single-origin', nginx1], ['nginx two-domain', nginx2]
    ]) {
      assertIncludes(cspText, "style-src 'self'", cspName + ' style-src self');
      assert(cspText.indexOf('unsafe-inline') < 0, cspName + ' has no unsafe-inline');
    }
    for (const f of JS_FILES) {
      const src = readFile(path.join('js', f));
      assert(src.indexOf('style="') < 0, f + ' builds no style= attributes');
      assert(!/setAttribute\(['"]style['"]/.test(src), f + ' no setAttribute(style)');
      assert(!/\.style\.cssText\s*=/.test(src), f + ' no cssText assignment');
    }
    const serverToml = readFile('deploy/server.toml.example');
    assertIncludes(serverToml, 'tls_chain', 'server.toml TLS chain');
    assertIncludes(serverToml, 'bindaddress', 'server.toml bind address');
  });

  await test('index.html: CSP, script order, no inline scripts', () => {
    const html = readFile('index.html');
    assertIncludes(html, "script-src 'self'", 'CSP script-src self');
    // frame-ancestors is invalid in <meta> CSP (browsers warn + ignore);
    // it must instead come from the HTTP header in the deploy configs.
    const m = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    assert(m, 'meta CSP present');
    assert(m[1].indexOf('frame-ancestors') < 0, 'no frame-ancestors in the meta CSP value');
    assertIncludes(html, "img-src 'self' data:", 'CSP img-src allows data: QR');
    assertIncludes(m[1], "style-src 'self'", 'style-src locked to self');
    assertNotIncludes(m[1], 'unsafe-inline', 'v1.3: no unsafe-inline anywhere in the CSP');
    assertNotIncludes(html, 'style="', 'no inline style attributes in markup');
    assertNotIncludes(html.toLowerCase(), '<style', 'no <style> element');
    for (const f of JS_FILES) assertIncludes(html, `src="js/${f}"`, `references js/${f}`);
    assertIncludes(html, 'href="css/styles.css"', 'references styles.css');
    const scripts = [...html.matchAll(/<script src="js\/([a-z]+\.js)"><\/script>/g)].map((m) => m[1]);
    assert(scripts.indexOf('config.js') < scripts.indexOf('api.js'), 'config before api');
    assert(scripts.indexOf('ui.js') < scripts.indexOf('pages.js'), 'ui before pages');
    assert(scripts.indexOf('pages.js') < scripts.indexOf('app.js'), 'pages before app');
  });

  await test('CI: shell scripts run under bash; integration image pinned', () => {
    // Ubuntu's sh is dash and aborts on `set -o pipefail` — bash-only
    // scripts must be invoked with bash explicitly (this exact bug kept
    // the real integration suite from ever executing before v1.1.0;
    // observed on the first GitHub CI run: "Illegal option -o pipefail").
    const ci = readFile('.github/workflows/ci.yml');
    assert(!/run:\s*sh\s+\S+\.sh/.test(ci), 'CI never invokes .sh scripts via sh (dash)');
    assertIncludes(ci, 'bash test/integration.sh', 'CI runs the integration suite via bash');
    const it = readFile('test/integration.sh');
    assertIncludes(it, '#!/usr/bin/env bash', 'integration.sh declares bash');
    assertIncludes(it, 'set -euo pipefail', 'integration.sh uses pipefail (bash-only)');
    const img = it.match(/SHENASA_IT_IMAGE:-kanidm\/server:([^}\s]+)\}/);
    assert(img, 'integration.sh exposes a default Kanidm image');
    assert(/^\d+\.\d+\.\d+$/.test(img[1]), `integration default image is a pinned release (${img[1]}), never :latest`);
    // CI matrix: pinned releases only, and every Kanidm line the UI declares
    // as supported is really exercised (the docs once claimed more).
    const matrix = ci.match(/^\s*kanidm: \[([^\]]+)\]/m);
    assert(matrix, 'CI runs the integration suite on a matrix of Kanidm versions');
    const ciTags = matrix[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
    for (const tag of ciTags) assert(/^\d+\.\d+\.\d+$/.test(tag), `CI Kanidm tag "${tag}" is a pinned release`);
    assertIncludes(ci, 'SHENASA_IT_IMAGE: kanidm/server:${{ matrix.kanidm }}', 'the matrix selects the server image');
    const ciLines = ciTags.map((t) => t.split('.').slice(0, 2).join('.'));
    for (const [major, minor] of loadModules({}).Store.SUPPORTED_KANIDM) {
      assert(ciLines.includes(`${major}.${minor}`), `supported Kanidm ${major}.${minor} is covered by CI (${ciTags.join(', ')})`);
    }
    // Create envelope verified against libs/client/src/oauth.rs — attrs are
    // name/displayname/oauth2_rs_origin_landing; the internal class attr
    // (oauth2_rs_name) is rejected by the schema on create. Match the
    // attribute-usage shape only (comments above may name it in prose).
    assert(!/oauth2_rs_name\s*:/.test(it), 'integration.sh must not send oauth2_rs_name on create');
    assertIncludes(it, '_scopemap/', 'integration.sh grants scopes via the dedicated endpoint');
    assertIncludes(it, '/oauth2/_basic', 'integration.sh creates a basic (confidential) client');
    assertIncludes(it, '_basic_secret', 'integration.sh reads the generated basic secret');
  });

  await test('CI: no bare "! command" in workflows and scripts (bash -e ignores its failure)', () => {
    const files = ['.github/workflows/ci.yml', '.github/workflows/release.yml', 'deploy/setup.sh', 'deploy/bootstrap.sh',
      'deploy/seed.sh', 'test/integration.sh', 'scripts/build-release.sh', 'scripts/check-secrets.sh'];
    const bare = /^\s*(?:-\s+)?(?:run:\s*)?!\s+(?!.*(?:\|\||&&))/;
    assert(bare.test("          ! grep -q x file"), 'the pattern finds the defect');
    for (const f of files) {
      readFile(f).split(/\r?\n/).forEach((line, i) => assert(!bare.test(line), `${f}:${i + 1} ignores the result: ${line.trim()}`));
    }
    assertIncludes(readFile('.github/workflows/ci.yml'), 'run: bash scripts/check-secrets.sh', 'CI runs the secrets check');
  });

  await test('release: draft only, minimal permissions, and a zip that leaves js/config.js alone', () => {
    const rel = readFile('.github/workflows/release.yml');
    assertIncludes(rel, "tags: ['v*']", 'runs on version tags');
    assert(!/branches:|pull_request|workflow_dispatch/.test(rel), 'and on nothing else');
    assertIncludes(rel, 'gh release create "$GITHUB_REF_NAME" --draft', 'the release is a draft');
    assertIncludes(rel, '*-*) flags+=(--prerelease)', 'a version with "-" is a pre-release');
    assert(/^permissions: \{\}$/m.test(rel), 'no permission by default');
    assertEq((rel.match(/: write$/gm) || []).length, 2, 'two write permissions: packages (image) and contents (draft)');
    assertIncludes(rel, 'uses: ./.github/workflows/ci.yml', 'a tag runs the same checks as CI');
    assertIncludes(rel, 'ghcr.io/fdalcol/kanidash-ui', 'image name');
    assert(!/:latest/.test(rel), 'no drifting :latest image tag');
    const build = readFile('scripts/build-release.sh');
    assertIncludes(build, '--force-remove js/config.js', 'js/config.js is left out of the zip');
    for (const f of ['deploy/setup.sh', 'deploy/Dockerfile.ui']) {
      assertIncludes(readFile(f), 'js/config.example.js', f + ' works from the zip too');
    }
  });

  await test('privacy: no private deployment identifiers in shipped sources', () => {
    // Nothing in the public repo may name a real deployment (internal
    // domains, hostnames); shipped defaults use *.example.com placeholders.
    const files = ['index.html', 'README.md', 'SECURITY.md', 'CHANGELOG.md', 'css/styles.css',
      'deploy/setup.sh', 'deploy/bootstrap.sh', 'deploy/seed.sh', 'deploy/README.md',
      'deploy/docker-compose.yml', 'deploy/server.toml.example', 'deploy/Caddyfile.example',
      'deploy/Caddyfile.ui', 'deploy/Dockerfile.ui',
      'deploy/nginx/single-origin.conf.example', 'deploy/nginx/two-domain.conf.example',
      'js/host-enroll.sh', 'docs/ROADMAP.md', 'docs/USER-GUIDE.md', 'docs/APPS.md',
      'docs/GITHUB-RELEASE-v1.3.0.md', 'docs/RELEASE-NOTES-v1.3.0.md'].concat(JS_FILES.map((f) => 'js/' + f));
    for (const f of files) {
      const m = readFile(f).match(/avvalman|fastcreate/i);
      if (m) throw new Error(`${f} leaks a private deployment identifier: "${m[0]}"`);
    }
    const cfg = readFile('js/config.js');
    assertIncludes(cfg, "apiUrl: 'https://idm.example.com/v1'", 'config.js default apiUrl is the example placeholder');
    assertIncludes(cfg, "oidcRedirectUri: 'https://idm.example.com/oauth2/redirect'", 'config.js default redirect is the example placeholder');
  });

  await test('source: English-only (no Persian characters)', () => {
    for (const f of ['index.html', 'css/styles.css', ...JS_FILES.map((x) => 'js/' + x),
      'README.md', 'deploy/README.md']) {
      const text = readFile(f);
      const m = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/.exec(text);
      if (m) throw new Error(`${f} contains Persian/Arabic character U+${m[0].charCodeAt(0).toString(16)}`);
    }
  });

  const HOST_GROUP = { uuid: '00000000-1111-4222-8333-444444444444', name: 'linux_users', gid: '20003' };
  const hostVariants = HOST_SCRIPTS.variants('https://idm.example.com', HOST_GROUP);

  await test('host script: every combination fills in its settings and nothing else', () => {
    const template = HOST_SCRIPTS.template().replace(/\r\n/g, '\n');
    const split = (s) => /^([\s\S]*# >>> settings\n)([\s\S]*)(# <<< settings\n[\s\S]*)$/.exec(s);
    const base = split(template);
    const names = base[2].match(/^[A-Z_]+(?==)/gm).join();
    assertEq(hostVariants.length, 8, 'mode x SSH passwords x sudo');
    for (const v of hostVariants) {
      const out = split(env.HostScript.build(template.replace(/\n/g, '\r\n'), v.options));
      assertEq(out[1] + out[3], base[1] + base[3], v.name + ': the rest of the script is the template, without CR');
      assertEq(out[2].match(/^[A-Z_]+(?==)/gm).join(), names, v.name + ': same settings as the template');
      const has = (line) => assertIncludes('\n' + out[2], '\n' + line + '\n', v.name);
      const key = v.name.startsWith('key-');
      const noSsh = v.name.includes('-nosshpw-');
      const sudo = v.name.endsWith('-sudo');
      has("KANIDM_URL='https://idm.example.com'");
      has(`ACCESS_MODE='${key ? 'key' : 'password'}'`);
      has(`DISABLE_SSH_PASSWORDS='${noSsh ? 'yes' : 'no'}'`);
      has(`SUDO_GID='${sudo ? '20003' : ''}'`);
      has(`SUDO_GROUP_NAME='${sudo ? 'linux_users' : ''}'`);
      has("LOGIN_GROUPS=('" + v.options.groups.map((g) => g.uuid).join("' '") + "')");
      has("LOGIN_GROUP_NAMES=('" + v.options.groups.map((g) => g.name).join("' '") + "')");
      has(`DEFAULT_SHELL='${v.options.shell}'`);
      has(`HOME_ATTR='${v.options.homeAttr}'`);
      has(`HOME_ALIAS='${v.options.homeAlias}'`);
      has(`NAME_FORMAT='${noSsh ? 'name' : 'spn'}'`);
      has(`USE_ETC_SKEL='${sudo ? 'yes' : 'no'}'`);
    }
  });

  await test('host script: hostile values are refused, and quoted if they got through', () => {
    const hostile = HOST_SCRIPTS.HOSTILE.concat(['a\nb', 'x\u0000']);
    const good = hostVariants[1].options;
    assert(env.HostScript.validate(good).ok, 'control: the options are valid');
    for (const value of hostile) {
      const cases = {
        serverUrl: 'https://idm.example.com' + (value || '/'), mode: value, shell: value === '' ? '' : '/bin/' + value,
        homeAttr: value, homeAlias: value, nameFormat: value,
        groups: [Object.assign({}, HOST_GROUP, { name: value })],
        sudoGroup: Object.assign({}, HOST_GROUP, { gid: value })
      };
      for (const field of Object.keys(cases)) {
        // Plain characters in a path and in a host name, not dangerous ones.
        if (value === '-n' && (field === 'shell' || field === 'serverUrl')) continue;
        const o = Object.assign({}, good, { [field]: cases[field] });
        assert(env.HostScript.validate(o).errors[field], field + ' refuses ' + JSON.stringify(value));
        let built = true;
        try { env.HostScript.build(HOST_SCRIPTS.template(), o); } catch (e) { built = false; }
        assert(!built, 'no script for ' + field + ' ' + JSON.stringify(value));
      }
      if (/[\n\u0000]/.test(value)) continue;
      const q = env.HostScript.quote(value);
      assert(/^'[^']*'(\\''[^']*')*$/.test(q), 'only whole single-quoted parts: ' + q);
      assertEq(q.slice(1, -1).replace(/'\\''/g, "'"), value, 'the value is unchanged');
    }
    assert(!env.HostScript.validate(Object.assign({}, good, { groups: [] })).ok, 'at least one group');
    assert(env.HostScript.validate(Object.assign({}, good, { nameFormat: 'uuid' })).errors.nameFormat, 'names are name or spn');
    assertIncludes(env.HostScript.build(HOST_SCRIPTS.template(), Object.assign({}, good, { useEtcSkel: "yes'; id" })),
      "\nUSE_ETC_SKEL='no'\n", 'only true turns /etc/skel on');
    assert(!env.HostScript.validate(Object.assign({}, good, { groups: [{ uuid: "x'", name: 'ok' }] })).ok, 'group id checked');
    assert(!env.HostScript.validate(Object.assign({}, good, { serverUrl: 'http://idm.example.com' })).ok, 'https only');
    assert(!env.HostScript.validate(Object.assign({}, good, { sudoGroup: { name: 'a', gid: '61500' } })).ok, 'system number refused');
    for (const bad of ['<!DOCTYPE html>', '#!/usr/bin/env bash\n', HOST_SCRIPTS.template().replace('# <<< settings', '')]) {
      let error = '';
      try { env.HostScript.build(bad, good); } catch (e) { error = e.message; }
      assertIncludes(error, 'js/host-enroll.sh', 'a wrong template is refused');
    }
  });

  await test('host script: safety rules of the template', () => {
    const s = HOST_SCRIPTS.template();
    assertIncludes(s, 'AuthorizedKeysCommand $KEYS_COMMAND %U', 'user number, not name');
    assertIncludes(s, "KEYS_COMMAND='/usr/sbin/kanidm_ssh_authorizedkeys'", 'through kanidm-unixd');
    assertNotIncludes(s, 'authorizedkeys_direct', 'never the direct variant');
    assertNotIncludes(s, 'NOPASSWD', 'sudo always asks');
    assertIncludes(s, 'EA20E95D68A65191FE8CE79576CC814060B23E66', 'repository key pinned');
    assertIncludes(s, 'signed-by=$KEYRING', 'key valid for this repository only');
    assert(!/rm -[a-z]*r[a-z]* ["']?\/(run|etc|usr|var)/.test(s), 'no recursive removal of system folders');
    assertNotIncludes(s, '$KANIDM_URL/status', '/status does not carry the server version');
    assert(!/--(skip|force|no-check|ignore)/.test(s.replace(/--force-conf(def|old)/g, '')), 'no option skips a check');
    assert(!/systemctl stop ssh/.test(s), 'the SSH server is never stopped');
    const apply = /\napply_ssh\(\) \{\n([\s\S]*?)\n\}\n/.exec(s.replace(/\r\n/g, '\n'))[1];
    assert(/if unit_active ssh\.socket; then[\s\S]*systemctl restart ssh\.service[\s\S]*elif[\s\S]*systemctl reload ssh\.service/.test(apply),
      'SSH: restart with ssh.socket, reload without');
    assertEq(s.split('systemctl restart ssh').length, 2, 'SSH is restarted in that place only');
    assertIncludes(s, 'KillMode', 'a restart must keep the open sessions');
    assert(!/curl [^\n]*(-k\b|--insecure)/.test(s), 'TLS is always verified');
    assertIncludes(s, '{"init":"anonymous"}', 'only the public anonymous account');
  });

  // ------------------------------------------------------------------
  // DOM tests (jsdom)
  // ------------------------------------------------------------------
  let JSDOM = null;
  try {
    ({ JSDOM } = require('jsdom'));
  } catch (e) {
    console.log('\njsdom not installed — DOM suite skipped (run `npm install`).');
    for (const n of ['login screen', 'dashboard charts', 'nav real endpoints', 'settings gating',
      'users list + RBAC gating', 'groups list', 'profile', 'recycle bin', 'sessions UAT',
      'settings no-mock', 'XSS inert injection', 'bulk add-to-group', 'bulk expiry',
      'groups membership CSV import', 'reports page', 'reports pure helpers',
      'perf 5k directory', 'a11y shell landmarks', 'locale packs',
      'user detail POSIX card', 'user detail SSH keys card', 'user detail POSIX/SSH read-only',
      'group detail POSIX row', 'service account POSIX/SSH cards', 'service account POSIX/SSH read-only',
      'group detail service-account members', 'group detail service-account listing denied',
      'dashboard service-account + POSIX cards', 'dashboard service-account list denied',
      'dashboard members-per-group bars', 'dashboard members-per-group empty',
      'settings compatibility check', 'settings compatibility check abort',
      'enroll page script', 'enroll page gating', 'enroll page errors']) skip(n, 'jsdom missing');
  }

  if (JSDOM) {
    console.log('\nDOM tests (jsdom)\n-----------------');

    const fakePeople = [
      { attrs: { name: ['alice'], displayname: ['Alice Admin'], mail: ['alice@example.test'], uuid: ['u1'], memberof: ['idm_admins@idm.example.test'], passkeys: ['pk-a'] } },
      { attrs: { name: ['bob'], displayname: ['Bob Bystander'], mail: ['bob@example.test'], uuid: ['u2'], memberof: ['staff@idm.example.test'], account_expire: ['2020-01-01T00:00:00Z'] } },
      { attrs: { name: ['carol'], displayname: ['<img src=x onerror=window.__pwned=1>'], mail: ['carol@example.test'], uuid: ['u3'], account_valid_from: ['2999-01-01T00:00:00Z'] } },
      { attrs: { name: ['dave'], displayname: ['=cmd|/c calc'], mail: ['dave@example.test'], uuid: ['u4'] } }
    ];
    const fakeGroups = [
      { attrs: { name: ['idm_admins'], member: ['alice@idm.example.test'] } },
      { attrs: { name: ['staff'], description: ['Staff team group'], member: ['alice@idm.example.test', 'bob@idm.example.test', 'team@idm.example.test'], entry_managed_by: ['idm_access_control_admins@idm.example.test'] } },
      { attrs: { name: ['team'], member: ['carol@idm.example.test'] } }
    ];
    const fakeRecycled = [
      { attrs: { name: ['old-bob'], uuid: ['11111111-2222-3333-4444-555555555555'], class: ['person', 'account', 'recycled', 'object'] } },
      { attrs: { uuid: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'], class: ['group', 'recycled', 'object'] } }
    ];
    const fakeUat = {
      session_id: 'sess-uuid-1', spn: 'alice@idm.example.test', displayname: 'Alice Admin',
      issued_at: '2026-08-01T10:00:00Z', expiry: '2026-08-01T14:00:00Z', purpose: 'ReadWrite'
    };
    const fakeClients = [
      { attrs: { name: ['nextcloud'], displayname: ['Nextcloud Files'], uuid: ['u-nc'],
        class: ['object', 'oauth2_resource_server', 'oauth2_resource_server_basic'],
        oauth2_rs_origin_landing: ['https://cloud.example.test/login'],
        oauth2_strict_redirect_uri: ['true'],
        oauth2_rs_origin: ['https://cloud.example.test/login'],
        oauth2_rs_scope_map: ['it-team: [openid, profile, email]'],
        oauth2_rs_claim_map: ['department: it-team: [engineering platform]'] } },
      { attrs: { name: ['wiki'], displayname: ['Wiki'], uuid: ['u-wk'],
        class: ['object', 'oauth2_resource_server'],
        oauth2_rs_origin_landing: ['https://wiki.example.test/'] } }
    ];
    const fakeSvcAccounts = [
      { attrs: { name: ['svc-ci'], displayname: ['CI Deployer'], entry_managed_by: ['svc-managers'], uuid: ['u-svc'] } }
    ];
    const fakeApiTokens = [
      { token_id: 'tok-1', label: 'ci', issued_at: 1700000000, expiry: null, purpose: 'readwrite' },
      { token_id: 'tok-2', label: 'poll', issued_at: 1700000001, expiry: 1893456000, purpose: 'readonly' }
    ];
    const fakeCredStatus = {
      creds: [
        { uuid: 'c1111111-2222-3333-4444-555555555555', type_: 'Password' },
        { uuid: 'c2222222-2222-3333-4444-555555555555', type_: { Passkey: ['MacBook Touch ID', 'YubiKey 5'] } },
        { uuid: 'c3333333-2222-3333-4444-555555555555', type_: { PasswordMfa: [['authenticator'], [], 3] } }
      ]
    };
    const calls = { revived: [], api: [], memberAdds: [], memberBulk: [], memberRemoves: [], personPatch: [], domainAttrs: [], oauthCreate: [], oauthUpdate: [], oauthSecret: [] };
    function makeFakeApi() {
      return {
        attr: (e, n) => (e && e.attrs && e.attrs[n] ? e.attrs[n][0] : undefined),
        attrs: (e, n) => (e && e.attrs && e.attrs[n] ? e.attrs[n] : []),
        accountStatus: (p) => (env.Api ? env.Api.accountStatus(p) : 'active'),
        accountActive: () => true,
        stats: async () => ({
          totalUsers: fakePeople.length, totalGroups: fakeGroups.length,
          activeUsers: 1, passkeyOnlyUsers: 0, people: fakePeople, groups: fakeGroups
        }),
        analytics: async () => ({
          membersPerGroup: env.Api.membersPerGroup(fakeGroups),
          passkeyUsers: 1, totalUsers: fakePeople.length, passkeyAdoption: 33
        }),
        listPeople: async () => fakePeople,
        listGroups: async () => fakeGroups,
        getPerson: async (n) => fakePeople.find((p) => p.attrs.name[0] === n),
        getGroup: async (n) => fakeGroups.find((g) => g.attrs.name[0] === n),
        // REAL shape of Kanidm 1.10 whoami: WhoamiResponse { youare: Entry }.
        getSelf: async () => ({ youare: fakePeople[0] }),
        listRecycled: async () => fakeRecycled,
        reviveRecycled: async (uuid) => { calls.revived.push(uuid); return {}; },
        getSelfUat: async () => fakeUat,
        createPerson: async (d) => d,
        updatePerson: async (n, d) => { calls.personPatch.push([n, d]); return {}; },
        deletePerson: async () => null,
        addGroupMember: async (g, m) => { calls.memberAdds.push([g, m]); return null; },
        addGroupMembers: async (g, ms) => { calls.memberBulk.push([g, ms]); return null; },
        removeGroupMembers: async (g, ms) => { calls.memberRemoves.push([g, ms]); return null; },
        removePersonFromGroup: async () => null,
        addPersonToGroup: async (p, g) => { calls.memberAdds.push([g, p]); return null; },
        resetPassword: async () => ({ token: 'it-token-123' }),
        getCredentialStatus: async () => fakeCredStatus,
        getDomainAttr: async () => null,
        putDomainAttr: async (a, v) => { calls.domainAttrs.push([a, v]); return {}; },
        removeGroupMember: async () => null,
        // v1.1: apps / service accounts / domain fixtures
        // REAL shape: Vec<ProtoEntry> with one entry (v1.rs domain_get).
        getDomain: async () => [{ attrs: { name: ['domain_local'], domain_name: ['idm.example.test'], domain_display_name: ['Example IdM'], domain_allow_account_recovery: ['true'] } }],
        listOauth2Clients: async () => fakeClients,
        getOauth2Client: async (n) => fakeClients.find((c) => c.attrs.name[0] === n),
        getOauth2BasicSecret: async (n) => { calls.oauthSecret.push(n); return 'BASIC-SECRET-123'; },
        setOauth2ScopeMap: async () => ({}),
        deleteOauth2ScopeMap: async () => null,
        setOauth2SupScopeMap: async () => ({}),
        deleteOauth2SupScopeMap: async () => null,
        setOauth2ClaimMap: async () => ({}),
        deleteOauth2ClaimMap: async () => null,
        createOauth2PublicClient: async (d) => {
          calls.oauthCreate.push(['public', d]);
          fakeClients.push({ attrs: {
            name: [d.name], displayname: [d.displayname],
            class: ['object', 'oauth2_resource_server'],
            oauth2_rs_origin_landing: [d.originLanding],
            oauth2_strict_redirect_uri: ['true']
          } });
          return {};
        },
        createOauth2BasicClient: async (d) => {
          calls.oauthCreate.push(['basic', d]);
          fakeClients.push({ attrs: {
            name: [d.name], displayname: [d.displayname],
            class: ['object', 'oauth2_resource_server', 'oauth2_resource_server_basic'],
            oauth2_rs_origin_landing: [d.originLanding],
            oauth2_rs_basic_secret: ['hidden'],
            oauth2_strict_redirect_uri: ['true']
          } });
          return {};
        },
        updateOauth2Client: async (n, a) => { calls.oauthUpdate.push([n, a]); return {}; },
        deleteOauth2Client: async () => null,
        listServiceAccounts: async () => fakeSvcAccounts,
        getServiceAccount: async (n) => fakeSvcAccounts.find((s) => s.attrs.name[0] === n),
        createServiceAccount: async (d) => d,
        deleteServiceAccount: async () => null,
        listApiTokens: async () => fakeApiTokens,
        generateApiToken: async () => 'FULL-TOKEN-XYZ',
        deleteApiToken: async () => null
      };
    }

    function makeDom(userRoles) {
      const dom = new JSDOM(readFile('index.html'), {
        url: 'https://shenasa.example.test/admin/?apiUrl=https://idm.example.test/v1',
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      const w = dom.window;
      w.HTMLElement.prototype.scrollIntoView = w.HTMLElement.prototype.scrollIntoView || function () {};
      if (!w.matchMedia) w.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
      for (const f of JS_FILES) w.eval(readFile(path.join('js', f)));
      w.Api = Object.assign({}, w.Api, makeFakeApi());
      if (userRoles) {
        w.Store.setUser({
          name: 'alice', display_name: 'Alice Admin', mail: 'alice@example.test',
          roles: userRoles, token: 'test-token', authMethod: 'sso'
        });
      } else {
        w.Store.clear();
      }
      return dom;
    }

    await test('login screen: SSO + passkey buttons, no demo form, no language toggle', () => {
      const dom = makeDom(null);
      const w = dom.window;
      w.App.renderLogin();
      const login = w.document.getElementById('login-root');
      const ssoBtn = login.querySelector('[data-login-sso]');
      const pkBtn = login.querySelector('[data-login-passkey]');
      assert(ssoBtn, 'SSO button present');
      assertIncludes(ssoBtn.textContent, 'Sign in with SSO', 'SSO label');
      assert(pkBtn, 'passkey button present');
      assertIncludes(pkBtn.textContent, 'Sign in with passkey', 'passkey label');
      assert(!login.querySelector('input[type=password]'), 'no password form');
      assert(!login.querySelector('input[type=text][name=username]'), 'no local username form');
      assertNotIncludes(login.innerHTML.toLowerCase(), 'demo', 'no demo mode');
      assert(!login.querySelector('select'), 'no language/mock selector in login');
      const issuer = login.querySelector('.login-issuer code');
      assert(issuer, 'issuer shown');
      assertEq(issuer.textContent, 'https://idm.example.test', 'issuer is origin root (no /v1)');
      dom.window.close();
    });

    await test('login: passkey step asks for the account name', () => {
      const dom = makeDom(null);
      const w = dom.window;
      // The harness env has no WebAuthn, so enable it like a real browser.
      w.PublicKeyCredential = function () {};
      w.isSecureContext = true;
      w.App.renderLogin();
      const login = w.document.getElementById('login-root');
      const pkBtn = login.querySelector('[data-login-passkey]');
      assert(pkBtn && !pkBtn.disabled, 'passkey button enabled with WebAuthn present');
      pkBtn.click();
      const form = login.querySelector('[data-passkey-form]');
      assert(form, 'username step appears after clicking passkey');
      const input = form.querySelector('#login-pk-username');
      assert(input, 'account-name input rendered');
      assert(!login.querySelector('[data-login-sso]'), 'SSO button swapped out during passkey step');
      const back = form.querySelector('[data-passkey-back]');
      assert(back, 'back button present');
      back.click();
      assert(login.querySelector('[data-login-sso]'), 'back returns to SSO/passkey buttons');
      assert(login.querySelector('[data-login-passkey]'), 'passkey button restored');
      dom.window.close();
    });

    await test('shell becomes visible after sign-in (no white page)', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(20);
      const app = w.document.getElementById('app-root');
      const login = w.document.getElementById('login-root');
      assert(app.innerHTML.length > 100, 'shell rendered');
      assert(!app.classList.contains('hidden'), 'app-root must NOT stay hidden after sign-in');
      assert(login.classList.contains('hidden'), 'login-root hidden while signed in');
      // Session write-scope chip: interactive session = read-only, so the
      // unlock button is visible in the top bar...
      const chip = w.document.querySelector('[data-scope-chip]');
      assert(chip, 'scope chip rendered in top bar');
      assertIncludes(chip.textContent, 'Unlock write access', 'read-only chip offers step-up');
      // ...and after a simulated step-up grant it flips to the r/w state.
      w.Store.setWriteExpiry(Math.floor(Date.now() / 1000) + 600);
      w.App.route();
      await sleep(20);
      const chip2 = w.document.querySelector('[data-scope-chip]');
      assertIncludes(chip2.textContent, 'Writes until', 'r/w chip shows the window end');
      assert(!w.document.querySelector('[data-stepup]'), 'no unlock button while writable');
      dom.window.close();
    });

    await test('dashboard: stat cards and SVG charts render', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(20);
      const view = w.document.getElementById('view');
      assertEq(view.querySelectorAll('.stat-card').length, 7,
        'seven stat cards (4 stats + service accounts + POSIX accounts + domain card from GET /v1/domain)');
      assert(view.querySelectorAll('.chart svg').length >= 3, 'pie + bar list + ring charts');
      assertIncludes(view.innerHTML, 'Your roles', 'roles card');
      assertIncludes(view.innerHTML, 'idm_admins', 'role chip');
      // Audit is documented as server-log-only (Kanidm 1.10 has no audit API)
      assertIncludes(view.innerHTML, 'Audit logs', 'audit-logs info card');
      assertIncludes(view.innerHTML, 'docker logs', 'points to the server log');
      dom.window.close();
    });

    // Feeds the dashboard the real membersPerGroup() over custom groups.
    function dashWithGroups(groups) {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.Api.analytics = async () => ({
        membersPerGroup: env.Api.membersPerGroup(groups),
        passkeyUsers: 1, totalUsers: fakePeople.length, passkeyAdoption: 33
      });
      w.location.hash = '#/dashboard';
      w.App.route();
      return dom;
    }
    function groupChartCard(w) {
      return Array.from(w.document.querySelectorAll('#view .card'))
        .find((c) => c.textContent.indexOf('Direct members per group') >= 0);
    }

    await test('dashboard: members-per-group bars — names, builtin excluded, top 8, links', async () => {
      const groups = [
        { attrs: { name: ['idm_admins'], class: ['builtin', 'group', 'object'], uuid: ['00000000-0000-0000-0000-000000000001'],
          member: Array.from({ length: 50 }, (_, i) => 'u' + i) } },
        { attrs: { name: ['idm_all_persons'], class: ['group', 'object'], uuid: ['00000000-0000-0000-0000-000000000035'],
          member: Array.from({ length: 40 }, (_, i) => 'u' + i) } }
      ];
      for (let i = 1; i <= 10; i++) {
        groups.push({ attrs: { name: ['team-' + String(i).padStart(2, '0')], class: ['group', 'object'],
          uuid: ['a1b2c3d4-0000-4000-8000-0000000000' + String(i).padStart(2, '0')],
          member: Array.from({ length: i }, (_, k) => 'm' + k) } });
      }
      groups.push({ attrs: { name: ['a&b <x>'], class: ['group'], uuid: ['b1b2c3d4-0000-4000-8000-000000000000'],
        member: Array.from({ length: 20 }, (_, k) => 'm' + k) } });
      const dom = dashWithGroups(groups);
      const w = dom.window;
      await sleep(20);
      const chart = groupChartCard(w);
      assert(chart, 'chart card titled "Direct members per group"');
      const labels = Array.from(chart.querySelectorAll('.bar-name')).map((n) => n.textContent);
      assertEq(labels.length, 8, 'at most 8 bars');
      assertEq(labels.join(','), 'a&b <x>,team-10,team-09,team-08,team-07,team-06,team-05,team-04',
        'group names shown, ordered by direct members');
      assert(labels.indexOf('idm_admins') < 0 && labels.indexOf('idm_all_persons') < 0, 'builtin groups excluded');
      const counts = Array.from(chart.querySelectorAll('.bar-count')).map((n) => n.textContent);
      assertEq(counts.join(','), '20,10,9,8,7,6,5,4', 'member count next to each name');
      // Readable at any card width: names/counts are HTML text above the
      // bar; the stretched SVG bars carry no text; widths are relative.
      assert(!chart.querySelector('svg text'), 'no SVG text that would be scaled down');
      const rows = Array.from(chart.querySelectorAll('ol.bar-list > li'));
      assertEq(rows.length, 8, 'one list row per group');
      const head = rows[0].querySelector('.bar-head');
      const track = rows[0].querySelector('svg.bar-track');
      assert(head && track && head.compareDocumentPosition(track) === w.Node.DOCUMENT_POSITION_FOLLOWING,
        'name/count come BEFORE (above) the bar');
      assertEq(track.getAttribute('preserveAspectRatio'), 'none', 'bar stretches to the card width');
      const fills = rows.map((r) => r.querySelector('svg.bar-track rect:not(.bar-bg)').getAttribute('width'));
      assertEq(fills[0], '100.00', 'largest group spans the full width');
      assertEq(fills[1], '50.00', 'others proportional to the largest');
      assertEq(chart.querySelector('ol.bar-list').getAttribute('aria-label'), 'Direct members per group (top 8)',
        'list has an accessible name');
      assertEq(chart.querySelector('ol.bar-list').getAttribute('role'), 'list',
        'still announced as a list once CSS removes the numbering');
      assertEq(head.textContent, 'a&b <x> 20', 'name and count are separate words for assistive tech');
      // The look lives in css/ only: every class used has a rule there.
      const css = readFile('css/styles.css');
      for (const cls of ['chart-barlist', 'bar-list', 'bar-row', 'bar-head', 'bar-name', 'bar-count', 'bar-track', 'bar-bg']) {
        assert(chart.querySelector('.' + cls) && css.includes('.' + cls + ' {'), cls + ' is used and styled');
      }
      assert(/\.bar-bg \{ fill: var\(--border\)/.test(css), 'track colour follows the light/dark theme');
      const links = Array.from(chart.querySelectorAll('a.bar-row'));
      assertEq(links.length, 8, 'one link per bar');
      assertEq(links[0].getAttribute('href'), '#/groups/a%26b%20%3Cx%3E', 'link escaped + URI-encoded');
      assertEq(links[1].getAttribute('href'), '#/groups/team-10', 'link to the group page');
      assert(!chart.querySelector('[onclick], [style], script'), 'no inline handlers or style attributes (CSP)');
      dom.window.close();
    });

    await test('dashboard: members-per-group empty state when only builtin groups exist', async () => {
      const dom = dashWithGroups([
        { attrs: { name: ['idm_admins'], class: ['builtin', 'group'], member: ['admin'] } },
        { attrs: { name: ['system_admins'], uuid: ['00000000-0000-0000-0000-000000000019'], member: ['admin'] } }
      ]);
      const w = dom.window;
      await sleep(20);
      const chart = groupChartCard(w);
      assert(chart, 'chart card still present');
      assert(!chart.querySelector('svg'), 'no empty chart');
      assertIncludes(chart.textContent, 'No groups yet besides Kanidm', 'empty-state message');
      dom.window.close();
    });

    await test('nav: only pages with real server endpoints (audit/invitations gone)', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(20);
      const nav = w.document.querySelector('nav.sidebar');
      assertNotIncludes(nav.innerHTML, '#/audit', 'no audit nav item (no REST endpoint exists)');
      assertNotIncludes(nav.innerHTML, '#/invites', 'no invitations nav item');
      assertNotIncludes(nav.innerHTML, '#/recycle', 'recycle hidden for idm_admins (needs idm_recycle_bin_admins)');
      assertIncludes(nav.innerHTML, '#/settings', 'settings listed for a signed-in admin');
      dom.window.close();
    });

    async function enrollPage(roles, groups, version) {
      const dom = makeDom(roles);
      const w = dom.window;
      w.Api.hasClass = env.Api.hasClass;
      w.Api.listGroups = async () => groups;
      w.fetch = async (url) => ({ ok: url === 'js/host-enroll.sh', text: async () => HOST_SCRIPTS.template() });
      if (version) w.Store.serverVersion = version;
      w.SHENASA_CONFIG.apiUrl = 'https://idm.example.com/v1';
      w.location.hash = '#/enroll';
      w.App.route();
      await sleep(20);
      return { dom, w, view: w.document.getElementById('view') };
    }
    const posixGroup = (name, n) => ({ attrs: { name: [name], class: ['group', 'posixgroup'], gidnumber: [String(20000 + n)],
      uuid: ['00000000-1111-4222-8333-44444444444' + n] } });

    await test('enroll: the page builds the script for the chosen options', async () => {
      const { dom, w, view } = await enrollPage(['idm_unix_admins'],
        [posixGroup('ops', 2), posixGroup('linux_users', 1), { attrs: { name: ['plain'], class: ['group'], uuid: ['x'] } }], '1.12.4');
      let copied = null;
      let file = null;
      w.Ui.copyText = (s) => { copied = s; };
      w.Ui.download = (name, text) => { file = { name, text }; };
      const q = (s) => view.querySelector(s);
      const change = (el, prop, value) => { el[prop] = value; el.dispatchEvent(new w.Event('change', { bubbles: true })); };
      const submit = async () => { q('[data-enroll-generate]').click(); await sleep(20); };
      assertIncludes(w.document.querySelector('nav.sidebar').innerHTML, '#/enroll', 'nav entry');
      assertEq(q('[name=serverUrl]').value, 'https://idm.example.com', 'server from the configuration');
      assertEq([...view.querySelectorAll('[name=groups]')].map((b) => b.parentNode.textContent.trim()).join(), 'linux_users,ops', 'POSIX groups only');
      assertEq(q('[name=mode]:checked').value, 'key', 'SSH key only by default');
      assert(!q('[name=disableSshPasswords]').checked, 'SSH passwords stay on by default');
      assertEq(q('[name=sudoGroup]').value, '', 'no sudo by default');
      assertEq(q('[name=homeAttr]').value + q('[name=homeAlias]').value, 'uuidspn', 'Kanidm defaults');
      assertEq(q('[name=nameFormat]').value, 'spn', 'names as in Kanidm by default');
      assert(!q('[name=useEtcSkel]').checked, 'no /etc/skel by default');
      const nameHelp = q('[name=nameFormat]').closest('.field').textContent;
      assertIncludes(nameHelp, 'mario@idm.example.com', 'example for spn');
      assertIncludes(nameHelp, 'just mario', 'example for name');
      assertIncludes(view.textContent, 'one account only', 'number warning');

      await submit();
      assert(!q('[data-enroll-script]'), 'no script without a group');
      assertIncludes(q('.error-text').textContent, 'at least one group', 'error shown');
      change(q('[name=groups]'), 'checked', true);
      await submit();
      const first = q('[data-enroll-script]').textContent;
      assertIncludes(first, "LOGIN_GROUP_NAMES=('linux_users')\nDISABLE_SSH_PASSWORDS='no'\nSUDO_GID=''", 'defaults');
      assertIncludes(first, "NAME_FORMAT='spn'\nUSE_ETC_SKEL='no'\n", 'defaults for names and /etc/skel');
      q('[data-enroll-copy]').click();
      q('[data-enroll-download]').click();
      assertEq(copied, first, 'copied as shown');
      assertEq(file.name + file.text, 'host-enroll.sh' + first, 'downloaded as shown');

      const warning = q('[data-enroll-sudo-warning]');
      assert(warning.classList.contains('hidden'), 'no sudo warning yet');
      change(q('[name=sudoGroup]'), 'value', '1');
      assert(!q('[data-enroll-script]'), 'a change removes the old script');
      assert(!warning.classList.contains('hidden'), 'sudo without a password: warning');
      change(q('[name=mode][value=password]'), 'checked', true);
      assert(warning.classList.contains('hidden'), 'no warning with passwords');
      change(q('[name=disableSshPasswords]'), 'checked', true);
      change(q('[name=nameFormat]'), 'value', 'name');
      change(q('[name=useEtcSkel]'), 'checked', true);
      await submit();
      assertIncludes(q('[data-enroll-script]').textContent, "NAME_FORMAT='name'\nUSE_ETC_SKEL='yes'\n", 'names and /etc/skel chosen');
      assertIncludes(q('[data-enroll-script]').textContent, "DISABLE_SSH_PASSWORDS='yes'\nSUDO_GID='20002'\nSUDO_GROUP_NAME='ops'", 'choices');
      assert(!view.querySelector('[style], script'), 'CSP: nothing inline');
      for (const el of view.querySelectorAll('input:not([type=checkbox]):not([type=radio]), select')) {
        assert(view.querySelector('label[for="' + el.id + '"]'), 'label for ' + el.name);
      }
      dom.window.close();
    });

    await test('enroll: the last choices are remembered, except the end of SSH passwords', async () => {
      const groups = [posixGroup('linux_users', 1), posixGroup('ops', 2), posixGroup('web', 3)];
      const { dom, w, view } = await enrollPage(['idm_unix_admins'], groups, '1.12.4');
      const saved = () => JSON.parse(w.localStorage.getItem('shenasa.enroll'));
      const q = (s) => view.querySelector(s) || w.document.getElementById('view').querySelector(s);
      const change = (s, prop, value) => { const el = q(s); el[prop] = value; el.dispatchEvent(new w.Event('change', { bubbles: true })); };
      const reload = async (list, stored) => {
        if (stored !== undefined) w.localStorage.setItem('shenasa.enroll', stored);
        w.Api.listGroups = async () => list;
        view.innerHTML = '';
        w.App.route();
        await sleep(20);
      };
      const form = () => {
        const v = w.document.getElementById('view');
        const f = (s) => v.querySelector(s);
        return [[...v.querySelectorAll('[name=groups]:checked')].map((b) => b.parentNode.textContent.trim()).join('+'),
          f('[name=mode]:checked').value, f('[name=sudoGroup]').selectedOptions[0].textContent, f('[name=shell]').value, f('[name=nameFormat]').value,
          f('[name=homeAttr]').value, f('[name=homeAlias]').value, f('[name=useEtcSkel]').checked, f('[name=disableSshPasswords]').checked].join();
      };
      const DEFAULTS = ',key,No group,/bin/bash,spn,uuid,spn,false,false';
      assertEq(form(), DEFAULTS, 'defaults on the first visit');
      assertEq(w.localStorage.getItem('shenasa.enroll'), null, 'nothing stored before a choice');
      assert(!q('[data-enroll-restored]'), 'and no note');

      change('[name=groups][value="0"]', 'checked', true);
      change('[name=groups][value="1"]', 'checked', true);
      change('[name=sudoGroup]', 'value', '1');
      change('[name=shell]', 'value', '/bin/zsh');
      change('[name=nameFormat]', 'value', 'name');
      change('[name=homeAttr]', 'value', 'name');
      change('[name=homeAlias]', 'value', 'none');
      change('[name=useEtcSkel]', 'checked', true);
      change('[name=disableSshPasswords]', 'checked', true);
      assertNotIncludes(w.localStorage.getItem('shenasa.enroll').toLowerCase(), 'password', 'the end of SSH passwords is not stored');
      assertEq(Object.keys(saved()).sort().join(), 'groups,homeAlias,homeAttr,mode,nameFormat,server,shell,sudoGroup,useEtcSkel', 'what is stored');
      await reload(groups);
      assertEq(form(), 'linux_users+ops,key,ops,/bin/zsh,name,name,none,true,false', 'choices are back, SSH passwords stay on');
      assertIncludes(q('[data-enroll-restored]').textContent, 'never remembered', 'the page says so');
      assert(!q('[data-enroll-missing]'), 'no group is missing');
      assert(!q('[data-enroll-sudo-warning]').classList.contains('hidden'), 'the sudo warning is there from the start');
      q('[data-enroll-generate]').click();
      await sleep(20);
      assertIncludes(q('[data-enroll-script]').textContent, "LOGIN_GROUP_NAMES=('linux_users' 'ops')\nDISABLE_SSH_PASSWORDS='no'", 'script from the remembered choices');

      // ops is gone; a new group has taken its name but is not the same one.
      const other = posixGroup('ops', 9);
      await reload([other, posixGroup('linux_users_renamed', 1), posixGroup('web', 3)]);
      assertEq(form(), 'linux_users_renamed,key,No group,/bin/zsh,name,name,none,true,false', 'missing group ignored, renamed one found');
      const missing = q('[data-enroll-missing]').textContent;
      assertIncludes(missing, 'POSIX enabled: ops.', 'missing group named once');
      change('[name=groups][value="2"]', 'checked', true);
      await reload([other, posixGroup('linux_users', 1), posixGroup('web', 3)]);
      assert(!q('[data-enroll-missing]'), 'no more warning after a new choice');

      // Another server, or a damaged value: defaults, never an error.
      const good = saved();
      await reload(groups, JSON.stringify(Object.assign({}, good, { server: 'https://other.example.com' })));
      assertEq(form(), DEFAULTS, 'choices of another server');
      for (const bad of ['{', 'null', '[]', '"x"', '7']) {
        await reload(groups, bad);
        assertEq(form(), DEFAULTS, 'stored value ' + bad);
      }
      const evil = '<img src=x>';
      await reload(groups, JSON.stringify({ server: good.server, mode: evil, shell: evil, homeAttr: 1, homeAlias: null, nameFormat: [], useEtcSkel: 'yes',
        groups: [null, 5, evil, { uuid: evil, name: evil }], sudoGroup: evil, disableSshPasswords: true }));
      assertEq(form(), DEFAULTS, 'invalid stored values');
      assert(!q('img') && !q('[data-enroll-missing]'), 'and nothing of them on the page');

      await reload(groups, JSON.stringify(good));
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(20);
      w.document.querySelector('[data-settings-reset]').click();
      assertEq(w.localStorage.getItem('shenasa.enroll'), null, 'Reset to defaults forgets them');
      dom.window.close();
    });

    await test('enroll: hidden without the role, stopped on an old server or without groups', async () => {
      let p = await enrollPage(['idm_people_admins'], [posixGroup('ops', 1)], '1.12.4');
      assertNotIncludes(p.w.document.querySelector('nav.sidebar').innerHTML, '#/enroll', 'no nav entry');
      assert(!p.view.querySelector('form'), 'no form');
      p.dom.window.close();
      p = await enrollPage(['idm_unix_admins'], [posixGroup('ops', 1)], '1.10.5');
      assertIncludes(p.view.querySelector('[data-enroll-blocked]').textContent, '1.10.5', 'old server named');
      assert(!p.view.querySelector('form'), 'no form on an old server');
      p.dom.window.close();
      p = await enrollPage(['idm_unix_admins'], [], '1.12.4');
      assertIncludes(p.view.querySelector('[data-enroll-blocked]').textContent, 'POSIX', 'no group');
      p.dom.window.close();
    });

    await test('enroll: bad shell and missing template give an error, never a script', async () => {
      const { dom, w, view } = await enrollPage(['idm_unix_admins'], [posixGroup('ops', 1)], '1.12.4');
      view.querySelector('[name=groups]').checked = true;
      const shell = view.querySelector('[name=shell]');
      shell.value = "/bin/sh'; <img src=x onerror=alert(1)>";
      view.querySelector('[data-enroll-generate]').click();
      await sleep(20);
      assertIncludes(view.querySelector('.error-text').textContent, 'absolute path', 'shell refused');
      assert(w.document.activeElement === shell, 'focus on the field');
      shell.value = '/bin/bash';
      w.fetch = async () => ({ ok: true, text: async () => '<!DOCTYPE html>' });
      view.querySelector('[data-enroll-generate]').click();
      await sleep(20);
      assert(!view.querySelector('[data-enroll-script]') && !view.querySelector('img'), 'no script');
      assertIncludes(w.document.body.textContent, 'js/host-enroll.sh is missing', 'reason shown');
      dom.window.close();
    });

    await test('js/config.js of an installation is never replaced: only its released functions are used', () => {
      // The members of ShenaConfig in v1.4.0. An upgrade keeps the site's own
      // config.js, so newer code cannot count on anything else in that file.
      const released = ['DEFAULTS', 'apiUrl', 'clientId', 'get', 'idleTimeoutMin', 'isSafeHttpUrl', 'keys', 'load', 'locale', 'oauthBase',
        'oauthBaseOf', 'parseQuery', 'redirectUri', 'reset', 'resolve', 'save', 'scope', 'storageKey', 'storedOverrides', 'theme'];
      for (const f of JS_FILES) {
        for (const m of readFile(path.join('js', f)).matchAll(/(?:ShenaConfig|getConfig\(\))\.(\w+)/g)) {
          assert(released.includes(m[1]), f + ' uses ShenaConfig.' + m[1] + ', missing on upgraded installations');
        }
      }
    });

    await test('theme button: light, dark, auto; saves the theme and nothing else', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      const stored = () => JSON.parse(w.localStorage.getItem('shenasa.config'));
      const button = () => w.document.querySelector('.topbar [data-theme-toggle]');
      const theme = () => w.document.documentElement.getAttribute('data-theme');
      let dark = true;
      w.matchMedia = () => ({ matches: dark, addEventListener() {} });
      w.location.hash = '#/profile';
      w.App.route();
      await sleep(20);
      const btn = button();
      assertEq(btn.tagName + btn.type + btn.tabIndex, 'BUTTONbutton0', 'a real button, in the tab order');
      assertEq(btn.getAttribute('aria-label'), 'Theme: Light. Switch to Dark.', 'label: state and action');
      assertEq(btn.querySelector('[data-theme-name]').textContent, 'Light', 'visible name');
      assertEq(btn.querySelector('[data-theme-icon]').getAttribute('aria-hidden'), 'true', 'icon hidden from screen readers');
      assertEq(w.localStorage.getItem('shenasa.config'), null, 'nothing saved by showing the page');
      btn.focus();
      btn.click();
      assertEq(theme(), 'dark', 'dark applied');
      assert(button() === btn && w.document.activeElement === btn, 'the button keeps the focus');
      assertEq(JSON.stringify(stored()), '{"theme":"dark"}', 'only the theme is saved');
      btn.click();
      assertEq(theme() + stored().theme, 'darkauto', 'auto follows the system');
      assertEq(btn.getAttribute('aria-label'), 'Theme: Auto (system). Switch to Light.', 'label updated');
      dark = false;
      w.App.applyTheme('auto');
      assertEq(theme(), 'light', 'auto with a light system');
      // A new page load: the shipped values of the other settings still apply.
      const next = w.ShenaConfig.load('');
      assertEq(next.theme + next.apiUrl, 'auto' + w.ShenaConfig.DEFAULTS.apiUrl, 'other settings not frozen');

      w.App.applyTheme('blue');
      assertIncludes(btn.getAttribute('aria-label'), 'Theme: Light.', 'unknown value in config.js shown as light');

      // Settings saved earlier stay; both controls show the same value.
      w.ShenaConfig.save({ apiUrl: 'https://idm.example.com/v1', theme: 'auto', idleTimeoutMin: '15' });
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(20);
      const menu = w.document.querySelector('[data-settings-form] [name=theme]');
      assertEq(menu.value, 'auto', 'menu shows the theme of the button');
      button().click();
      assertEq(menu.value + theme(), 'lightlight', 'the button updates the menu');
      assertEq(JSON.stringify(stored()), '{"apiUrl":"https://idm.example.com/v1","theme":"light","idleTimeoutMin":"15"}', 'saved settings kept');
      menu.value = 'dark';
      menu.dispatchEvent(new w.Event('change', { bubbles: true }));
      assertIncludes(button().getAttribute('aria-label'), 'Theme: Dark.', 'the menu updates the button');
      assertEq(stored().theme, 'light', 'the menu alone saves nothing');

      // Storage blocked: the theme still changes, and the user is told.
      w.ShenaConfig.save = () => { throw new Error('blocked'); };
      button().click();
      assertEq(w.ShenaConfig.theme(), 'auto', 'theme changed anyway');
      assertIncludes(w.document.querySelector('.toast-root').textContent, 'does not store settings', 'the user is told');
      assert(!w.document.querySelector('.topbar [style]'), 'CSP: nothing inline');
      dom.window.close();
    });

    await test('settings: requires sign-in (no pre-login access or edits)', async () => {
      const dom = makeDom(null); // NOT signed in
      const w = dom.window;
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(20);
      const app = w.document.getElementById('app-root');
      const login = w.document.getElementById('login-root');
      assert(!app.querySelector('[name=apiUrl]'), 'settings form NOT rendered when signed out');
      assert(!login.classList.contains('hidden'), 'login page shown instead');
      assert(!app.innerHTML || app.classList.contains('hidden'), 'app shell stays hidden');
      dom.window.close();
    });

    await test('recycle bin: lists recycled entries, revives by uuid (real endpoints)', async () => {
      calls.revived = [];
      const dom = makeDom(['idm_recycle_bin_admins']);
      const w = dom.window;
      w.location.hash = '#/recycle';
      w.App.route();
      await sleep(20);
      const view = w.document.getElementById('view');
      assertEq(view.querySelectorAll('tbody tr').length, 2, 'two recycled rows');
      assertIncludes(view.innerHTML, 'old-bob', 'recycled person name');
      assertIncludes(view.innerHTML, 'idm_recycle_bin_admins', 'rights note shown');
      // Retention note: 7 days per Kanidm 1.10's RECYCLEBIN_MAX_AGE (7*86400
      // in server/lib/src/constants/mod.rs); no manual purge endpoint exists.
      assertIncludes(view.innerHTML, '7 days', '7-day retention documented');
      assertNotIncludes(view.innerHTML, 'data-recycle-purge', 'no dead purge button (no such endpoint in 1.10)');
      const btn = view.querySelector('[data-recycle-revive]');
      assert(btn, 'revive button for a recycle-bin admin');
      btn.click();
      await sleep(20);
      const ok = w.document.querySelector('.modal .btn-primary, .modal .btn-danger');
      assert(ok, 'confirm dialog shown');
      ok.click();
      await sleep(20);
      assertEq(calls.revived.length, 1, 'revive called');
      assertEq(calls.revived[0], '11111111-2222-3333-4444-555555555555', 'revive sends the entry uuid');
      // idm_admins alone must NOT see revive controls
      const dom2 = makeDom(['idm_admins']);
      const w2 = dom2.window;
      w2.location.hash = '#/recycle';
      w2.App.route();
      await sleep(20);
      assert(!w2.document.querySelector('[data-recycle-revive]'), 'revive hidden without idm_recycle_bin_admins');
      dom.window.close();
      dom2.window.close();
    });

    await test('sessions: shows the real current-session UAT', async () => {
      const dom = makeDom([]);
      const w = dom.window;
      w.Store.setUser({ name: 'alice', display_name: 'Alice Admin', roles: [], token: 't', authMethod: 'sso' });
      w.location.hash = '#/sessions';
      w.App.route();
      await sleep(20);
      const view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'alice@idm.example.test', 'UAT spn shown');
      assertIncludes(view.innerHTML, 'sess-uuid-1', 'session id shown');
      assertIncludes(view.innerHTML, 'ReadWrite', 'purpose badge');
      assertIncludes(view.innerHTML, '2026-08-01', 'issued time rendered');
      assert(!view.querySelector('[data-session-revoke]'), 'no made-up revoke buttons');
      dom.window.close();
    });

    await test('groups 403: toast names the Kanidm permission tiers (high-privilege rule)', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      // Active write window => a 403 is genuinely role-tier related; the
      // read-only-session hint (which takes precedence otherwise) is off.
      w.Store.setWriteExpiry(Math.floor(Date.now() / 1000) + 600);
      w.Ui.handleError({ status: 403, message: 'HTTP 403' }, 'groups');
      await sleep(5);
      const toast = w.document.querySelector('.toast, [class*=toast]');
      assert(toast, 'toast rendered');
      assertIncludes(toast.textContent, 'ordinary groups', 'tier rule explained');
      assertIncludes(toast.textContent, 'idm_access_control_admins', 'system tier named');
      // Read-only session + write 403 => step-up guidance instead of tiers.
      w.Store.setWriteExpiry(0);
      w.Ui.handleError({ status: 403, message: 'HTTP 403' }, 'groups');
      await sleep(5);
      const msgs = w.document.querySelectorAll('.toast-msg');
      const last = msgs[msgs.length - 1];
      assert(last, 'second toast rendered');
      assertIncludes(last.textContent, 'read-only', 'read-only session flagged as the real cause');
      assertIncludes(last.textContent, 'Unlock write access', 'points at the step-up action');
      dom.window.close();
    });

    await test('users list: renders rows, RBAC gating, PII gating', async () => {
      // admin sees everything (people management needs idm_people_admins,
      // NOT idm_admins — Kanidm 1.10 builtin ACPs)
      let dom = makeDom(['idm_people_admins']);
      let w = dom.window;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(20);
      let view = w.document.getElementById('view');
      assertEq(view.querySelectorAll('tbody tr').length, 4, 'four user rows');
      assert(view.querySelector('[data-users-new]'), 'New user button for idm_people_admins');
      assertIncludes(view.innerHTML, 'alice@example.test', 'PII mail visible to admin');
      assert(view.querySelector('[data-user-delete]'), 'delete button gated ON');
      assertIncludes(view.innerHTML, 'Expired', 'status badge computed');
      assertIncludes(view.innerHTML, 'Not yet valid', 'future valid_from badge');

      // CSV export is formula-injection safe: the "=cmd|/c calc" display
      // name must be escaped with a leading apostrophe, not exported raw.
      let downloaded = null;
      const origDownload = w.Ui.download;
      w.Ui.download = (name, content) => { downloaded = { name, content }; };
      view.querySelector('[data-users-export-csv]').click();
      w.Ui.download = origDownload;
      assert(downloaded, 'export triggered');
      assertIncludes(downloaded.content, "'=cmd|/c calc", 'formula cell neutralised with apostrophe');
      dom.window.close();

      // plain user: no management buttons, PII hidden
      dom = makeDom(['staff']);
      w = dom.window;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(20);
      view = w.document.getElementById('view');
      assert(!view.querySelector('[data-users-new]'), 'New user button hidden without roles');
      assert(!view.querySelector('[data-user-delete]'), 'delete hidden without roles');
      assertNotIncludes(view.innerHTML, 'alice@example.test', 'PII hidden without role');
      assertIncludes(view.innerHTML, 'Restricted', 'PII placeholder shown');
      dom.window.close();
    });

    await test('groups list + detail: rows, members, capabilities, managed-by', async () => {
      const dom = makeDom(['idm_group_admins']);
      const w = dom.window;
      w.location.hash = '#/groups';
      w.App.route();
      await sleep(20);
      let view = w.document.getElementById('view');
      assertEq(view.querySelectorAll('tbody tr').length, 3, 'three group rows');
      assertIncludes(view.innerHTML, 'idm_access_control_admins', 'managed-by shown');
      // Built-in roles get an annotated capability; custom groups show
      // their server-side description instead.
      assertIncludes(view.innerHTML, 'Changes membership of the built-in', 'idm_admins capability annotated');
      assertIncludes(view.innerHTML, 'Staff team group', 'custom group description shown');
      w.location.hash = '#/groups/staff';
      w.App.route();
      await sleep(20);
      view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'Group: staff', 'group detail title');
      assertIncludes(view.innerHTML, 'Description', 'description row on detail');
      assertIncludes(view.innerHTML, 'Staff team group', 'description value on detail');
      assert(view.querySelectorAll('[data-member-remove]').length >= 2, 'member remove buttons');
      assertIncludes(view.innerHTML, 'team', 'nested group chip');
      dom.window.close();
    });

    await test('profile: identity, auth method, role-gated email edit', async () => {
      let dom = makeDom([]);
      let w = dom.window;
      w.Store.setUser({ name: 'alice', display_name: 'Alice Admin', mail: 'alice@example.test', roles: [], token: 't', authMethod: 'sso' });
      w.location.hash = '#/profile';
      w.App.route();
      await sleep(20);
      let view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'alice', 'username');
      assertIncludes(view.innerHTML, 'sso', 'auth method badge');
      assert(!view.querySelector('[data-edit-mail]'), 'email edit hidden without idm_people_self_mail_write');
      assertIncludes(view.textContent, 'idm_people_self_mail_write', 'gating note shown');
      assert(view.querySelector('[data-register-own-passkey]'), 'register passkey button');
      dom.window.close();

      dom = makeDom([]);
      w = dom.window;
      w.Store.setUser({ name: 'alice', display_name: 'Alice Admin', mail: 'a@e.t', roles: ['idm_people_self_mail_write'], token: 't', authMethod: 'passkey' });
      w.location.hash = '#/profile';
      w.App.route();
      await sleep(20);
      view = w.document.getElementById('view');
      assert(view.querySelector('[data-edit-mail]'), 'email edit shown with idm_people_self_mail_write');
      dom.window.close();
    });

    await test('nav + gating: Apps/Service-accounts items only with their roles', async () => {
      const dom = makeDom(['idm_oauth2_admins', 'idm_service_account_admins']);
      const w = dom.window;
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(20);
      const links = [...w.document.querySelectorAll('.nav-link')].map((a) => a.getAttribute('href'));
      assert(links.indexOf('#/apps') >= 0, 'Apps visible for idm_oauth2_admins');
      assert(links.indexOf('#/svcaccounts') >= 0, 'Service accounts visible for role');
      dom.window.close();
      const dom2 = makeDom(['idm_people_admins']);
      const w2 = dom2.window;
      w2.location.hash = '#/dashboard';
      w2.App.route();
      await sleep(20);
      const links2 = [...w2.document.querySelectorAll('.nav-link')].map((a) => a.getAttribute('href'));
      assert(links2.indexOf('#/apps') < 0, 'Apps hidden without idm_oauth2_admins');
      assert(links2.indexOf('#/svcaccounts') < 0, 'Service accounts hidden without role');
      dom2.window.close();
    });

    await test('apps: list renders clients with type badges; detail shows maps + secret + strict toggle', async () => {
      const dom = makeDom(['idm_oauth2_admins']);
      const w = dom.window;
      w.location.hash = '#/apps';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'nextcloud', 'client row rendered');
      assertIncludes(view.innerHTML, 'basic (secret)', 'basic badge for nextcloud (class/attr derived)');
      assertIncludes(view.innerHTML, 'public (PKCE)', 'public badge for wiki');
      // detail: renderShell replaces #view on each route — re-query after
      // navigating, a stale element would still show the LIST page.
      w.location.hash = '#/apps/nextcloud';
      w.App.route();
      await sleep(30);
      const view2 = w.document.getElementById('view');
      assertIncludes(view2.innerHTML, 'App:', 'detail page rendered');
      assertIncludes(view2.innerHTML, 'https://cloud.example.test/login', 'landing shown');
      assert(view2.querySelector('[data-strict]'), 'strict toggle present');
      assertEq(view2.querySelector('[data-strict]').checked, true, 'strict on per server value');
      assert(view2.querySelector('[data-reveal-secret]'), 'reveal-secret only for basic clients');
      assertIncludes(view2.innerHTML, 'it-team', 'scope map group parsed from text form');
      assertIncludes(view2.innerHTML, 'openid, profile, email'.split(',')[0], 'scope map scopes shown');
      assertIncludes(view2.innerHTML, 'department', 'claim map claim parsed (two-key form)');
      assertIncludes(view2.innerHTML, 'engineering platform', 'claim values shown');
      assert(view2.querySelector('[data-map-del="scope:0"]'), 'parsed scope row actionable');
      assert(view2.querySelector('[data-map-del="claim:0"]'), 'parsed claim row actionable');
      // origins list + strict toggle are real PATCH-backed controls:
      assert(view2.querySelector('[data-origin-add]'), 'add redirect URI control');
      dom.window.close();
    });

    await test('apps: public client detail has NO secret button (not a fake control)', async () => {
      const dom = makeDom(['idm_oauth2_admins']);
      const w = dom.window;
      w.location.hash = '#/apps/wiki';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      assert(!view.querySelector('[data-reveal-secret]'), 'no secret reveal for public client');
      assertIncludes(view.innerHTML, 'no secret by design', 'explanation shown instead');
      dom.window.close();
    });

    await test('apps: create dialog type note swaps; basic create POSTs _basic, PATCHes origin, hashes to detail, shows secret', async () => {
      calls.oauthCreate.length = 0;
      calls.oauthUpdate.length = 0;
      calls.oauthSecret.length = 0;
      const before = fakeClients.length;
      const dom = makeDom(['idm_oauth2_admins']);
      const w = dom.window;
      w.location.hash = '#/apps';
      w.App.route();
      await sleep(30);
      w.document.querySelector('[data-new-client]').click();
      await sleep(10);
      const overlay = w.document.querySelector('.modal-overlay');
      assert(overlay, 'create dialog opened');
      assert(!overlay.querySelector('[name=clientSecret]'), 'no secret field on create (Kanidm generates it)');
      const note = overlay.querySelector('[data-type-note]');
      const sel = overlay.querySelector('[name=clientType]');
      assert(note && sel, 'type select + live note present');
      assertIncludes(note.textContent, 'PKCE', 'default live note is public');
      sel.value = 'basic';
      sel.dispatchEvent(new w.Event('change', { bubbles: true }));
      assertIncludes(note.textContent, 'Kanidm generates the client secret', 'dropdown change updates the note');
      assertIncludes(note.textContent, 'no secret tab', 'note says there is no secret tab');
      sel.value = 'public';
      sel.dispatchEvent(new w.Event('change', { bubbles: true }));
      assertIncludes(note.textContent, 'PKCE', 'switching back restores the public note');
      sel.value = 'basic';
      overlay.querySelector('[name=name]').value = 'svcapp';
      overlay.querySelector('[name=displayname]').value = 'Svc App';
      overlay.querySelector('[name=originLanding]').value = 'https://svc.example.test/cb';
      overlay.querySelector('[data-submit]').click();
      await sleep(40);
      assertEq(calls.oauthCreate.length, 1, 'one create call');
      assertEq(calls.oauthCreate[0][0], 'basic', 'POST /v1/oauth2/_basic path chosen');
      assertEq(calls.oauthCreate[0][1].name, 'svcapp', 'create name');
      assertEq(calls.oauthUpdate.length, 1, 'origin PATCH after create');
      assertEq(calls.oauthUpdate[0][0], 'svcapp', 'PATCH targets the new client');
      assertEq(calls.oauthUpdate[0][1].oauth2_rs_origin[0], 'https://svc.example.test/cb', 'landing written as redirect origin');
      assertEq(calls.oauthSecret[0], 'svcapp', 'GET _basic_secret after basic create');
      assertEq(w.location.hash, '#/apps/svcapp', 'URL moves to the detail page');
      const secretBody = w.document.querySelector('.modal-overlay .modal-body');
      assert(secretBody, 'secret modal opened after basic create');
      assertIncludes(secretBody.textContent, 'BASIC-SECRET-123', 'generated secret shown once');
      assertIncludes(secretBody.textContent, 'Copy it now', 'one-time warning');
      fakeClients.splice(before);
      dom.window.close();
    });

    await test('apps/svc denied views without roles (deep link safe)', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      w.location.hash = '#/apps';
      w.App.route();
      await sleep(20);
      assertIncludes(w.document.getElementById('view').innerHTML, 'idm_oauth2_admins', 'apps deep link names required role');
      w.location.hash = '#/svcaccounts';
      w.App.route();
      await sleep(20);
      assertIncludes(w.document.getElementById('view').innerHTML, 'idm_service_account_admins', 'svc deep link names required role');
      dom.window.close();
    });

    await test('service accounts: list, token table with ro/rw badges, issue modal shows token ONCE with QR', async () => {
      const dom = makeDom(['idm_service_account_admins']);
      const w = dom.window;
      w.location.hash = '#/svcaccounts/svc-ci';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'svc-ci', 'account shown');
      assertIncludes(view.innerHTML, 'svc-managers', 'managed-by shown');
      assertIncludes(view.innerHTML, 'read-write', 'rw badge for tok-1 (purpose readwrite)');
      assertIncludes(view.innerHTML, 'read-only', 'ro badge for tok-2');
      assertIncludes(view.innerHTML, 'never', 'null expiry renders as never');
      assert(view.querySelector('[data-token-del^="tok-1"]'), 'delete token wired by token_id');
      // open the issue dialog and submit:
      view.querySelector('[data-token-new]').click();
      await sleep(10);
      const overlay = w.document.querySelector('.modal-overlay');
      assert(overlay, 'issue dialog opened');
      assertIncludes(overlay.textContent, 'Read-write', 'read-write checkbox labelled in words, not leftover JS concat');
      assertIncludes(overlay.textContent, 'read-only', 'default scope explained');
      assertIncludes(overlay.textContent, 'Shorter token string', 'compact checkbox labelled in words');
      assertNotIncludes(overlay.textContent, "esc(t(", 'template-literal concat bug must not leak into the dialog');
      overlay.querySelector('[name=label]').value = 'ci-deploy';
      overlay.querySelector('[name=readWrite]').checked = true;
      overlay.querySelector('[data-submit]').click();
      await sleep(30);
      const modal2 = w.document.querySelector('.modal-overlay .modal-body');
      assert(modal2 && modal2.textContent.indexOf('FULL-TOKEN-XYZ') >= 0, 'full token shown exactly once post-issue');
      assertIncludes(modal2.innerHTML, 'only time', 'one-time warning copy');
      assert(modal2.querySelector('.qr-box svg'), 'QR for the token rendered');
      dom.window.close();
    });

    await test('dashboard: domain stat card renders from GET /v1/domain (tolerant)', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(30);
      assertIncludes(w.document.getElementById('view').innerHTML, 'Example IdM', 'domain display name in stat card');

      const domainCards = async (entries) => {
        w.Api.getDomain = async () => entries;
        const root = w.document.createElement('div');
        await w.Pages.dashboard(root);
        return [...root.querySelectorAll('.stat-card')].map((c) => c.textContent).filter((x) => x.includes('Domain'));
      };
      const named = await domainCards([{ attrs: { name: ['domain_local'], domain_name: ['idm.example.test'] } }]);
      assertEq(named.length, 1, 'no display name: card still there');
      assertIncludes(named[0], 'idm.example.test', 'falls back to domain_name, never "domain_local"');
      assertEq((await domainCards([])).length, 0, 'unreadable domain (200 []): card omitted');
      dom.window.close();
    });

    // Reads the dashboard stat cards as { label: value }.
    function dashStats(w) {
      const out = {};
      w.document.querySelectorAll('#view .stat-card').forEach((c) => {
        out[c.querySelector('.stat-label').textContent] = c.querySelector('.stat-value').textContent;
      });
      return out;
    }
    function posixDashFixtures(w) {
      const people = [
        { attrs: { name: ['p1'], class: ['account', 'person', 'PosixAccount'] } },
        { attrs: { name: ['p2'], class: ['account', 'person', 'posixaccount'], gidnumber: ['20001'] } },
        { attrs: { name: ['p3'], class: ['account', 'person'] } }
      ];
      w.Api.stats = async () => ({
        totalUsers: people.length, totalGroups: 2, activeUsers: 3, passkeyOnlyUsers: 0,
        people: people, groups: []
      });
    }

    await test('dashboard: service-account and POSIX stat cards from the service-account list', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      posixDashFixtures(w);
      w.Api.listServiceAccounts = async () => [
        { attrs: { name: ['svc-a'], class: ['account', 'service_account', 'posixaccount'] } },
        { attrs: { name: ['svc-b'], class: ['account', 'service_account'] } },
        { attrs: { name: ['svc-c'], class: ['account', 'service_account'] } }
      ];
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(30);
      const s = dashStats(w);
      assertEq(s['Service accounts'], '3', 'service-account total = list length');
      assertEq(s['POSIX accounts'], '3', '2 POSIX persons + 1 POSIX service account');
      const labels = Array.from(w.document.querySelectorAll('#view .stat-label')).map((n) => n.textContent);
      assertEq(labels.indexOf('Service accounts'), labels.indexOf('Total groups') + 1,
        'service-account card right after "Total groups"');
      dom.window.close();
    });

    await test('dashboard: service-account list denied (403) — card hidden, POSIX counts persons only, no error', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      posixDashFixtures(w);
      w.Api.listServiceAccounts = async () => { const e = new Error('Forbidden'); e.status = 403; throw e; };
      w.location.hash = '#/dashboard';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      const s = dashStats(w);
      assert(!('Service accounts' in s), 'no service-account card');
      assertEq(s['POSIX accounts'], '2', 'POSIX count falls back to persons only');
      assertEq(s['Total users'], '3', 'the rest of the dashboard still loads');
      assert(view.querySelectorAll('.chart svg').length >= 3, 'charts still render');
      assert(!view.querySelector('.empty-state'), 'no page-level error state (loadError)');
      const toasts = w.document.querySelector('.toast-root');
      assert(!toasts || toasts.children.length === 0, 'no error toast');
      dom.window.close();
    });

    await test('settings: domain editor gated to domain_admins, verified PUT bodies', async () => {
      // idm_acp_domain_admin receiver = UUID_DOMAIN_ADMINS (dl14/dl15) —
      // idm_admins is NOT nested into it (its members are system_admins).
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(30);
      assert(!w.document.querySelector('[data-domain-form]'),
        'idm_admins sees NO domain editor');
      const dom2 = makeDom(['domain_admins']);
      const w2 = dom2.window;
      w2.location.hash = '#/settings';
      w2.App.route();
      await sleep(30);
      const form = w2.document.querySelector('[data-domain-form]');
      assert(form, 'domain editor renders for domain_admins');
      const nameInput = form.querySelector('[name=domainDisplayName]');
      const recovery = form.querySelector('[data-allow-recovery]');
      const save = async () => {
        calls.domainAttrs.length = 0;
        w2.document.querySelector('[data-domain-save]').click();
        await sleep(30);
      };
      assertEq(nameInput.value, 'Example IdM', 'current display name prefilled');
      assert(recovery.checked, 'current recovery flag shown');
      await save();
      assertEq(calls.domainAttrs.length, 0, 'nothing changed: nothing written');
      nameInput.value = 'Only the name';
      await save();
      assertEq(JSON.stringify(calls.domainAttrs), '[["domain_display_name",["Only the name"]]]',
        'renaming never touches account recovery');
      recovery.checked = false;
      await save();
      assertEq(JSON.stringify(calls.domainAttrs), '[["domain_allow_account_recovery",["false"]]]', 'toggle alone');
      nameInput.value = '';
      await save();
      assertEq(JSON.stringify(calls.domainAttrs), '[["domain_display_name",[]]]', 'cleared name purges the attribute');
      const ev = new w2.Event('submit', { bubbles: true, cancelable: true });
      form.dispatchEvent(ev);
      assert(ev.defaultPrevented, 'no native submit (it would reload the page)');
      await sleep(30);
      nameInput.value = 'Renamed IdM';
      recovery.checked = true;
      await save();
      assertEq(calls.domainAttrs.length, 2, 'two attr PUTs (name + toggle)');
      assertEq(calls.domainAttrs[0][0], 'domain_display_name', 'display-name attr');
      assertEq(calls.domainAttrs[0][1][0], 'Renamed IdM', 'display-name bare-array value');
      assertEq(calls.domainAttrs[1][0], 'domain_allow_account_recovery', 'recovery attr');
      assertEq(calls.domainAttrs[1][1][0], 'true', 'boolean serialized as "true" string');

      const render = async (entries) => {
        w2.Api.getDomain = async () => entries;
        const root = w2.document.createElement('div');
        await w2.Pages.settings(root);
        return root;
      };
      const unset = await render([{ attrs: { domain_display_name: ['Example IdM'] } }]);
      calls.domainAttrs.length = 0;
      unset.querySelector('[data-domain-form]').dispatchEvent(new w2.Event('submit', { cancelable: true }));
      await sleep(30);
      assertEq(calls.domainAttrs.length, 0, 'unset flag equals off: not written');
      assert(!(await render([])).querySelector('[data-domain-form]'), 'unreadable domain: no editor');
      dom2.window.close();
    });

    await test('user detail: credential status card — types, labels, empty, 403-resilient', async () => {
      const dom = makeDom(['idm_admins']);
      const w = dom.window;
      w.location.hash = '#/users/alice';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      const rows = view.querySelectorAll('[data-cred-row]');
      assertEq(rows.length, 3, 'credential rows rendered');
      assertIncludes(view.innerHTML, 'MacBook Touch ID', 'passkey labels listed');
      assertIncludes(view.innerHTML, '3 backup code', 'backup-code count');
      assertIncludes(view.innerHTML, 'c1111111', 'credential UUID shown');
      // Empty (server-side NoMatchingAttributes → 200 {creds:[]}) → honest state
      w.Api.getCredentialStatus = async () => ({ creds: [] });
      await w.Pages.userDetail(w.document.getElementById('view'), 'alice');
      view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'No credentials set', 'empty credential state');
      // 403 (no credential-reset ACP) → restricted note, page stays alive
      w.Api.getCredentialStatus = async () => { const e = new Error('Forbidden'); e.status = 403; throw e; };
      await w.Pages.userDetail(w.document.getElementById('view'), 'alice');
      view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'service-desk', 'restricted note names the needed roles');
    });

    // POSIX / SSH fixtures are local to these tests so the shared directory
    // (row counts elsewhere) stays untouched.
    const ED_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFrankLaptop frank@laptop';
    function posixPerson(extra) {
      return { attrs: Object.assign({ name: ['frank'], displayname: ['Frank'], uuid: ['u-fr'], class: ['object', 'account', 'person'] }, extra || {}) };
    }
    function modalEl(w) { return w.document.querySelector('.modal'); }

    await test('user detail: POSIX card — enable warns, sends only changed fields, reloads; never a disable button', async () => {
      const dom = makeDom(['idm_unix_admins']);
      const w = dom.window;
      const unixCalls = [];
      let entry = posixPerson();
      let gets = 0;
      w.Api.getPerson = async () => { gets++; return entry; };
      w.Api.extendPersonUnix = async (n, d) => { unixCalls.push([n, d]); return null; };
      w.location.hash = '#/users/frank';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'POSIX account', 'POSIX card shown to idm_unix_admins');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, 'Not enabled', 'honest not-enabled state');
      assertNotIncludes(view.innerHTML.toLowerCase(), 'disable posix', 'no disable control (no dedicated upstream endpoint)');
      view.querySelector('[data-unix-edit]').click();
      let m = modalEl(w);
      assert(m.querySelector('[data-unix-warn]'), 'first enable shows the irreversibility warning');
      assertIncludes(m.textContent, 'no dedicated command or endpoint to remove', 'warning explains why');
      // Invalid gid → field error, no request.
      m.querySelector('[name=gidnumber]').value = '500';
      m.querySelector('[data-submit]').click();
      await sleep(10);
      assertEq(unixCalls.length, 0, 'invalid gid is not sent');
      assert(m.querySelector('.field-error'), 'gid error shown');
      // Empty gid + shell → server-derived gid: empty body.
      m.querySelector('[name=gidnumber]').value = '';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(unixCalls.length, 1, 'enable sent once');
      assertEq(JSON.stringify(unixCalls[0]), JSON.stringify(['frank', {}]), 'enable without gid/shell');
      assert(gets >= 2, 'entry reloaded after the write');
      // Server now reports the extension.
      entry = posixPerson({ class: ['object', 'account', 'person', 'posixaccount'], gidnumber: ['1879048577'], loginshell: ['/bin/bash'] });
      await w.Pages.userDetail(w.document.getElementById('view'), 'frank');
      view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, 'Enabled', 'enabled state');
      assertIncludes(view.innerHTML, '1879048577', 'gid shown');
      assertIncludes(view.innerHTML, '/bin/bash', 'shell shown');
      view.querySelector('[data-unix-edit]').click();
      m = modalEl(w);
      assert(!m.querySelector('[data-unix-warn]'), 'no enable warning on edit');
      // Unchanged → no request at all.
      m.querySelector('[data-submit]').click();
      await sleep(20);
      assertEq(unixCalls.length, 1, 'unchanged edit sends nothing');
      view.querySelector('[data-unix-edit]').click();
      m = modalEl(w);
      m.querySelector('[name=shell]').value = '/bin/zsh';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(JSON.stringify(unixCalls[1]), JSON.stringify(['frank', { shell: '/bin/zsh' }]), 'only the changed field is sent');
      // 403 goes through Ui.handleError with the unix context.
      w.Store.setWriteExpiry(Math.floor(Date.now() / 1000) + 600);
      w.Api.extendPersonUnix = async () => { const e = new Error('Forbidden'); e.status = 403; throw e; };
      view.querySelector('[data-unix-edit]').click();
      m = modalEl(w);
      m.querySelector('[name=gidnumber]').value = '70000';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertIncludes(w.document.querySelector('.toast-root').textContent, 'idm_unix_admins', '403 toast names the unix role');
      dom.window.close();
    });

    for (const kind of ['person', 'svc']) {
      await test('Edit POSIX (' + kind + '): the login shell goes only with the explicit choice', async () => {
        const dom = makeDom(['idm_service_account_admins', 'idm_unix_admins']);
        const w = dom.window;
        const calls = [];
        const name = kind === 'svc' ? 'svc-ci' : 'frank';
        const posix = (shell) => Object.assign({ class: ['object', 'account', 'posixaccount'], gidnumber: ['70001'] }, shell ? { loginshell: [shell] } : {});
        let entry = (kind === 'svc' ? svcEntry : posixPerson)(posix('/bin/zsh'));
        let gets = 0;
        let refuse = false;
        w.Api.getPerson = w.Api.getServiceAccount = async () => { gets++; return entry; };
        const other = async () => { throw new Error('endpoint of the other kind'); };
        const extend = async (n, d) => { calls.push(['extend', n, d]); };
        const clear = async (n) => {
          calls.push(['clear', n]);
          if (refuse) throw new w.Api.ApiError(403, 'Forbidden');
        };
        w.Api.extendPersonUnix = kind === 'svc' ? other : extend;
        w.Api.extendServiceAccountUnix = kind === 'svc' ? extend : other;
        w.Api.clearPersonShell = kind === 'svc' ? other : clear;
        w.Api.clearServiceAccountShell = kind === 'svc' ? clear : other;
        w.location.hash = kind === 'svc' ? '#/svcaccounts/svc-ci' : '#/users/frank';
        w.App.route();
        await sleep(40);
        const open = () => { w.document.querySelector('[data-unix-edit]').click(); return modalEl(w); };
        const save = async (m) => { m.querySelector('[data-submit]').click(); await sleep(30); };
        const tick = (m) => m.querySelector('[name=clearShell]').click();

        let m = open();
        const box = m.querySelector('[name=clearShell]');
        assert(!box.checked, 'never ticked in advance');
        assertIncludes(box.closest('label').textContent, '/bin/zsh', 'names the shell');
        assert(m.querySelector('#' + box.getAttribute('aria-describedby')), 'help linked to the box');
        assertIncludes(m.textContent, 'empty field keeps the current shell', 'the help says so');
        m.querySelector('[name=shell]').value = '';
        await save(m);
        assertEq(calls.length, 0, 'an empty field sends nothing');
        m = open();
        m.querySelector('[name=shell]').value = '';
        m.querySelector('[name=gidnumber]').value = '70002';
        await save(m);
        assertEq(JSON.stringify(calls.splice(0)), JSON.stringify([['extend', name, { gidnumber: 70002 }]]), 'an empty field with a new GID keeps the shell');

        m = open();
        tick(m);
        assert(m.querySelector('[name=shell]').disabled, 'field off while the box is ticked');
        tick(m);
        assert(!m.querySelector('[name=shell]').disabled, 'and on again');
        await save(m);
        assertEq(calls.length, 0, 'box ticked and unticked: nothing sent');
        m = open();
        m.querySelector('[name=shell]').value = 'not a path';
        tick(m);
        const before = gets;
        await save(m);
        assertEq(JSON.stringify(calls.splice(0)), JSON.stringify([['clear', name]]), 'only the shell is removed');
        assert(gets > before, 'page reloaded');

        // With a new GID: two requests. When the second fails, the page shows
        // what was saved.
        m = open();
        m.querySelector('[name=gidnumber]').value = '70003';
        tick(m);
        refuse = true;
        const reads = gets;
        await save(m);
        assertEq(JSON.stringify(calls.splice(0)), JSON.stringify([['extend', name, { gidnumber: 70003 }], ['clear', name]]), 'GID first, then the shell');
        assertIncludes(w.document.querySelector('.toast-root').textContent, 'the login shell was not removed', 'partial result explained');
        assert(gets > reads, 'reloaded after a partial result');

        entry = (kind === 'svc' ? svcEntry : posixPerson)(posix(''));
        w.App.route();
        await sleep(40);
        assert(!open().querySelector('[name=clearShell]'), 'no shell: nothing to remove');
        dom.window.close();
      });
    }

    await test('user detail: SSH keys card — list, duplicate/private-key guards, add + remove reload', async () => {
      const dom = makeDom(['idm_unix_admins']);
      const w = dom.window;
      const added = [];
      const removed = [];
      let gets = 0;
      const entry = posixPerson({ ssh_publickey: ['laptop: ' + ED_KEY, 'ci: ssh-rsa AAAAB3NzaC1yc2E comment: with colon'] });
      w.Api.getPerson = async () => { gets++; return entry; };
      w.Api.addSshPublicKey = async (n, tag, key) => { added.push([n, tag, key]); return null; };
      w.Api.deleteSshPublicKey = async (n, tag) => { removed.push([n, tag]); return null; };
      w.location.hash = '#/users/frank';
      w.App.route();
      await sleep(40);
      const view = w.document.getElementById('view');
      assertEq(view.querySelectorAll('[data-ssh-row]').length, 2, 'two keys listed');
      assertIncludes(view.innerHTML, 'comment: with colon', 'key comment after the first ": " kept');
      assertEq(view.querySelectorAll('[data-ssh-remove]').length, 2, 'remove per tag');
      // Duplicate tag → blocked client-side.
      view.querySelector('[data-ssh-add]').click();
      let m = modalEl(w);
      m.querySelector('[name=tag]').value = 'laptop';
      m.querySelector('[name=key]').value = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINew';
      m.querySelector('[data-submit]').click();
      await sleep(10);
      assertEq(added.length, 0, 'duplicate tag not sent');
      assertIncludes(m.textContent, 'already exists', 'duplicate explained');
      // Private key → refused, never sent, textarea cleared.
      m.querySelector('[name=tag]').value = 'desktop';
      m.querySelector('[name=key]').value = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----';
      m.querySelector('[data-submit]').click();
      await sleep(10);
      assertEq(added.length, 0, 'private key not sent');
      assertEq(m.querySelector('[name=key]').value, '', 'private key wiped from the form');
      assertIncludes(m.textContent, 'PRIVATE key', 'private key explained');
      // Valid → POST [tag, key], reload.
      const before = gets;
      m.querySelector('[name=key]').value = '  ssh-ed25519   AAAAC3NzaC1lZDI1NTE5AAAAINew   frank@desktop \n';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(JSON.stringify(added), JSON.stringify([['frank', 'desktop', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINew frank@desktop']]), 'trimmed, single-spaced key sent');
      assert(gets > before, 'entry reloaded after add');
      // Remove → confirm → DELETE by tag, reload.
      const v2 = w.document.getElementById('view');
      v2.querySelector('[data-ssh-remove="laptop"]').click();
      m = modalEl(w);
      assertIncludes(m.textContent, 'laptop', 'confirm names the tag');
      m.querySelector('.modal-foot .btn-danger').click();
      await sleep(30);
      assertEq(JSON.stringify(removed), JSON.stringify([['frank', 'laptop']]), 'DELETE addressed by tag');
      assert(gets > before + 1, 'entry reloaded after remove');
      dom.window.close();
    });

    await test('SSH keys: ssh-mldsa44-ed25519 refused by an older server is explained in the dialog', async () => {
      const PQ_KEY = 'ssh-mldsa44-ed25519 AAAAE3NzaC1tbGRzYTQ0LWVkMjU1MTk= pq@laptop';
      // Tries to add a key on a page; the server answers with `status` (0 = ok).
      const attempt = async (kind, version, key, status) => {
        const dom = makeDom(['idm_service_account_admins', 'idm_unix_admins']);
        const w = dom.window;
        const sent = [];
        const add = async (n, tag, k) => {
          sent.push(k);
          if (status) throw new w.Api.ApiError(status, 'Bad Request', String(status));
          return null;
        };
        w.Api.getPerson = async () => posixPerson();
        w.Api.getServiceAccount = async () => svcEntry();
        if (kind === 'svc') w.Api.addServiceAccountSshPublicKey = add; else w.Api.addSshPublicKey = add;
        w.location.hash = kind === 'svc' ? '#/svcaccounts/svc-ci' : '#/users/frank';
        w.App.route();
        await sleep(40);
        w.Store.serverVersion = version;
        w.document.querySelector('[data-ssh-add]').click();
        const m = modalEl(w);
        m.querySelector('[name=tag]').value = 'pq';
        m.querySelector('[name=key]').value = key;
        m.querySelector('[data-submit]').click();
        await sleep(30);
        const error = m.querySelector('.error-text');
        const toasts = w.document.querySelector('.toast-root');
        const out = { sent, open: !!w.document.querySelector('[data-ssh-form]'), field: error ? error.textContent : '', toast: toasts ? toasts.textContent : '' };
        dom.window.close();
        return out;
      };
      for (const kind of ['person', 'svc']) {
        const old = await attempt(kind, '1.12.3', PQ_KEY, 400);
        assertEq(old.sent.length, 1, kind + ': the server decides, the key is sent');
        assert(old.open, kind + ': dialog stays open');
        assertIncludes(old.field, 'Kanidm 1.12.3', kind + ': names the running version');
        assertIncludes(old.field, '1.12.4 or later', kind + ': names the version needed');
        assertEq(old.toast, '', kind + ': no generic error on top');
      }
      const unknown = await attempt('person', null, PQ_KEY, 400);
      assertIncludes(unknown.field, 'version of this server is unknown', 'unknown version: no false claim');
      // Same status, other cause: the version must not be blamed.
      const damaged = await attempt('person', '1.12.4', PQ_KEY, 400);
      assertEq(damaged.field, '', '1.12.4 knows the type: not a version problem');
      assertIncludes(damaged.toast, 'rejected the request as invalid', 'generic 400 kept');
      const ed = await attempt('person', '1.11.2', ED_KEY, 400);
      assertEq(ed.field, '', 'other key types keep the generic error');
      const denied = await attempt('person', '1.11.2', PQ_KEY, 403);
      assertEq(denied.field, '', '403 is about rights, not about the key type');
      const fine = await attempt('person', '1.12.4', PQ_KEY, 0);
      assert(!fine.open, 'accepted: dialog closed');
      assertEq(fine.sent[0], PQ_KEY, 'key sent unchanged');
    });

    await test('user detail: POSIX/SSH without idm_unix_admins — hidden when absent, read-only when returned', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      let entry = posixPerson();
      w.Api.getPerson = async () => entry;
      w.location.hash = '#/users/frank';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      assertNotIncludes(view.innerHTML, 'POSIX account', 'absent ≠ not enabled: no POSIX card');
      assertNotIncludes(view.innerHTML, 'SSH public keys', 'no SSH card when nothing returned');
      // Only the class is visible: card shown, GID/shell as "—" (not "no GID").
      entry = posixPerson({ class: ['object', 'person', 'posixaccount'] });
      await w.Pages.userDetail(w.document.getElementById('view'), 'frank');
      view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, 'Enabled', 'class alone → enabled');
      assertEq(view.querySelector('[data-unix-gid]').textContent, '—', 'invisible GID shown as —');
      // The server released the data (e.g. self-read): show it, read-only.
      entry = posixPerson({ class: ['object', 'person', 'posixaccount'], gidnumber: ['70010'], ssh_publickey: ['laptop: ' + ED_KEY] });
      await w.Pages.userDetail(w.document.getElementById('view'), 'frank');
      view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, '70010', 'returned gid shown');
      assert(view.querySelector('[data-unix-readonly]'), 'POSIX read-only note');
      assert(view.querySelector('[data-ssh-readonly]'), 'SSH read-only note');
      assertEq(view.querySelectorAll('[data-ssh-row]').length, 1, 'returned key listed');
      assert(!view.querySelector('[data-unix-edit]'), 'no enable/edit button without the role');
      assert(!view.querySelector('[data-ssh-add]'), 'no add button without the role');
      assert(!view.querySelector('[data-ssh-remove]'), 'no remove button without the role');
      dom.window.close();
    });

    await test('group detail: GID row + enable/edit gated to idm_unix_admins', async () => {
      let dom = makeDom(['idm_unix_admins']);
      let w = dom.window;
      const groupCalls = [];
      let group = { attrs: { name: ['devs'], class: ['object', 'group'], member: [] } };
      w.Api.getGroup = async () => group;
      w.Api.extendGroupUnix = async (n, d) => { groupCalls.push([n, d]); return null; };
      w.location.hash = '#/groups/devs';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, 'Not enabled', 'group not POSIX yet');
      view.querySelector('[data-unix-edit]').click();
      let m = modalEl(w);
      assert(m.querySelector('[data-unix-warn]'), 'irreversibility warning on group enable');
      assert(!m.querySelector('[name=shell]'), 'groups have no shell field');
      m.querySelector('[name=gidnumber]').value = '65535';
      m.querySelector('[data-submit]').click();
      await sleep(10);
      assertEq(groupCalls.length, 0, 'reserved gid not sent');
      m.querySelector('[name=gidnumber]').value = '70000';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(JSON.stringify(groupCalls), JSON.stringify([['devs', { gidnumber: 70000 }]]), 'GroupUnixExtend sent');
      group = { attrs: { name: ['devs'], class: ['object', 'group', 'posixgroup'], gidnumber: ['70000'], member: [] } };
      await w.Pages.groupDetail(w.document.getElementById('view'), 'devs');
      view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, '70000', 'gid shown after reload');
      assertIncludes(view.querySelector('[data-unix-edit]').textContent, 'Edit', 'edit, not enable, once POSIX');
      dom.window.close();
      // Without the role: no row unless the server returned POSIX data.
      dom = makeDom(['idm_group_admins']);
      w = dom.window;
      group = { attrs: { name: ['devs'], class: ['object', 'group'], member: [] } };
      w.Api.getGroup = async () => group;
      w.location.hash = '#/groups/devs';
      w.App.route();
      await sleep(40);
      view = w.document.getElementById('view');
      assert(!view.querySelector('[data-unix-status]'), 'absent gid → no row for non-unix admins');
      group = { attrs: { name: ['devs'], class: ['object', 'group', 'posixgroup'], member: [] } };
      await w.Pages.groupDetail(w.document.getElementById('view'), 'devs');
      view = w.document.getElementById('view');
      assertEq(view.querySelector('[data-unix-status]').textContent.trim(), '—', 'class alone → row with GID —');
      group ={ attrs: { name: ['devs'], class: ['object', 'group', 'posixgroup'], gidnumber: ['70000'], member: [] } };
      await w.Pages.groupDetail(w.document.getElementById('view'), 'devs');
      view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, '70000', 'returned gid shown read-only');
      assert(!view.querySelector('[data-unix-edit]'), 'no enable/edit without the role');
      dom.window.close();
    });

    function svcEntry(extra) {
      return { attrs: Object.assign({ name: ['svc-ci'], displayname: ['CI Deployer'], uuid: ['u-svc'], entry_managed_by: ['svc-managers'], class: ['object', 'account', 'service_account'] }, extra || {}) };
    }

    await test('entry_managed_by as a UUID (Kanidm 1.12) is shown as the group name, and still saves when unreadable', async () => {
      const MGR = '3f2c1b7e-5d1a-4c55-9b0e-0c4d2a1f9e10';
      const GONE = '00000000-0000-0000-0000-0000000000aa';
      const roles = ['idm_service_account_admins', 'idm_group_admins', 'idm_access_control_admins'];
      const group = (name, managedBy) => ({ attrs: { name: [name], uuid: ['u-' + name], member: [], entry_managed_by: [managedBy] } });
      const managers = { attrs: { name: ['svc-managers'], spn: ['svc-managers@idm.example.test'], uuid: [MGR], member: [] } };
      const open = async (hash, setup) => {
        const dom = makeDom(roles);
        const w = dom.window;
        const seen = { groupLists: 0, updates: [] };
        w.Api.listGroups = async () => { seen.groupLists++; return [managers, group('team-a', MGR), group('team-b', GONE)]; };
        w.Api.updateGroup = async (n, d) => { seen.updates.push([n, d]); return null; };
        if (setup) setup(w);
        w.location.hash = hash;
        w.App.route();
        await sleep(40);
        return { dom, w, seen, view: w.document.getElementById('view') };
      };
      // Group list: name when known, UUID when not.
      let p = await open('#/groups');
      assertIncludes(p.view.textContent, 'svc-managers', 'group list names the manager');
      assertNotIncludes(p.view.textContent, MGR, 'no raw UUID for a known manager');
      assertIncludes(p.view.textContent, GONE, 'unknown manager keeps its UUID');
      p.dom.window.close();
      // Group form: prefilled with the name; an unknown one is sent back as is.
      for (const [name, uuid, value] of [['team-a', MGR, 'svc-managers'], ['team-b', GONE, GONE]]) {
        p = await open('#/groups/' + name, (w) => { w.Api.getGroup = async () => group(name, uuid); });
        p.w.document.querySelector('[data-edit-group]').click();
        const m = modalEl(p.w);
        assertEq(m.querySelector('[name=entryManagedBy]').value, value, name + ': form value');
        m.querySelector('[data-submit]').click();
        await sleep(30);
        assertEq(p.seen.updates.length, 1, name + ': saved, not blocked by validation');
        assertEq(p.seen.updates[0][1].entryManagedBy, value, name + ': manager sent');
        p.dom.window.close();
      }
      // Service accounts: list and detail.
      p = await open('#/svcaccounts', (w) => { w.Api.listServiceAccounts = async () => [svcEntry({ entry_managed_by: [MGR] })]; });
      assertIncludes(p.view.textContent, 'svc-managers@idm.example.test', 'service account list names the manager');
      p.dom.window.close();
      p = await open('#/svcaccounts/svc-ci', (w) => { w.Api.getServiceAccount = async () => svcEntry({ entry_managed_by: [MGR] }); });
      assertIncludes(p.view.textContent, 'svc-managers@idm.example.test', 'service account detail names the manager');
      p.dom.window.close();
      // Group list denied: the page still opens, with the UUID.
      p = await open('#/svcaccounts/svc-ci', (w) => {
        w.Api.getServiceAccount = async () => svcEntry({ entry_managed_by: [MGR] });
        w.Api.listGroups = async () => { const e = new Error('Forbidden'); e.status = 403; throw e; };
      });
      assertIncludes(p.view.textContent, MGR, 'denied group list: UUID shown, page usable');
      p.dom.window.close();
      // 1.10 / 1.11 return a name: no extra request.
      p = await open('#/svcaccounts/svc-ci', (w) => { w.Api.getServiceAccount = async () => svcEntry(); });
      assertEq(p.seen.groupLists, 0, 'no group list when the manager is already a name');
      p.dom.window.close();
    });

    await test('service account detail: POSIX + SSH cards for idm_unix_admins — enable, edit, add, remove, reload', async () => {
      const dom = makeDom(['idm_service_account_admins', 'idm_unix_admins']);
      const w = dom.window;
      const unixCalls = [];
      const added = [];
      const removed = [];
      let entry = svcEntry({ ssh_publickey: ['deploy: ' + ED_KEY] });
      let gets = 0;
      w.Api.getServiceAccount = async () => { gets++; return entry; };
      w.Api.extendServiceAccountUnix = async (n, d) => { unixCalls.push([n, d]); return null; };
      w.Api.addServiceAccountSshPublicKey = async (n, tag, key) => { added.push([n, tag, key]); return null; };
      w.Api.deleteServiceAccountSshPublicKey = async (n, tag) => { removed.push([n, tag]); return null; };
      // Person endpoints must never be hit from this page.
      w.Api.extendPersonUnix = async () => { throw new Error('person _unix called from svc page'); };
      w.Api.addSshPublicKey = async () => { throw new Error('person ssh POST called from svc page'); };
      w.Api.deleteSshPublicKey = async () => { throw new Error('person ssh DELETE called from svc page'); };
      w.location.hash = '#/svcaccounts/svc-ci';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'POSIX account', 'POSIX card on the service-account page');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, 'Not enabled', 'not enabled yet');
      assertNotIncludes(view.innerHTML.toLowerCase(), 'disable posix', 'no disable control');
      assertEq(view.querySelectorAll('[data-ssh-row]').length, 1, 'existing key listed');
      // Enable: warning, empty body.
      view.querySelector('[data-unix-edit]').click();
      let m = modalEl(w);
      assert(m.querySelector('[data-unix-warn]'), 'irreversibility warning');
      assert(m.querySelector('[name=shell]'), 'service accounts have a shell field');
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(JSON.stringify(unixCalls[0]), JSON.stringify(['svc-ci', {}]), 'svc enable → empty AccountUnixExtend');
      assert(gets >= 2, 'reloaded after enable');
      // Edit: only the changed field.
      entry = svcEntry({ class: ['object', 'account', 'service_account', 'posixaccount'], gidnumber: ['1879050001'], loginshell: ['/bin/sh'], ssh_publickey: ['deploy: ' + ED_KEY] });
      await w.Pages.serviceAccountDetail(w.document.getElementById('view'), 'svc-ci');
      view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-gid]').textContent, '1879050001', 'gid shown');
      view.querySelector('[data-unix-edit]').click();
      m = modalEl(w);
      m.querySelector('[name=gidnumber]').value = '70100';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(JSON.stringify(unixCalls[1]), JSON.stringify(['svc-ci', { gidnumber: 70100 }]), 'only gid sent');
      // Add key: duplicate blocked, valid one sent to the svc route.
      view = w.document.getElementById('view');
      view.querySelector('[data-ssh-add]').click();
      m = modalEl(w);
      m.querySelector('[name=tag]').value = 'deploy';
      m.querySelector('[name=key]').value = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINew';
      m.querySelector('[data-submit]').click();
      await sleep(10);
      assertEq(added.length, 0, 'duplicate tag not sent');
      m.querySelector('[name=tag]').value = 'backup';
      m.querySelector('[data-submit]').click();
      await sleep(30);
      assertEq(JSON.stringify(added), JSON.stringify([['svc-ci', 'backup', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINew']]), 'svc ssh POST');
      // Remove by tag.
      const before = gets;
      view = w.document.getElementById('view');
      view.querySelector('[data-ssh-remove="deploy"]').click();
      modalEl(w).querySelector('.modal-foot .btn-danger').click();
      await sleep(30);
      assertEq(JSON.stringify(removed), JSON.stringify([['svc-ci', 'deploy']]), 'svc ssh DELETE by tag');
      assert(gets > before, 'reloaded after remove');
      dom.window.close();
    });

    await test('service account detail: POSIX/SSH without idm_unix_admins — hidden when absent, read-only when returned', async () => {
      const dom = makeDom(['idm_service_account_admins']);
      const w = dom.window;
      let entry = svcEntry();
      w.Api.getServiceAccount = async () => entry;
      w.location.hash = '#/svcaccounts/svc-ci';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'CI Deployer', 'page itself renders');
      assertNotIncludes(view.innerHTML, 'POSIX account', 'absent ≠ not enabled: no POSIX card');
      assertNotIncludes(view.innerHTML, 'SSH public keys', 'no SSH card when nothing returned');
      entry = svcEntry({ class: ['object', 'account', 'service_account', 'posixaccount'], ssh_publickey: ['deploy: ' + ED_KEY] });
      await w.Pages.serviceAccountDetail(w.document.getElementById('view'), 'svc-ci');
      view = w.document.getElementById('view');
      assertIncludes(view.querySelector('[data-unix-status]').textContent, 'Enabled', 'class alone → enabled');
      assertEq(view.querySelector('[data-unix-gid]').textContent, '—', 'invisible GID shown as —');
      assert(view.querySelector('[data-unix-readonly]') && view.querySelector('[data-ssh-readonly]'), 'read-only notes');
      assertEq(view.querySelectorAll('[data-ssh-row]').length, 1, 'returned key listed');
      assert(!view.querySelector('[data-unix-edit]') && !view.querySelector('[data-ssh-add]') && !view.querySelector('[data-ssh-remove]'), 'no write buttons without the role');
      dom.window.close();
    });

    await test('group detail: service accounts in the add-member menu (non-members only), linked in the table, real POST _attr/member', async () => {
      // member is a plain reference on groups (schema group class: systemmay
      // Member); the memberof plugin makes any referenced entry
      // memberof-capable; idm_acp_group_manage / idm_acp_group_entry_manager
      // gate on the TARGET group, not on the member's class.
      const dom = makeDom(['idm_group_admins']);
      const w = dom.window;
      const fake = w.Api;
      w.eval(readFile('js/api.js'));            // fresh REAL client …
      const realAdd = w.Api.addGroupMember;     // … keep only the method under test
      w.Api = Object.assign({}, fake, { addGroupMember: realAdd });
      const fetches = [];
      w.fetch = async (url, init) => {
        fetches.push({ url, method: init.method, body: init.body });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'null' };
      };
      const bots = { attrs: { name: ['bots'], class: ['object', 'group'], member: ['svc-ci@idm.example.test', 'alice@idm.example.test'] } };
      w.Api.getGroup = async () => bots;
      w.Api.listServiceAccounts = async () => [
        { attrs: { name: ['svc-ci'] } }, { attrs: { name: ['svc-backup'] } }, { attrs: { name: ['svc-mon'] } }
      ];
      w.location.hash = '#/groups/bots';
      w.App.route();
      await sleep(40);
      const view = w.document.getElementById('view');
      const og = view.querySelector('[data-svc-optgroup]');
      assert(og, 'Service accounts optgroup rendered');
      assertEq(og.getAttribute('label'), 'Service accounts', 'optgroup label from i18n');
      const opts = [...og.querySelectorAll('option')].map((o) => o.value);
      assertEq(JSON.stringify(opts), JSON.stringify(['svc-backup', 'svc-mon']), 'only non-member service accounts offered');
      assert(view.querySelector('a[href="#/svcaccounts/svc-ci"]'), 'service-account member links to its page');
      assert(view.querySelector('a[href="#/users/alice"]'), 'person member link unchanged');
      view.querySelector('[data-add-member-select]').value = 'svc-mon';
      view.querySelector('[data-add-member]').click();
      await sleep(30);
      const post = fetches.find((f) => f.method === 'POST');
      assert(post, 'a POST was sent');
      assertEq(post.url, 'https://idm.example.test/v1/group/bots/_attr/member', 'POST /v1/group/{id}/_attr/member');
      assertEq(post.body, '["svc-mon"]', 'service-account name as the member value');
      dom.window.close();
    });

    await test('group detail: service-account listing denied or no member rights → no optgroup, page intact', async () => {
      let dom = makeDom(['idm_group_admins']);
      let w = dom.window;
      w.Api.listServiceAccounts = async () => { const e = new Error('Forbidden'); e.status = 403; throw e; };
      w.location.hash = '#/groups/staff';
      w.App.route();
      await sleep(40);
      let view = w.document.getElementById('view');
      assertIncludes(view.innerHTML, 'Group: staff', 'page renders despite the 403');
      assert(!view.querySelector('[data-svc-optgroup]'), 'no service-account optgroup when listing is denied');
      assert(view.querySelector('[data-add-member-select]'), 'people/groups still addable');
      dom.window.close();
      dom = makeDom(['idm_people_admins']);
      w = dom.window;
      w.location.hash = '#/groups/staff';
      w.App.route();
      await sleep(40);
      view = w.document.getElementById('view');
      assert(!view.querySelector('[data-add-member-select]'), 'no add-member menu without canEditMembers');
      dom.window.close();
    });

    await test('onboarding wizard: person → baseline groups → QR link', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      calls.memberAdds.length = 0;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(30);
      const btn = w.document.querySelector('[data-users-onboard]');
      assert(btn, 'onboard wizard button for people managers');
      btn.click();
      await sleep(10);
      const step = () => w.document.querySelector('[data-onboard-step]');
      step().querySelector('[name=name]').value = 'newbie';
      step().querySelector('[name=displayname]').value = 'New Bie';
      step().querySelector('[name=mail]').value = 'n@example.test';
      w.document.querySelector('[data-onboard-foot] [data-onboard-next]').click();
      await sleep(30);
      const gboxes = step().querySelectorAll('[data-onboard-group]');
      assert(gboxes.length >= 2, 'baseline group choices rendered');
      const gvals = [...gboxes].map((g) => g.value);
      assert(!gvals.some((v) => v.indexOf('idm_') === 0), 'idm_* role groups excluded from onboarding');
      gboxes[0].checked = true;
      w.document.querySelector('[data-onboard-foot] [data-onboard-next]').click();
      await sleep(40);
      assertEq(calls.memberAdds.length, 1, 'one membership grant POSTed');
      assertEq(calls.memberAdds[0][1], 'newbie', 'grant targets the new person');
      const code = step().querySelector('code.break-all');
      assert(code, 'first-sign-in link shown');
      assertIncludes(code.textContent, '/ui/reset?token=it-token-123', 'intent link carries the token');
      assert(step().querySelector('.qr-box svg'), 'QR hand-off rendered');
    });

    await test('bulk: add-to-group dry-run computes adds/skips, applies in ONE call', async () => {
      const dom = makeDom(['idm_people_admins', 'idm_group_admins']);
      const w = dom.window;
      calls.memberBulk.length = 0;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      const boxes = [...view.querySelectorAll('[data-user-select]')];
      assertEq(boxes.length, 4, 'one checkbox per filtered row');
      for (const b of boxes) {
        if (['alice', 'bob', 'carol'].includes(b.getAttribute('data-user-select'))) b.click();
      }
      const bar = view.querySelector('[data-bulkbar]');
      assert(bar && !bar.hidden, 'bulk bar visible after selection');
      assertIncludes(bar.querySelector('[data-bulk-count]').textContent, '3', 'count shows 3 selected');
      view.querySelector('[data-bulk-add-group]').click();
      await sleep(10);
      const modal = w.document.querySelector('[aria-modal="true"]');
      assert(modal, 'bulk modal opened');
      // idm_* role groups must NOT be bulk-assignable (deliberate-only).
      const opts = [...modal.querySelectorAll('[name=bulkGroup] option')].map((o) => o.value);
      assert(opts.indexOf('staff') >= 0, 'custom group assignable');
      assert(opts.indexOf('idm_admins') < 0, 'idm_* role groups excluded from bulk add');
      modal.querySelector('[name=bulkGroup]').value = 'staff';
      modal.querySelector('[data-dry]').click();
      await sleep(20);
      const report = modal.querySelector('[data-bulk-report]');
      // staff members: alice, bob (+nested team) → only carol is an add.
      assertIncludes(report.textContent, 'carol', 'dry-run marks carol as add');
      assertIncludes(report.textContent, 'alice', 'dry-run lists alice as skip');
      const apply = modal.querySelector('[data-apply]');
      assert(!apply.disabled, 'apply enabled after a positive dry-run');
      apply.click();
      await sleep(40);
      assertEq(calls.memberBulk.length, 1, 'exactly ONE batched membership POST');
      assertEq(calls.memberBulk[0][0], 'staff', 'batch targets the chosen group');
      assertEq(JSON.stringify(calls.memberBulk[0][1]), JSON.stringify(['carol']), 'only effective adds posted');
      assert(!w.document.querySelector('[aria-modal="true"]'), 'modal closed after apply');
    });

    await test('bulk: set + clear expiry (purge-array PATCH semantics)', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      calls.personPatch.length = 0;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      const pick = (names) => {
        for (const b of [...view.querySelectorAll('[data-user-select]')]) {
          if (names.includes(b.getAttribute('data-user-select'))) b.click();
        }
      };
      pick(['bob', 'dave']);
      view.querySelector('[data-bulk-expiry]').click();
      await sleep(10);
      let modal = w.document.querySelector('[aria-modal="true"]');
      modal.querySelector('[name=bulkExpire]').value = '2030-05-02';
      modal.querySelector('[data-dry]').click();
      const apply = modal.querySelector('[data-apply]');
      assert(!apply.disabled, 'both rows change → apply enabled');
      apply.click();
      await sleep(40);
      assertEq(calls.personPatch.length, 2, 'one PATCH per changed user');
      const bobPatch = calls.personPatch.find((p) => p[0] === 'bob');
      assertEq(bobPatch[1].expire, '2030-05-02T00:00:00Z', 'RFC3339 start-of-day (matches the person form)');
      // Now CLEAR: bob gets the purge form (empty array), dave is unchanged (no expiry).
      await sleep(20);
      const freshBoxes = [...view.querySelectorAll('[data-user-select]')];
      for (const b of freshBoxes) if (['bob', 'dave'].includes(b.getAttribute('data-user-select'))) b.click();
      view.querySelector('[data-bulk-expiry]').click();
      await sleep(10);
      modal = w.document.querySelector('[aria-modal="true"]');
      modal.querySelector('[data-exp-clear]').click();
      assert(modal.querySelector('[name=bulkExpire]').disabled, 'date input disabled in clear mode');
      modal.querySelector('[data-dry]').click();
      modal.querySelector('[data-apply]').click();
      await sleep(40);
      const last = calls.personPatch[calls.personPatch.length - 1];
      assertEq(last[0], 'bob', 'only bob needed a change');
      assert(Array.isArray(last[1].expire) && last[1].expire.length === 0,
        'clear = EMPTY ARRAY (purge-then-present: ModifyList::from_patch)');
      assertEq(calls.personPatch.length, 3, 'dave (no current expiry) correctly skipped as unchanged');
    });

    await test('groups: membership CSV dry-run verdicts + batched apply', async () => {
      const dom = makeDom(['idm_group_admins']);
      const w = dom.window;
      calls.memberBulk.length = 0; calls.memberRemoves.length = 0;
      w.location.hash = '#/groups';
      w.App.route();
      await sleep(30);
      const view = w.document.getElementById('view');
      view.querySelector('[data-groups-import-members]').click();
      await sleep(10);
      const modal = w.document.querySelector('[aria-modal="true"]');
      const fi = modal.querySelector('input[type=file]');
      const csv = [
        'group,member,action',
        'staff,alice,add',      // already member → skip
        'staff,carol,add',      // effective add
        'staff,bob,remove',     // effective remove
        'team,carol,remove',    // effective remove
        'ghost,alice,add',      // unknown group → conflict
        'staff,ghosty,add',     // unknown member → conflict
        'staff,dave,sideways'   // bad action → conflict
      ].join('\n');
      const file = new w.File([csv], 'members.csv', { type: 'text/csv' });
      Object.defineProperty(fi, 'files', { value: [file], configurable: true });
      fi.dispatchEvent(new w.Event('change', { bubbles: true }));
      await sleep(30);
      const dry = modal.querySelector('[data-dry]');
      assert(!dry.disabled, 'dry-run enabled once a file is parsed');
      dry.click();
      await sleep(40);
      const preview = modal.querySelector('.modal') || modal;
      const txt = modal.textContent;
      assertIncludes(txt, '1 add(s)', 'one effective add');
      assertIncludes(txt, '2 remove(s)', 'two effective removes');
      assertIncludes(txt, '1 no-op(s)', 'one no-op');
      assertIncludes(txt, '3 conflict(s)', 'three conflicts');
      assertIncludes(txt, 'unknown group', 'conflict reasons shown');
      const apply = modal.querySelector('[data-apply]');
      assert(!apply.disabled, 'apply enabled (effective changes exist)');
      apply.click();
      await sleep(40);
      assertEq(calls.memberBulk.length, 1, 'adds batched: one POST');
      assertEq(JSON.stringify(calls.memberBulk[0]), JSON.stringify(['staff', ['carol']]), 'staff add batch');
      assertEq(calls.memberRemoves.length, 2, 'removes batched per group');
      assertEq(JSON.stringify(calls.memberRemoves[0]), JSON.stringify(['staff', ['bob']]), 'staff remove batch');
      assertEq(JSON.stringify(calls.memberRemoves[1]), JSON.stringify(['team', ['carol']]), 'team remove batch');
      if (preview) {} // (placeholder keeps the modal var used)
    });

    await test('reports: expiring-soon + passkey adoption per group', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      w.location.hash = '#/reports';
      w.App.route();
      await sleep(60);
      const view = w.document.getElementById('view');
      // Expiring report: bob expired 2020-01-01; nobody else has an expiry.
      view.querySelector('[data-exp-run]').click();
      await sleep(40);
      const expOut = view.querySelector('[data-exp-out]');
      assertIncludes(expOut.textContent, 'bob', 'expired account listed');
      assertIncludes(expOut.textContent, 'expired', 'negative days shown as expired chip');
      assertNotIncludes(expOut.textContent, 'alice', 'accounts without expiry excluded');
      assert(!view.querySelector('[data-exp-csv]').disabled, 'CSV export enabled with rows');
      // Passkey report over staff (alice, bob = persons; team = nested group).
      const pkSel = view.querySelector('[data-pk-group]');
      assert(pkSel, 'group selector rendered');
      const values = [...pkSel.querySelectorAll('option')].map((o) => o.value);
      assert(values.includes('staff'), 'groups loaded into the selector');
      pkSel.value = 'staff';
      view.querySelector('[data-pk-run]').click();
      await sleep(80);
      const pkOut = view.querySelector('[data-pk-out]');
      assertIncludes(pkOut.textContent, 'Passkey + other: 2', 'both staff members classified from real cred status');
      assertIncludes(pkOut.textContent, 'nested groups', 'non-person member reported as skipped');
      assertIncludes(pkOut.textContent, 'alice', 'per-member table lists alice');
    });

    await test('reports: pure helpers — parse, diff, credClass, CSV import plan', () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      // parse + diff
      const oldE = w.ShenaReports.parseGroupExport(JSON.stringify({
        groups: [{ name: 'staff', members: ['alice', 'bob'] }, { name: 'gone', members: ['x'] }]
      }), 'old.json');
      const newE = w.ShenaReports.parseGroupExport(
        '[{"name":"staff","members":["alice","carol"]},{"name":"newg","members":[]}]', 'new.json');
      const rows = w.ShenaReports.diffGroupExports(oldE, newE);
      assertEq(rows.length, 3, 'three groups differ');
      const staff = rows.find((r) => r.group === 'staff');
      assertEq(JSON.stringify(staff.added), JSON.stringify(['carol']), 'added computed');
      assertEq(JSON.stringify(staff.removed), JSON.stringify(['bob']), 'removed computed');
      assertEq(staff.note, '', 'no note when present on both sides');
      assertEq(rows.find((r) => r.group === 'gone').note, 'reports.diff.groupOnlyOld', 'only-in-older noted');
      assertEq(rows.find((r) => r.group === 'newg').note, 'reports.diff.groupOnlyNew', 'only-in-newer noted');
      let bad = false;
      try { w.ShenaReports.parseGroupExport('{"hello":1}', 'x.json'); } catch (e) { bad = true; }
      assert(bad, 'non-export JSON rejected');
      // credClass (serde extern-tagged enum, exact shapes)
      const cc = w.ShenaReports.credClass;
      assertEq(cc({ creds: [] }), 'none', 'no creds → none');
      assertEq(cc({ creds: [{ type_: 'Password' }] }), 'noPasskey', 'password only');
      assertEq(cc({ creds: [{ type_: { Passkey: ['a'] } }] }), 'passkeyOnly', 'passkey object form');
      assertEq(cc({ creds: [{ type_: 'Passkey' }] }), 'passkeyOnly', 'passkey unit form');
      assertEq(cc({ creds: [{ type_: 'Password' }, { type_: { Passkey: ['k'] } }] }), 'withPasskey', 'mixed');
      // membership CSV import plan (same fixture matrix as the DOM test)
      const groups = [
        { attrs: { name: ['staff'], member: ['alice@x.test', 'bob@x.test'] } },
        { attrs: { name: ['team'], member: ['carol@x.test'] } }
      ];
      const people = [{ attrs: { name: ['alice'] } }, { attrs: { name: ['bob'] } }, { attrs: { name: ['carol'] } }];
      const plan = w.ShenaReports.membershipImportPlan([
        ['staff', 'alice', 'add'], ['staff', 'carol', 'add'], ['staff', 'bob', 'remove'],
        ['team', 'carol', 'remove'], ['ghost', 'alice', 'add'], ['staff', 'ghosty', 'add'],
        ['staff', 'bob', 'sideways']
      ], groups, people);
      assertEq(plan.map((e) => e.verdict).join(','), 'skip,add,remove,remove,conflict,conflict,conflict',
        'verdicts per row');
      assertEq(plan[5].reason, 'gimport.reason.unknownMember', 'unknown member reason');
      assertEq(plan[6].reason, 'gimport.reason.badAction', 'bad action reason');
    });

    await test('perf: 5k-entry directory renders one page (windowed), stays interactive', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      for (let i = 0; i < 5000; i++) {
        fakePeople.push({ attrs: { name: ['u' + String(i).padStart(4, '0')], displayname: ['User ' + i], uuid: ['px' + i] } });
      }
      try {
        w.location.hash = '#/users';
        const t0 = Date.now();
        w.App.route();
        await sleep(150);
        const view = w.document.getElementById('view');
        const rows = view.querySelectorAll('tbody tr');
        assertEq(rows.length, 15, 'only PAGE_SIZE rows in the DOM for 5004 entries');
        assertIncludes(view.textContent, 'of 334', 'pagination reports the full 334 pages');
        assertIncludes(view.textContent, '5004', 'total count shown');
        assert(Date.now() - t0 < 5000, 'render within a generous budget even in jsdom');
      } finally {
        fakePeople.splice(4); // restore the shared fixture
      }
    });

    await test('a11y: skip link + aria-current on the active nav item', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(30);
      const skip = w.document.querySelector('a.skip-link');
      assert(skip, 'skip link present');
      assertEq(skip.getAttribute('href'), '#view', 'skip link targets the main view');
      const current = w.document.querySelector('.sidebar a.nav-link[aria-current="page"]');
      assert(current, 'active nav item carries aria-current=page');
      assertIncludes(current.textContent, 'Users', 'aria-current marks Users on the users route');
      const reportsLink = [...w.document.querySelectorAll('.sidebar a.nav-link')]
        .find((a) => a.getAttribute('href') === '#/reports');
      assert(reportsLink, 'Reports appears in the nav for people managers');
    });

    await test('locale packs: apply honours only known string keys; load is sandboxed', async () => {
      const dom = makeDom(null);
      const w = dom.window;
      const origSave = w.t('common.save');
      const origDel = w.t('common.delete');
      const applied = w.ShenaI18n.applyPack({ 'common.save': 'Speichern', 'bogus.key': 'x', 'common.cancel': 7 });
      assertEq(applied, 1, 'only known keys with string values applied');
      assertEq(w.t('bogus.key'), 'bogus.key', 'unknown keys never enter the table');
      let fetched = '';
      w.fetch = async (url) => {
        fetched = String(url);
        return { ok: true, status: 200, json: async () => ({ 'common.delete': 'Löschen' }) };
      };
      assertEq(await w.ShenaI18n.loadPack('de'), true, 'pack loads');
      assertIncludes(fetched, 'locales/de.json', 'same-origin pack URL');
      assertEq(w.t('common.delete'), 'Löschen', 'pack override live');
      assertEq(w.ShenaI18n.current(), 'de', 'current locale tracked');
      let threw = false;
      try { await w.ShenaI18n.loadPack('../secrets'); } catch (e) { threw = true; }
      assert(threw, 'traversal-shaped locale codes rejected');
      w.fetch = async () => { throw new Error('must not be called'); };
      assertEq(await w.ShenaI18n.loadPack('en'), false, 'en = core, no fetch at all');
      // Missing pack → error, caller decides (Settings shows the note).
      w.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
      threw = false;
      try { await w.ShenaI18n.loadPack('fr'); } catch (e) { threw = true; }
      assert(threw, 'HTTP 404 pack surfaces as an error');
      // Restore the English core for any later assertions.
      w.ShenaI18n.applyPack({ 'common.save': origSave, 'common.delete': origDel });
      assertEq(w.t('common.save'), origSave, 'English core restored');
    });

    await test('idle watchdog: inactive session is fully signed out', async () => {
      const dom = makeDom([]);
      const w = dom.window;
      w.Store.setUser({ name: 'alice', display_name: 'A', mail: '', roles: [], token: 't', authMethod: 'sso' });
      // Force the SAME-ORIGIN sign-out path (like the production single-origin
      // deployment): the API must live on the window's origin, and jsdom has
      // no fetch — stub it as a successful /ui/logout call.
      w.SHENASA_CONFIG.apiUrl = 'https://shenasa.example.test/v1';
      w.fetch = async (url) => {
        if (String(url).indexOf('/ui/logout') < 0) throw new Error('unexpected fetch ' + url);
        return { ok: true, status: 303 };
      };
      // 0.001 min ≈ 60 ms so the test doesn't wait a real minute; server
      // logout fetch fails offline -> Auth.signOut is expected to degrade.
      // The watchdog wakes at most once/second, so allow >1s plus margin.
      w.SHENASA_CONFIG.idleTimeoutMin = '0.001';
      w.location.hash = '#/dashboard';
      w.App.route(); // arms the watchdog
      await sleep(1800);
      const login = w.document.getElementById('login-root');
      const app = w.document.getElementById('app-root');
      assert(!login.classList.contains('hidden'), 'login shown after idle timeout');
      assert(app.classList.contains('hidden'), 'shell hidden after idle timeout');
      assertIncludes(login.textContent, 'inactivity', 'idle-out message shown');
      assert(!w.Store.isSignedIn(), 'local session cleared');
      // Watchdog must stay disarmed on the login screen (no zombie timers):
      // if it fired twice, the app root could get resurrected.
      dom.window.close();
    });

    await test('settings: renders config, no mock/demo mode anywhere', async () => {
      const dom = makeDom([]);
      const w = dom.window;
      w.Store.setUser({ name: 'alice', display_name: 'A', mail: '', roles: [], token: 't', authMethod: 'sso' });
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(20);
      const view = w.document.getElementById('view');
      assert(view.querySelector('[name=apiUrl]'), 'apiUrl field');
      assert(view.querySelector('[name=oidcClientId]'), 'clientId field');
      assert(view.querySelector('[name=theme]'), 'theme select');
      assert(view.querySelector('[name=idleTimeoutMin]'), 'idle sign-out field');
      assertEq(view.querySelector('[name=idleTimeoutMin]').getAttribute('type'), 'number', 'idle field numeric');
      assert(view.querySelector('[data-settings-test]'), 'test-connection button');
      assertEq(view.querySelector('[name=apiUrl]').value, 'https://idm.example.test/v1', 'apiUrl from URL override');
      assertEq(view.querySelector('[name=oauthBase]').value, 'https://idm.example.test', 'derived origin root shown');
      // Live server compatibility row (X-KANIDM-VERSION driven):
      assert(view.querySelector('[data-server-version-row]'), 'server version row rendered');
      assertEq(view.querySelector('[data-server-version]').textContent, '—', 'no API call yet -> version undetected');
      assert(view.querySelector('[data-server-version-row] .badge'), 'compat badge rendered');
      const low = view.innerHTML.toLowerCase();
      assertNotIncludes(low, 'mock', 'no mock mode');
      assertNotIncludes(low, 'demo', 'no demo mode');
      dom.window.close();
    });

    await test('settings: compatibility check — button, results table, copied report, GET only', async () => {
      const dom = makeDom([]);
      const w = dom.window;
      w.eval(readFile(path.join('js', 'api.js'))); // real client over a fake fetch
      const f = compatFetch({
        '/service_account': { httpStatus: 403, message: 'accessdenied' },
        '/recycle_bin': { httpStatus: 404, message: '<img src=x onerror=window.__pwned=1>' }
      });
      w.fetch = f.fetch;
      let copied = '';
      Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (s) => { copied = s; } } });
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(20);
      const view = w.document.getElementById('view');
      const btn = view.querySelector('[data-server-version-row] [data-compat-run]');
      assert(btn, 'button next to the version badge');
      assertEq(btn.textContent, 'Run compatibility check', 'labelled button');
      assertIncludes(view.querySelector('[data-compat-note]').textContent, 'only tests reads', 'fixed note, before any run');
      const badge = view.querySelector('[data-server-version-row] .badge').outerHTML;
      f.log.length = 0;
      btn.click();
      btn.click(); // ignored while running
      assertEq(btn.getAttribute('aria-disabled'), 'true', 'busy state');
      const status = view.querySelector('[data-compat-status]');
      assertEq(status.getAttribute('role'), 'status', 'live region for screen readers');
      assertIncludes(status.textContent, 'Checking 1 of 8', 'progress announced');
      for (let i = 0; i < 100 && !view.querySelector('[data-compat-copy]'); i++) await sleep(10);
      assertEq(f.log.length, 8, 'one run only');
      assert(f.log.every((r) => r.method === 'GET'), 'GET only');
      assert(!btn.hasAttribute('aria-disabled'), 'button usable again');
      assertIncludes(status.textContent, 'OK: 7 · Not verifiable: 1 · Failed: 1', 'summary');
      const slot = view.querySelector('[data-compat-result]');
      const row = (p) => slot.querySelector('[data-compat-row="' + p + '"]').textContent;
      assertIncludes(slot.textContent, '1.11.2', 'detected version');
      assertIncludes(row('/v1/person'), 'OK', 'ok row');
      assertIncludes(row('/v1/service_account'), 'Not verifiable', '403 row');
      assertIncludes(row('/v1/recycle_bin'), 'HTTP 404', 'failed row with status');
      assertIncludes(row('/v1/recycle_bin'), '<img', 'server message shown as text');
      assert(!slot.querySelector('img, [style], script'), 'message escaped, no inline style/script (CSP)');
      assert(slot.querySelector('table[aria-label] th[scope=row]'), 'accessible table');
      assertEq(view.querySelector('[data-server-version-row] .badge').outerHTML, badge, 'version badge unchanged');
      slot.querySelector('[data-compat-copy]').click();
      await sleep(5);
      assertIncludes(copied, '[Failed] /v1/recycle_bin — HTTP 404', 'report copied');
      assertNotIncludes(copied, 'img', 'server message kept out of the report');
      dom.window.close();
    });

    await test('settings: compatibility check stops when the user leaves the page', async () => {
      const dom = makeDom([]);
      const w = dom.window;
      w.eval(readFile(path.join('js', 'api.js')));
      const f = compatFetch();
      w.fetch = f.fetch;
      w.location.hash = '#/settings';
      w.App.route();
      await sleep(20);
      f.log.length = 0;
      w.document.querySelector('[data-compat-run]').click();
      w.document.getElementById('view').innerHTML = '';
      await sleep(60);
      assertEq(f.log.length, 1, 'no further requests');
      dom.window.close();
    });

    await test('XSS: injected <img> in displayname stays inert', async () => {
      const dom = makeDom(['idm_people_admins']);
      const w = dom.window;
      w.location.hash = '#/users';
      w.App.route();
      await sleep(20);
      const view = w.document.getElementById('view');
      assert(!view.querySelector('img'), 'no <img> element materialised');
      assertIncludes(view.innerHTML, '&lt;img', 'payload rendered as escaped text');
      assertEq(typeof w.__pwned, 'undefined', 'no handler executed');
      // user detail page too
      w.location.hash = '#/users/carol';
      w.App.route();
      await sleep(20);
      assert(!view.querySelector('img'), 'no <img> on detail page');
      assertIncludes(view.innerHTML, '&lt;img', 'escaped on detail page');
      dom.window.close();
    });
  }

  // ------------------------------------------------------------------
  console.log(`\npassed: ${passed}, failed: ${failed}, skipped: ${skipped}`);
  if (failed) {
    console.error('\nFAILURES:');
    for (const f of failures) console.error(`  - ${f.name}: ${f.err && f.err.message ? f.err.message : f.err}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('test runner crashed:', err);
  process.exit(2);
});
