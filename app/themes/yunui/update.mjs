// npm run update [-- <commit|tag|branch>]: pin that commit of YunUI (default: the newest on main), install, build.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const run = (cmd, args, stdio = 'inherit') => execFileSync(cmd, args, { cwd: import.meta.dirname, stdio, encoding: 'utf8' });
const ref = process.argv[2] || 'main';
const sha = /^[0-9a-f]{40}$/.test(ref) ? ref : run('git', ['ls-remote', 'https://github.com/YuhuanStudio/YunUI.git', ref, `${ref}^{}`], 'pipe').trim().split('\n').pop().split('\t')[0];
if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`YunUI has no "${ref}"`);
const file = new URL('package.json', import.meta.url);
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const old = pkg.devDependencies['@yuhuanowo/yunui'].split('#')[1];
pkg.devDependencies['@yuhuanowo/yunui'] = `git+https://github.com/YuhuanStudio/YunUI.git#${sha}`;
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`YunUI ${old?.slice(0, 7)} → ${sha.slice(0, 7)}`);
run('npm', ['install', '--no-audit', '--no-fund']);
run('npm', ['run', '-s', 'build']);
