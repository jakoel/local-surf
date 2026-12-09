// Bridge from the agent code to the UI, so agent modules never touch the DOM.
// ui.js calls bindUi() once at startup with the real implementations.

export const ui = {
  addMsg() {},      // (cls, text, asMarkdown) add a chat message
  step() {},        // (action) show a tool call card; returns {done(ok,text)}
  thinking() {},    // (on) show/hide the typing dots
  status() {},      // (text) header status line
  remote() {},      // (status) "", "connected", "offline" or "bad token": the remote-control badge
  ctx() {}          // (percent) context meter
};

export function bindUi(impl) { Object.assign(ui, impl); }
