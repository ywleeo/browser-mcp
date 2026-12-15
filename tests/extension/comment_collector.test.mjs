/** Exercise both site adapters through the shared session owner and its real response buffers. */

import assert from "node:assert/strict";
import test from "node:test";
import { douyinComments } from "../../extension/douyin_comments.js";
import { xhsComments } from "../../extension/xhs_comments.js";

/** Simulate Chrome's tab callbacks, page readiness, screenshot and response timing. */
async function setup(t, site) {
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  const events = [];
  const tab = { id: 77, windowId: 12, url: "about:blank" };
  const args = site === "xhs" ? { noteId: "123" } : { awemeId: "123" };
  const factory = site === "xhs" ? xhsComments : douyinComments;
  const adapter = factory(args, 500);
  let blocked = false;
  let persisted;
  const endpoint = site === "xhs"
    ? "/api/sns/web/v2/comment/page?note_id=123"
    : "/aweme/v1/web/comment/list/?aweme_id=123";

  /** Deliver a real adapter payload with a repeated root and optionally a new nested reply. */
  function respond(finished) {
    const children = finished ? [{ cid: "2", id: "2" }] : [];
    recordCommentResponse(tab.id, site, {
      url: endpoint, status: 200,
      body: JSON.stringify({
        total: 2, has_more: !finished,
        comments: [{ id: "1", cid: "1", reply_comment: children, sub_comments: children }],
      }),
    });
  }

  globalThis.chrome = {
    storage: { session: {
      get: async () => ({}),
      set: async (value) => { persisted = JSON.stringify(value); },
    } },
    windows: {
      create: async ({ url }) => {
        events.push(["open", url]);
        return { id: tab.windowId, tabs: [tab] };
      },
      remove: async () => events.push(["close"]),
    },
    tabs: {
      get: async () => tab,
      update: async (_id, { url }) => {
        events.push(["navigate", url]);
        tab.url = url;
        respond(false);
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
    },
    scripting: {
      /** Deliver a malformed response alongside a real overlay and one successful page. */
      async executeScript({ func }) {
        if (func.name === "commentPanelObscured") return [{ result: blocked }];
        if (func !== adapter.advance) return [{ result: true }];
        events.push(["expand"]);
        blocked = true;
        recordCommentResponse(tab.id, site, { url: endpoint, status: 403 });
        recordCommentResponse(tab.id, site, { url: endpoint, status: 200, body: "<html>" });
        return [{ result: { keys: ["item-1"], clicked: 1, expectedCount: 2 } }];
      },
    },
  };
  const { collectComments, recordCommentResponse } = await import("../../extension/comment_collector.js");

  /** Call through the same extension dispatch boundary as the real bridge. */
  async function run(sessionId, port = 23) {
    const replies = [];
    await collectComments(factory, { port }, { ...args, sessionId }, (reply) => replies.push(reply), {
      approve: async () => ({ allowed: true }),
      capture: async () => ({ data: "screenshot-bytes" }),
    });
    assert.equal(replies.length, 1);
    return replies[0];
  }

  return {
    run, events, adapter,
    /** Verify that incident pixels never enter session storage, then unblock the original tab. */
    clear() {
      assert.doesNotMatch(persisted, /screenshot-bytes/);
      blocked = false;
      respond(true);
    },
  };
}

for (const site of ["xhs", "douyin"]) {
  test(`${site} preserves a blocked batch and resumes without navigation or repeated input`, async (t) => {
    const env = await setup(t, site);
    const batch = await env.run();
    assert.equal(batch.ok, true);
    assert.equal(batch.data.complete, false);
    assert.equal(batch.data.collected_total, 1);
    assert.equal(batch.data.overlay.screenshot_data, "screenshot-bytes");
    const cursor = batch.data.session_id;
    assert.ok(cursor);
    assert.equal((await env.run(cursor, 24)).ok, false);
    env.clear();
    const final = await env.run(cursor);
    assert.equal(final.data.complete, true);
    assert.deepEqual(final.data.new_ids, ["2"]);
    assert.equal(final.data.collected_total, 2);
    assert.equal(final.data.session_id, null);
    assert.equal(final.data.overlay, undefined);
    assert.equal((await env.run(cursor)).ok, false);
    assert.deepEqual(env.events, [
      ["open", "about:blank"], ["navigate", env.adapter.target.href], ["expand"], ["close"],
    ]);
  });
}
