// The field that says where an SSH host is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCommand, parseTarget, targetText } from '../ui/js/ssh-target.js';

const said = (text) => Object.fromEntries(Object.entries(parseTarget(text)).filter(([, v]) => v && !(Array.isArray(v) && !v.length)));

test('user, host and port', () => {
  assert.deepEqual(said('example.com'), { host: 'example.com' });
  assert.deepEqual(said('me@example.com:2222'), { host: 'example.com', user: 'me', port: 2222 });
  assert.deepEqual(said('  ssh://me@example.com:2222/  '), { host: 'example.com', user: 'me', port: 2222 });
});

test('the last @ separates the user from the host', () => {
  assert.deepEqual(said('me@corp.example@gateway'), { host: 'gateway', user: 'me@corp.example' });
});

test('IPv6 needs brackets only with a port', () => {
  assert.deepEqual(said('fe80::1'), { host: 'fe80::1' });
  assert.deepEqual(said('me@[fe80::1]:22'), { host: 'fe80::1', user: 'me', port: 22 });
});

test('a port that cannot be one is reported, not used', () => {
  for (const s of ['h:0', 'h:65536', 'h:abc', 'h:']) {
    const r = parseTarget(s);
    assert.equal(r.badPort, true, s);
    assert.equal(r.port, null, s);
  }
});

test('a pasted ssh command: options before or after the host, joined or not', () => {
  assert.deepEqual(said('ssh -p 2222 -i ~/.ssh/id me@box'), { host: 'box', user: 'me', port: 2222, identity_file: '~/.ssh/id' });
  assert.deepEqual(said('ssh box -p2222 -J jump'), { host: 'box', port: 2222, proxy_jump: 'jump' });
  assert.deepEqual(said('ssh -o Port=2200 -o "User me" -oProxyJump=j box'), { host: 'box', user: 'me', port: 2200, proxy_jump: 'j' });
});

test('options win over what stands in the destination, as in ssh', () => {
  assert.deepEqual(said('ssh -l root -p 1 me@box'), { host: 'box', user: 'root', port: 1 });
});

test('what a saved host has no place for is named', () => {
  assert.deepEqual(parseTarget('ssh -A -L 80:localhost:80 -o Compression=yes box uptime -p').ignored, ['-A', '-L 80:localhost:80', '-o Compression', 'uptime -p']);
  assert.deepEqual(parseTarget('ssh -tt box').ignored, []);
});

test('only "ssh " starts a command', () => {
  assert.equal(isCommand(' ssh box'), true);
  assert.equal(isCommand('sshbox'), false);
  assert.equal(isCommand('ssh.example.com'), false);
  assert.equal(isCommand(null), false);
});

test('a saved host is written as it would be typed', () => {
  assert.equal(targetText({ hostname: 'box', user: 'me', port: 22 }), 'me@box');
  assert.equal(targetText({ hostname: 'box', port: 2222 }), 'box:2222');
  assert.equal(targetText({ hostname: 'fe80::1', port: 2222 }), '[fe80::1]:2222');
  assert.equal(targetText({ alias: 'work', hostname: '10.0.0.1' }), 'work');
  for (const s of ['me@box', 'box:2222', 'me@[fe80::1]:2222']) assert.equal(targetText(parseTarget(s)), s);
});
