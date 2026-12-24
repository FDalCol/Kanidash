/*
 * hostscript.js — fills in js/host-enroll.sh, the host enrolment script.
 *
 * Pure functions, no DOM access. The script itself is a plain shell file, so
 * that it can be read, linted and tested on its own; only the lines between
 * its two "settings" markers are replaced here. Every value is checked
 * against a strict pattern AND single-quoted for the shell. The script checks
 * the values again, because they end up in system files.
 */
(function (global) {
  'use strict';

  var TEMPLATE_URL = 'js/host-enroll.sh';
  var FILE_NAME = 'host-enroll.sh';
  var BEGIN = '# >>> settings\n';
  var END = '# <<< settings\n';

  // kanidm-unixd defaults (unix_integration/common/src/constants.rs);
  // the shell is the one the Debian packages are built with
  // (libs/profiles/release_debian.toml).
  var DEFAULTS = { mode: 'key', shell: '/bin/bash', homeAttr: 'uuid', homeAlias: 'spn',
    nameFormat: 'spn', useEtcSkel: false };
  var MODES = ['key', 'password'];
  var HOME_ATTRS = ['uuid', 'name', 'spn'];
  var HOME_ALIASES = ['spn', 'name', 'uuid', 'none'];
  var NAME_FORMATS = ['spn', 'name'];

  var HTTPS_RE = /^https:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$/;
  var LOCAL_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/;
  var UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  var NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
  var SHELL_RE = /^\/[A-Za-z0-9._\/-]{1,254}$/;

  function isGroup(g) {
    return !!g && UUID_RE.test(String(g.uuid)) && NAME_RE.test(String(g.name));
  }

  function isSudoGroup(g) {
    return !!g && NAME_RE.test(String(g.name)) && /^[1-9][0-9]{3,9}$/.test(String(g.gid)) &&
      global.Validation.gidNumber(g.gid).ok;
  }

  // Returns { ok, errors: { field: i18n key } }.
  function validate(o) {
    var errors = {};
    var url = String(o.serverUrl);
    if (!HTTPS_RE.test(url) && !LOCAL_RE.test(url)) errors.serverUrl = 'enroll.error.url';
    if (MODES.indexOf(o.mode) < 0) errors.mode = 'enroll.error.choice';
    if (!o.groups || !o.groups.length) errors.groups = 'enroll.error.groups';
    else if (!o.groups.every(isGroup)) errors.groups = 'enroll.error.choice';
    if (o.sudoGroup && !isSudoGroup(o.sudoGroup)) errors.sudoGroup = 'enroll.error.choice';
    if (!SHELL_RE.test(String(o.shell))) errors.shell = 'enroll.error.shell';
    if (HOME_ATTRS.indexOf(o.homeAttr) < 0) errors.homeAttr = 'enroll.error.choice';
    if (HOME_ALIASES.indexOf(o.homeAlias) < 0) errors.homeAlias = 'enroll.error.choice';
    if (NAME_FORMATS.indexOf(o.nameFormat) < 0) errors.nameFormat = 'enroll.error.choice';
    return { ok: Object.keys(errors).length === 0, errors: errors };
  }

  // The choices to remember in the browser. Turning off SSH passwords is left
  // out on purpose: it can lock people out, so it is asked for every time.
  function choicesToSave(o) {
    function ref(g) { return { uuid: g.uuid, name: g.name }; }
    return {
      server: o.serverUrl, mode: o.mode, groups: o.groups.map(ref), sudoGroup: o.sudoGroup ? ref(o.sudoGroup) : null,
      shell: o.shell, homeAttr: o.homeAttr, homeAlias: o.homeAlias, nameFormat: o.nameFormat, useEtcSkel: o.useEtcSkel
    };
  }

  // The form to show: the saved choices where they are still valid, else the
  // defaults. saved can be anything, it comes from the browser's storage.
  // Groups are found by uuid; missing lists the names of those not found.
  function initialChoices(saved, groups, serverUrl) {
    var out = { mode: DEFAULTS.mode, groups: [], sudoGroup: null, shell: DEFAULTS.shell, homeAttr: DEFAULTS.homeAttr,
      homeAlias: DEFAULTS.homeAlias, nameFormat: DEFAULTS.nameFormat, useEtcSkel: DEFAULTS.useEtcSkel,
      restored: false, missing: [] };
    if (!saved || typeof saved !== 'object' || saved.server !== serverUrl) return out;
    out.restored = true;
    function pick(name, allowed) { if (allowed.indexOf(saved[name]) >= 0) out[name] = saved[name]; }
    function find(ref, usable) {
      if (!ref || typeof ref !== 'object') return null;
      var found = groups.filter(function (g) { return g.uuid === ref.uuid && usable(g); })[0] || null;
      if (!found && NAME_RE.test(String(ref.name)) && out.missing.indexOf(ref.name) < 0) out.missing.push(ref.name);
      return found;
    }
    pick('mode', MODES);
    pick('homeAttr', HOME_ATTRS);
    pick('homeAlias', HOME_ALIASES);
    pick('nameFormat', NAME_FORMATS);
    pick('useEtcSkel', [true, false]);
    if (typeof saved.shell === 'string' && SHELL_RE.test(saved.shell)) out.shell = saved.shell;
    if (Array.isArray(saved.groups)) {
      out.groups = saved.groups.map(function (g) { return find(g, isGroup); }).filter(Boolean);
    }
    out.sudoGroup = find(saved.sudoGroup, isSudoGroup);
    return out;
  }

  // Inside single quotes the shell takes every character literally; only the
  // quote itself has to leave them. Control characters are never valid here.
  function quote(v) {
    var s = String(v);
    if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error('control character in a script value');
    return "'" + s.replace(/'/g, "'\\''") + "'";
  }

  function quoteList(values) { return '(' + values.map(quote).join(' ') + ')'; }

  function settings(o) {
    return [
      'KANIDM_URL=' + quote(o.serverUrl),
      'ACCESS_MODE=' + quote(o.mode),
      'LOGIN_GROUPS=' + quoteList(o.groups.map(function (g) { return g.uuid; })),
      'LOGIN_GROUP_NAMES=' + quoteList(o.groups.map(function (g) { return g.name; })),
      'DISABLE_SSH_PASSWORDS=' + quote(o.disableSshPasswords === true ? 'yes' : 'no'),
      'SUDO_GID=' + quote(o.sudoGroup ? o.sudoGroup.gid : ''),
      'SUDO_GROUP_NAME=' + quote(o.sudoGroup ? o.sudoGroup.name : ''),
      'DEFAULT_SHELL=' + quote(o.shell),
      'HOME_ATTR=' + quote(o.homeAttr),
      'HOME_ALIAS=' + quote(o.homeAlias),
      'NAME_FORMAT=' + quote(o.nameFormat),
      'USE_ETC_SKEL=' + quote(o.useEtcSkel === true ? 'yes' : 'no')
    ].join('\n') + '\n';
  }

  // A web server that answers a missing file with index.html, or a proxy that
  // changes it, must not end up as a script.
  function build(template, o) {
    if (!validate(o).ok) throw new Error('invalid host script options');
    var text = String(template).replace(/\r\n/g, '\n');
    var a = text.split(BEGIN);
    var b = a.length === 2 ? a[1].split(END) : [];
    if (text.indexOf('#!/usr/bin/env bash\n') !== 0 || b.length !== 2) {
      throw new Error(global.t('enroll.error.template'));
    }
    return a[0] + BEGIN + settings(o) + END + b[1];
  }

  async function loadTemplate() {
    var res = await global.fetch(TEMPLATE_URL, { credentials: 'same-origin', cache: 'no-cache' });
    if (!res.ok) throw new Error(global.t('enroll.error.template'));
    return res.text();
  }

  global.HostScript = {
    DEFAULTS: DEFAULTS,
    HOME_ATTRS: HOME_ATTRS,
    HOME_ALIASES: HOME_ALIASES,
    NAME_FORMATS: NAME_FORMATS,
    FILE_NAME: FILE_NAME,
    isGroup: isGroup,
    isSudoGroup: isSudoGroup,
    validate: validate,
    choicesToSave: choicesToSave,
    initialChoices: initialChoices,
    quote: quote,
    build: build,
    loadTemplate: loadTemplate
  };
})(typeof window !== 'undefined' ? window : globalThis);
