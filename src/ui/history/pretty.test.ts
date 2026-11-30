import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import {
  detectPrettyFormat,
  prettyFormUrlEncoded,
  prettyJson,
  prettyPrintBody,
  prettyXml,
} from './pretty';

describe('pretty printers', () => {
  test('detects format from MIME type and falls back to heuristics when MIME is generic', () => {
    assert.equal(detectPrettyFormat('application/json; charset=utf-8'), 'json');
    assert.equal(detectPrettyFormat('application/vnd.api+json'), 'json');
    assert.equal(detectPrettyFormat('application/xml'), 'xml');
    assert.equal(detectPrettyFormat('application/soap+xml'), 'xml');
    assert.equal(detectPrettyFormat('application/x-www-form-urlencoded'), 'form-urlencoded');
    assert.equal(detectPrettyFormat('text/plain', '{"a":1}'), 'json');
    assert.equal(detectPrettyFormat('', '<root><a/></root>'), 'xml');
    assert.equal(detectPrettyFormat('text/plain', 'just plain text'), 'raw');
  });

  test('pretty prints valid JSON and falls back cleanly on invalid JSON', () => {
    const out = prettyPrintBody('{"a":1,"nested":[true,null]}', 'application/json');
    assert.equal(out.format, 'json');
    assert.equal(out.formatted, true);
    assert.equal(out.text, '{\n  "a": 1,\n  "nested": [\n    true,\n    null\n  ]\n}');

    assert.equal(prettyJson('{broken'), null);
    const bad = prettyPrintBody('{broken', 'application/json');
    assert.equal(bad.format, 'raw');
    assert.equal(bad.formatted, false);
    assert.equal(bad.text, '{broken');
  });

  test('pretty prints XML with indentation, inline text tags, self-closing tags, and comments', () => {
    const xml = '<?xml version="1.0"?><root><!--note--><user id="1"><name>Alice</name><active/></user></root>';
    const formatted = prettyXml(xml);
    assert.equal(
      formatted,
      [
        '<?xml version="1.0"?>',
        '<root>',
        '  <!--note-->',
        '  <user id="1">',
        '    <name>Alice</name>',
        '    <active/>',
        '  </user>',
        '</root>',
      ].join('\n'),
    );

    const viaPrint = prettyPrintBody(xml, 'application/xml');
    assert.equal(viaPrint.format, 'xml');
    assert.equal(viaPrint.formatted, true);
  });

  test('pretty prints x-www-form-urlencoded payloads safely', () => {
    const raw = 'user=jane+doe&redirect=https%3A%2F%2Fexample.test%2F&flag&broken=%E0%A4%A';
    const formatted = prettyFormUrlEncoded(raw);
    assert.equal(
      formatted,
      [
        'user = jane doe',
        'redirect = https://example.test/',
        'flag',
        'broken = %E0%A4%A',
      ].join('\n'),
    );

    const res = prettyPrintBody(raw, 'application/x-www-form-urlencoded; charset=utf-8');
    assert.equal(res.format, 'form-urlencoded');
    assert.equal(res.formatted, true);
  });
});
