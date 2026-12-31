// A SKILL.md pasted into the form, and the name a skill is called by.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { readSkillMd, skillName } = await import('../ui/js/skills-page.js');

test('a name as it is typed in a message', () => {
  assert.equal(skillName(' Weekly Report! '), 'weekly-report');
  assert.equal(skillName('週報 v2.1'), '週報-v2.1');
  assert.equal(skillName('../../etc'), 'etc');
  assert.equal(skillName('--x--'), 'x');
  assert.equal(skillName(null), '');
  assert.equal(skillName('a'.repeat(99)).length, 64);
});

test('name, description and body', () => {
  assert.deepEqual(readSkillMd('---\nname: report\ndescription: "Say \\"hi\\""\n---\n\n# Do it\n'), { name: 'report', description: 'Say "hi"', body: '# Do it' });
  assert.equal(readSkillMd("---\r\nname: 'it''s'\r\n---\r\nx").name, "it's");
});

test('a description over several lines', () => {
  const md = '---\nname: a\ndescription: >-\n  one\n  two\nlicense: MIT\n---\n';
  assert.equal(readSkillMd(md).description, 'one two');
});

test('other text is no skill', () => {
  for (const text of ['', null, '# Title', '---\nlicense: MIT\n---\nx', '---\nname: a\nno end']) assert.equal(readSkillMd(text), null, String(text));
});
