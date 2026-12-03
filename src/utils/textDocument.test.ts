import assert from "node:assert/strict";
import test from "node:test";
import { alignTextOn, formatJsonText } from "./textDocument";

test("pretty and compact JSON preserve literals, escape sequences, and duplicate keys", () => {
  const input = String.raw` {"n":90071992547409939,"s":"a \u0062 \" [x,y]","n":-0,"items":[{},[],1.5e+03]} `;
  const pretty = formatJsonText(input, true);
  assert.match(pretty, /\n  "items": \[\n    \{\},\n    \[\],\n    1\.5e\+03\n  \]/);
  assert.equal(formatJsonText(pretty, false), input.trim());
  assert.equal(formatJsonText("  false ", true), "false");
  assert.throws(() => formatJsonText('{"trailing": true,}', true), SyntaxError);
});

test("alignment changes the first separator and preserves unmatched lines and values", () => {
  const source = "a  =1=2\nlonger=3\nuntouched\n";
  assert.equal(alignTextOn(source, "=", text => text.length), "a      =1=2\nlonger =3\nuntouched\n");
  assert.equal(alignTextOn("one=>2\n =3", "=>", text => text.length), "one=>2\n =3");
});
