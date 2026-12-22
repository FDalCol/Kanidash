/*
 * validation.js — client-side form validation for Shenasa.
 *
 * Pure functions, no DOM access. Validators return { ok, message } and the
 * form-level helpers return { ok, errors: { field: message } }.
 * Client-side validation is a UX aid only; the Kanidm server always
 * re-validates authoritatively.
 */
(function (global) {
  'use strict';

  // Kanidm account/group name (iname) rules, verified against the v1.10.5
  // source: INAME_RE = ^[a-z][a-z0-9-_\.]{0,63}$ (server/lib/src/value.rs)
  // — must START with a lowercase letter, then letters, digits, '-', '_'
  // and '.'. Dots ARE allowed (e.g. firstname.lastname). The server also
  // rejects UUID-shaped names and the reserved names "root"/"dn=token"
  // (DISALLOWED_NAMES). The server lowercases names; we reject uppercase
  // up-front so the user sees the actual name they will get.
  var USERNAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
  // Pragmatic RFC-5322-ish email check (not exhaustive by design).
  var EMAIL_RE = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  var ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;

  function res(ok, message) { return { ok: ok, message: message || '' }; }

  function username(v) {
    if (typeof v !== 'string' || v.length === 0) return res(false, 'Username is required.');
    if (v.length > 64) return res(false, 'Username must be at most 64 characters.');
    if (v !== v.toLowerCase()) return res(false, 'Username must be lowercase (the server lowercases names).');
    if (!USERNAME_RE.test(v)) {
      return res(false, 'Username must start with a lowercase letter; then lowercase letters, digits, dots (.), hyphens (-) and underscores (_) are allowed.');
    }
    if (v === 'root' || v === 'dn=token') return res(false, 'This name is reserved by the server.');
    return res(true);
  }

  function displayName(v) {
    if (typeof v !== 'string' || v.trim().length === 0) return res(false, 'Display name is required.');
    if (v.length > 128) return res(false, 'Display name must be at most 128 characters.');
    return res(true);
  }

  function email(v, required) {
    if (typeof v !== 'string' || v.trim() === '') {
      return required ? res(false, 'Email address is required.') : res(true);
    }
    if (v.length > 254) return res(false, 'Email address is too long.');
    if (!EMAIL_RE.test(v)) return res(false, 'Invalid email address format.');
    return res(true);
  }

  // Accepts empty (optional), "YYYY-MM-DD" or an RFC 3339 timestamp.
  function isoDate(v, label) {
    if (typeof v !== 'string' || v.trim() === '') return res(true);
    if (!ISO_DATE_RE.test(v.trim())) {
      return res(false, (label || 'Date') + ' must be a valid date (YYYY-MM-DD).');
    }
    var d = new Date(v.trim());
    if (isNaN(d.getTime())) return res(false, (label || 'Date') + ' is not a valid date.');
    return res(true);
  }

  function inviteDays(v) {
    var n = Number(v);
    if (v === '' || v == null || isNaN(n) || Math.floor(n) !== n) {
      return res(false, 'Validity must be a whole number of days.');
    }
    if (n < 1 || n > 365) return res(false, 'Validity must be between 1 and 365 days.');
    return res(true);
  }

  function isUuid(v) {
    return typeof v === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v.trim());
  }

  function run(data, rules) {
    var errors = {};
    var ok = true;
    for (var field in rules) {
      if (!Object.prototype.hasOwnProperty.call(rules, field)) continue;
      var r = rules[field](data == null ? undefined : data[field]);
      if (!r.ok) { errors[field] = r.message; ok = false; }
    }
    return { ok: ok, errors: errors };
  }

  var Validation = {
    username: username,
    isUuid: isUuid,
    displayName: displayName,
    email: email,
    isoDate: isoDate,
    inviteDays: inviteDays,

    personForm: function (data, opts) {
      opts = opts || {};
      var rules = {
        displayname: displayName,
        mail: function (v) { return email(v, !!opts.mailRequired); },
        validFrom: function (v) { return isoDate(v, 'Valid from'); },
        expire: function (v) { return isoDate(v, 'Expiry'); }
      };
      if (!opts.skipUsername) rules.name = username;
      return run(data, rules);
    },

    groupForm: function (data, opts) {
      opts = opts || {};
      var rules = {
        description: function (v) {
          // Optional free text (Kanidm Description attribute).
          if (v == null || v === '') return res(true);
          if (typeof v !== 'string' || v.length > 256) {
            return res(false, 'Description must be at most 256 characters.');
          }
          return res(true);
        },
        entryManagedBy: function (v) {
          // Optional; when present must be a valid group name, or the UUID
          // Kanidm 1.12 returns when its name is not readable (the server
          // takes both, name_to_uuid in server/lib/src/server/mod.rs).
          if (typeof v !== 'string' || v.trim() === '' || isUuid(v)) return res(true);
          var r = username(v);
          return r.ok ? res(true) : res(false, 'Managed-by must be a valid group name.');
        }
      };
      if (!opts.skipUsername) rules.name = username;
      return run(data, rules);
    },

    // Domain settings: only the display name is free text (empty = leave
    // unset); the recovery toggle is a checkbox.
    domainSettingsForm: function (data) {
      var rules = {
        domainDisplayName: function (v) {
          if (v == null || v === '') return res(true);
          return displayName(v);
        }
      };
      return run(data, rules);
    },

    // Absolute https URL — Kanidm requires https redirect/landing URLs for
    // OAuth2 clients (http is only ever allowed for localhost dev clients
    // with an explicit opt-in attribute, which Shenasa does not expose).
    httpsUrl: function (v, label) {
      label = label || 'URL';
      if (typeof v !== 'string' || v.trim() === '') return res(false, label + ' is required.');
      // Regex-only (no URL constructor dependency in tests/workers); the
      // SERVER re-validates authoritatively — this just catches typos.
      if (!/^https:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(\/[^\s]*)?$/.test(v.trim())) {
        return res(false, label + ' must be a valid absolute https:// URL (e.g. https://app.example.com/callback) — plain http is not accepted by Kanidm here.');
      }
      return res(true);
    },

    // API / OIDC connection URLs: https anywhere, http only to loopback.
    // Rejects javascript:, data:, file: and remote http so a Settings (or
    // ?apiUrl=) value cannot become an XSS or mixed-content sink.
    serviceUrl: function (v, label) {
      label = label || 'URL';
      if (typeof v !== 'string' || v.trim() === '') return res(false, label + ' is required.');
      var checker = global.ShenaConfig && global.ShenaConfig.isSafeHttpUrl;
      if (checker ? !checker(v.trim()) : !/^https:\/\//i.test(v.trim())) {
        return res(false, label + ' must be an https:// URL (http://localhost is allowed for local development).');
      }
      return res(true);
    },

    // Whitespace/comma separated OIDC-ish tokens (scopes / claim values).
    tokenList: function (v, label) {
      label = label || 'Value list';
      if (typeof v !== 'string' || v.trim() === '') return res(false, label + ' is required.');
      var parts = v.trim().split(/[\s,]+/);
      for (var i = 0; i < parts.length; i++) {
        if (!/^[a-zA-Z0-9_.:*-]{1,64}$/.test(parts[i])) {
          return res(false, label + ': "' + parts[i] + '" is not a valid token (letters, digits, _ . : * -).');
        }
      }
      return res(true);
    },

    // OAuth2 client create/edit form. Landing URL required (https).
    // Kanidm does NOT derive oauth2_rs_origin from landing — the UI
    // PATCHes that attribute after create.
    oauthClientForm: function (data, opts) {
      opts = opts || {};
      var rules = {
        displayname: displayName,
        originLanding: function (v) { return Validation.httpsUrl(v, 'Landing URL'); }
      };
      if (!opts.skipName) rules.name = username;
      return run(data, rules);
    },

    // Service account create form — the server REQUIRES entry_managed_by.
    serviceAccountForm: function (data, opts) {
      opts = opts || {};
      var rules = {
        displayname: displayName,
        entryManagedBy: function (v) {
          if (typeof v !== 'string' || v.trim() === '') {
            return res(false, 'Managed-by group is required — Kanidm rejects service accounts without one.');
          }
          var r = username(v.trim());
          return r.ok ? res(true) : res(false, 'Managed-by must be a valid group name.');
        }
      };
      if (!opts.skipName) rules.name = username;
      return run(data, rules);
    },

    // API token issue form: label required; expiry optional ISO date/datetime.
    apiTokenForm: function (data) {
      var rules = {
        label: function (v) {
          if (typeof v !== 'string' || v.trim() === '') return res(false, 'Label is required (e.g. "ci-deploy").');
          if (v.length > 64) return res(false, 'Label must be at most 64 characters.');
          return res(true);
        },
        expiry: function (v) { return isoDate(v, 'Expiry'); }
      };
      return run(data, rules);
    }
  };

  // ---- POSIX extension & SSH public keys ----------------------------------
  // Messages go through t() (i18n.js loads before this module; t is read
  // at call time, so the pure-logic tests work without a DOM).
  function tr(key, vars) {
    return typeof global.t === 'function' ? global.t(key, vars) : key;
  }

  // GID ranges the server accepts (server/lib/src/plugins/gidnumber.rs,
  // apply_gidnumber): 1000–60000, 60578–61183, 65520–65533 and
  // 65536–2147483647. The last is the union of three contiguous upstream
  // ranges (UNUSED_C, the nspawn range the server accepts but does not
  // advertise, and UNUSED_D). Everything else overlaps a system range and
  // is refused with PL0001GidOverlapsSystemRange.
  var GID_RANGES = [[1000, 60000], [60578, 61183], [65520, 65533], [65536, 2147483647]];

  // Optional: empty means "let the server decide / keep the current one".
  function gidNumber(v) {
    var s = v == null ? '' : String(v).trim();
    if (s === '') return res(true);
    if (!/^[0-9]{1,10}$/.test(s)) return res(false, tr('validation.gid.format'));
    var n = Number(s);
    for (var i = 0; i < GID_RANGES.length; i++) {
      if (n >= GID_RANGES[i][0] && n <= GID_RANGES[i][1]) return res(true);
    }
    return res(false, tr('validation.gid.range', { value: s }));
  }

  // Optional absolute path. loginshell is an iutf8 value, which the server
  // LOWERCASES (Value::new_iutf8, server/lib/src/value.rs) — reject
  // uppercase up-front so the admin sees the value that will be stored.
  function loginShell(v) {
    var s = v == null ? '' : String(v).trim();
    if (s === '') return res(true);
    if (s.length > 255 || !/^\/[^\s\u0000-\u001f\u007f]*$/.test(s)) {
      return res(false, tr('validation.shell.format'));
    }
    if (s !== s.toLowerCase()) return res(false, tr('validation.shell.lowercase'));
    return res(true);
  }

  // The server only requires a non-empty single-line tag without control
  // characters (ValueSetSshKey::validate). Shenasa is stricter on purpose:
  // ':' would make the "tag: key" read-back ambiguous and '/' does not
  // survive every reverse proxy in the DELETE path segment.
  function sshTag(v) {
    var s = v == null ? '' : String(v).trim();
    if (s === '') return res(false, tr('validation.ssh.tag.required'));
    if (s.length > 64 || /[:\/\\\u0000-\u001f\u007f]/.test(s)) {
      return res(false, tr('validation.ssh.tag.format'));
    }
    return res(true);
  }

  var PRIVATE_KEY_RE = /PRIVATE KEY-----|PuTTY-User-Key-File-/;
  // Key types the server's parser accepts. Kanidm (v1.10.5 and v1.11.0,
  // Cargo.lock: sshkey-attest 0.6.1-dev, sshkeys 0.3.4) parses with
  // SshPublicKey::from_string, where sshkey_attest::proto::PublicKey is a
  // re-export of sshkeys::PublicKey (sshkey-attest src/proto.rs:6).
  // sshkeys 0.3.4 src/pubkey.rs:274 from_string resolves the type name with
  // KeyType::from_name (src/keytype.rs:68-187): the first eight plain types
  // below (ssh-dss included), plus five *-cert-v01@openssh.com certificate
  // types. Kanidm v1.12.4 moved to sshkey-attest 0.6.3 / sshkeys 0.4.0, which
  // adds ssh-mldsa44-ed25519 and its -cert form (keytype.rs:188-203); servers
  // up to v1.12.3 answer 400 to it (see sshKeyModal in js/pages.js).
  // Certificates are refused separately: from_string reads them with the
  // plain-key layout (from_reader, pubkey.rs:364), so the certificate
  // nonce would be stored as the key. The blob is decoded with base64's
  // STANDARD engine (pubkey.rs:314). from_string keeps only the first line and
  // silently drops the rest (pubkey.rs:276), so multi-line input is
  // rejected here rather than half-stored. The type name must also match
  // the one inside the blob (KeyTypeMismatch, pubkey.rs:318-320); the server
  // checks that.
  var SSH_PUBKEY_RE = /^(ssh-ed25519|ssh-rsa|ssh-dss|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-mldsa44-ed25519) [A-Za-z0-9+\/]+={0,2}( [^\r\n]*)?$/;
  var SSH_CERT_RE = /^(ssh-rsa|ssh-dss|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-ed25519|ssh-mldsa44-ed25519)-cert(-v01@openssh\.com)?\s/;

  // One OpenSSH public-key line. A pasted PRIVATE key is refused with its
  // own message so it is never sent to the server. The server re-parses
  // the key authoritatively (SshPublicKey::from_string).
  function sshPublicKey(v) {
    var s = v == null ? '' : String(v).trim();
    if (s === '') return res(false, tr('validation.ssh.key.required'));
    if (PRIVATE_KEY_RE.test(s)) return res(false, tr('validation.ssh.key.private'));
    if (SSH_CERT_RE.test(s)) return res(false, tr('validation.ssh.key.cert'));
    if (!SSH_PUBKEY_RE.test(s.replace(/[ \t]+/g, ' '))) return res(false, tr('validation.ssh.key.format'));
    return res(true);
  }

  Validation.gidNumber = gidNumber;
  Validation.loginShell = loginShell;
  Validation.sshTag = sshTag;
  Validation.sshPublicKey = sshPublicKey;
  Validation.looksLikePrivateKey = function (v) { return PRIVATE_KEY_RE.test(String(v == null ? '' : v)); };
  Validation.GID_RANGES = GID_RANGES;

  Validation.unixAccountForm = function (data) {
    return run(data, { gidnumber: gidNumber, shell: loginShell });
  };
  Validation.unixGroupForm = function (data) {
    return run(data, { gidnumber: gidNumber });
  };
  // existingTags: tags already on the entry. A duplicate tag is a silent
  // no-op on the server (ValueSetSshKey::insert_checked), so block it here.
  Validation.sshKeyForm = function (data, existingTags) {
    var result = run(data, { tag: sshTag, key: sshPublicKey });
    var tag = data && data.tag != null ? String(data.tag).trim() : '';
    if (!result.errors.tag && existingTags && existingTags.indexOf(tag) >= 0) {
      result.errors.tag = tr('validation.ssh.tag.duplicate', { tag: tag });
      result.ok = false;
    }
    return result;
  };

  // Small standalone helpers (also used by list pages).
  Validation.parseTokenList = function (v) {
    return String(v == null ? '' : v).trim().split(/[\s,]+/).filter(Boolean);
  };

  global.Validation = Validation;
})(typeof window !== 'undefined' ? window : globalThis);
