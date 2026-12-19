/**
 * Tests for secret redaction (REQ-008): known shapes are replaced, look-alikes that carry meaning are kept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, redactDeep } from "../src/core/redact.js";

test("redacts API keys, GitHub tokens and AWS keys by name", () => {
  const out = redact("key sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 and ghp_abcdefghijklmnopqrstuvwxyz0123456789 and AKIAABCDEFGHIJKLMNOP");
  assert.match(out, /\[redacted: api key\]/);
  assert.match(out, /\[redacted: github token\]/);
  assert.match(out, /\[redacted: aws access key\]/);
  assert.doesNotMatch(out, /sk-ant-api03/);
});

test("redacts PEM private keys as one block", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----";
  assert.equal(redact(`x ${pem} y`), "x [redacted: private key] y");
});

test("redacts Luhn-valid card numbers only", () => {
  assert.equal(redact("card 4111 1111 1111 1111 ok"), "card [redacted: card number] ok");
  // Same length, fails Luhn: an order number, not a card.
  assert.equal(redact("order 4111 1111 1111 1112"), "order 4111 1111 1111 1112");
});

test("redacts labelled secrets but keeps the label", () => {
  assert.equal(redact('password="hunter22"'), 'password="[redacted: password]"');
  assert.equal(redact("API_KEY=abcd1234efgh"), "API_KEY=[redacted: api_key]");
});

test("keeps commit hashes, UUIDs, versions and prices intact", () => {
  const text = "commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39 uuid 123e4567-e89b-12d3-a456-426614174000 v1.2.3 costs $19.99";
  assert.equal(redact(text), text);
});

test("redactDeep walks nested structures without mutating input", () => {
  const input = { a: ["token: abcdefgh"], b: { c: 1 } };
  const out = redactDeep(input);
  assert.deepEqual(out, { a: ["token: [redacted: token]"], b: { c: 1 } });
  assert.equal(input.a[0], "token: abcdefgh");
});

test("handles empty and unicode text", () => {
  assert.equal(redact(""), "");
  assert.equal(redact("café 漢字 ✓"), "café 漢字 ✓");
});
