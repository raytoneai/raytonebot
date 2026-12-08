import assert from "node:assert/strict";
import test from "node:test";
import { fixturesRequested } from "./fixtureMode.ts";

test("ordinary live/welcome URLs never opt into fixture data", () => {
  for (const search of ["", "?conversationId=real", "?stream=", "?stream=%20", "?devtools=0", "?devtools=false", "?devtools=TRUE"]) {
    for (const development of [false, true]) assert.equal(fixturesRequested(search, development), false, search);
  }
});

test("devtools is development-only; an explicit nonempty stream works in either build", () => {
  for (const search of ["?devtools=1", "?devtools=true", "?devtools=%20true%20"]) {
    assert.equal(fixturesRequested(search, true), true, search);
    assert.equal(fixturesRequested(search, false), false, search);
  }
  for (const development of [false, true]) {
    for (const search of ["?stream=normal-turn", "?devtools=false&stream=basic-text", "?stream=%20basic-text%20"]) {
      assert.equal(fixturesRequested(search, development), true, search);
    }
  }
});
