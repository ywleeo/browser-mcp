/** Exercise the worker's trusted click path with separate Chrome coordinate spaces. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
const clickPath = source.slice(
  source.indexOf("async function executeTrustedClick"),
  source.indexOf("/** CDP definitions for the bounded key set"),
);
const pointerPath = source.slice(
  source.indexOf("async function dispatchTrustedPointerMove"),
  source.indexOf("\n}", source.indexOf("async function dispatchTrustedPointClick")) + 2,
);

test("trusted click converts only the hit test using the current scrolled viewport origin", async () => {
  const target = { tabId: 11 };
  const point = { x: 20.25, y: 30.25 };
  const calls = [];
  let failRelease = false;
  const click = runInNewContext(`${clickPath}\n${pointerPath}\nexecuteTrustedClick`, {
    console: { debug: () => {} },
    chrome: { debugger: {
      // Model Chrome's document-relative hit test and viewport-relative pointer events.
      async sendCommand(debuggerTarget, method, params) {
        assert.equal(debuggerTarget, target);
        calls.push(params.type || method);
        if (method === "Page.getLayoutMetrics") {
          return {
            cssVisualViewport: { pageX: 200.5, pageY: 900.5 },
            visualViewport: { pageX: 401, pageY: 1801 },
          };
        }
        if (method === "DOM.getNodeForLocation") {
          if (params.x !== 221 || params.y !== 931) {
            throw new Error("No node found at given location");
          }
          return { backendNodeId: 5 };
        }
        assert.equal(method, "Input.dispatchMouseEvent");
        assert.equal(params.x, point.x);
        assert.equal(params.y, point.y);
        if (failRelease && params.type === "mouseReleased") throw new Error("lost release reply");
        return {};
      },
    } },
  });

  await click(target, point, (status) => calls.push(status));
  assert.deepEqual(calls, [
    "mouseMoved", "Page.getLayoutMetrics", "DOM.getNodeForLocation",
    "unknown", "mousePressed", "mouseReleased", "sent",
  ]);

  calls.length = 0;
  failRelease = true;
  await assert.rejects(click(target, point, (status) => calls.push(status)), /lost release reply/);
  assert.deepEqual(calls, [
    "mouseMoved", "Page.getLayoutMetrics", "DOM.getNodeForLocation",
    "unknown", "mousePressed", "mouseReleased",
  ]);
});
