#!/usr/bin/env node
/*
 * host-script-variants.js — every combination of the "Enroll a host" page.
 *
 *   node test/host-script-variants.js DIR [SERVER_URL GROUP_UUID GROUP_NAME GROUP_GID]
 *
 * writes one script per combination to DIR, for ShellCheck and for the dry
 * runs in containers (test/host-enroll.sh), plus quoting.sh, which checks with
 * a real shell that hostile values stay literal. The smoke tests use the lists.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function load() {
  const win = vm.createContext({ console });
  for (const f of ['i18n.js', 'validation.js', 'hostscript.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'), win, { filename: f });
  }
  return win.HostScript;
}

const template = () => fs.readFileSync(path.join(ROOT, 'js', 'host-enroll.sh'), 'utf8');

function variants(serverUrl, group) {
  const second = { uuid: '11111111-2222-4333-8444-555555555555', name: 'second.group_2-b', gid: '20099' };
  const list = [];
  for (const mode of ['key', 'password']) {
    for (const ssh of [false, true]) {
      for (const sudo of [false, true]) {
        list.push({
          name: [mode, ssh ? 'nosshpw' : 'sshpw', sudo ? 'sudo' : 'nosudo'].join('-'),
          options: {
            serverUrl, mode, groups: sudo ? [group, second] : [group],
            disableSshPasswords: ssh, sudoGroup: sudo ? group : null,
            shell: ssh ? '/bin/sh' : '/bin/bash',
            homeAttr: sudo ? 'name' : 'uuid',
            homeAlias: sudo ? (ssh ? 'uuid' : 'none') : (ssh ? 'name' : 'spn'),
            nameFormat: ssh ? 'name' : 'spn',
            useEtcSkel: sudo
          }
        });
      }
    }
  }
  return list;
}

// Values that must reach the script unchanged and never run as commands.
const HOSTILE = ["'; touch PWNED; '", "it's", "'", "''", '$(touch PWNED)', '`touch PWNED`', '"${HOME}"',
  '\\', "\\'", 'a b  c', '*', '~', '!!', '# no comment', '-n', '&& touch PWNED', '\u2019\u00e8', ''];

function quotingTest(HostScript) {
  return '#!/usr/bin/env bash\n# shellcheck disable=SC1003,SC1112,SC2016,SC2088\nset -eu\ncheck() { ' +
    '[ "$(printf %s "$1" | base64 -w0)" = "$2" ] || { echo "changed: $1" >&2; exit 1; }; }\n' +
    HOSTILE.map((v) => 'check ' + HostScript.quote(v) + ' "' + Buffer.from(v).toString('base64') + '"\n').join('') +
    '[ ! -e PWNED ]\n';
}

module.exports = { variants, template, HOSTILE };

if (require.main === module) {
  const [dir, url, uuid, name, gid] = process.argv.slice(2);
  if (!dir) {
    console.error('usage: host-script-variants.js DIR [SERVER_URL GROUP_UUID GROUP_NAME GROUP_GID]');
    process.exit(2);
  }
  const HostScript = load();
  const group = url ? { uuid, name, gid } : { uuid: '00000000-1111-4222-8333-444444444444', name: 'linux_users', gid: '20003' };
  fs.mkdirSync(dir, { recursive: true });
  for (const v of variants(url || 'https://idm.example.com', group)) {
    fs.writeFileSync(path.join(dir, v.name + '.sh'), HostScript.build(template(), v.options));
  }
  fs.writeFileSync(path.join(dir, 'quoting.sh'), quotingTest(HostScript));
}
