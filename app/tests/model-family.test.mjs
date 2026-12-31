// Whose model it is, from its name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAMILY_NAME, modelFamily, modelLogo } from '../ui/js/icons.js';

const check = (rows) => rows.forEach(([id, fam]) => assert.equal(modelFamily(id), fam, id));

test('by a word in the name', () => check([
  ['qwen4-max', 'qwen'], ['QwQ-32B', 'qwen'], ['claude-opus-5', 'claude'], ['gpt-5.2-codex', 'openai'], ['o3-mini', 'openai'],
  ['glm-5', 'zhipu'], ['gemma-3', 'gemma'], ['wan2.5-t2v', 'alibaba'], ['kimi-k2', 'kimi'], ['codestral-latest', 'mistral'], ['phi-4', 'microsoft'],
]));

test('the maker in front of the name counts first', () => check([
  ['nvidia/llama-3.1-nemotron-70b', 'nvidia'], ['google/gemma-3-27b', 'gemma'], ['google/gemini-3-pro', 'gemini'], ['deepseek-ai/deepseek-r1-distill-qwen-32b', 'deepseek'], ['~anthropic/claude-latest', 'claude'],
]));

test('a path of the service is no maker', () => check([['accounts/fireworks/models/llama-v3p3-70b', 'meta'], ['Pro/zai-org/GLM-5', 'zhipu']]));

test('a model made from another one belongs to who made it', () => check([['llama-3.1-nemotron', 'nvidia'], ['hermes-3-llama-3.1', 'nous'], ['deepseek-r1-distill-qwen', 'deepseek']]));

test('words that only contain a name', () => check([['foo1-large', 'other'], ['taiwan-news', 'other'], ['yield-model', 'other'], ['', 'other'], [null, 'other']]));

test('every family has a name', () => {
  for (const id of ['qwen4', 'claude', 'gpt', 'unknown-thing']) assert.ok(FAMILY_NAME[modelFamily(id)]);
});

test('a name cannot put anything into the picture', () => {
  assert.doesNotMatch(modelLogo('"><script>', '"><script>alert(1)</script>').s, /<script/);
});
