// A table copied out of an answer: for a spreadsheet, a file, a note, a page.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { toCsv, toHtml, toMarkdown, toTsv } = await import('../ui/js/tables.js');

const table = { head: ['Name', 'Cost'], rows: [['a, "b"', '1|2'], ['line\nbreak', 'tab\there']], align: ['', 'right'] };

test('tabs for a spreadsheet: a cell stays one cell', () => {
  assert.equal(toTsv(table), 'Name\tCost\na, "b"\t1|2\nline break\ttab here');
});

test('CSV quotes what would break it', () => {
  assert.equal(toCsv(table), 'Name,Cost\r\n"a, ""b""",1|2\r\n"line\nbreak",tab\there');
});

test('Markdown keeps the columns and their sides', () => {
  assert.equal(toMarkdown(table), '| Name | Cost |\n| --- | ---: |\n| a, "b" | 1\\|2 |\n| line<br>break | tab\there |');
});

test('HTML says nothing a cell could add', () => {
  const out = toHtml({ head: ['<b>'], rows: [['<script>x</script>']], align: ['center'] });
  assert.doesNotMatch(out, /<script|<b>/);
  assert.match(out, /<th style="text-align:center">&lt;b&gt;<\/th>/);
});
