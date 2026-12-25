/**
 * The sign-up forms: nothing is loaded without one, a popup shows at its moment and
 * only once, never while the visitor types or chats, keyboard and labels work, a form
 * in the page is drawn where its tag stands, and what is sent and shown is right.
 */
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadYaplet } = require("./lib/harness");

const build = path.resolve(__dirname, "..", "build", "cjs");
const wait = (win, ms) => new Promise((resolve) => win.setTimeout(resolve, ms));

const display = { delay: 0, scroll: null, leave: false, pages: [], againDays: 14, phones: true };
const popup = { id: "f-popup", kind: "popup", heading: "Hello <b>", text: "News", askName: true, button: "Sign up", consent: "I agree", image: "", color: "", display };
const inline = { ...popup, id: "f-inline", kind: "inline", askName: false, display: null };
const labels = { email: "Email", name: "Name", close: "Close", invalid: "Bad address", failed: "Try later", code: "Your code", privacy: "Privacy" };
const forms = (list, extra) => ({ list, chat: null, labels, privacyUrl: "https://shop.example/privacy", done: false, ...extra });

async function boot(signupForms, { before, answers = {} } = {}) {
  const { dom, win, Yaplet, records } = loadYaplet(path.join(build, "core.js"));
  // jsdom loads no scripts: the chunk the SDK asks for is run from the build.
  const asked = [];
  const append = win.document.head.appendChild.bind(win.document.head);
  win.document.head.appendChild = (node) => {
    if (node.tagName !== "SCRIPT" || !/chunk\.js/.test(node.src)) return append(node);
    asked.push(node.src);
    win.eval(fs.readFileSync(path.join(build, path.basename(new URL(node.src).pathname)), "utf8"));
    node.onload && node.onload({ type: "load", target: node });
    return node;
  };
  const Fake = win.XMLHttpRequest;
  win.XMLHttpRequest = class extends Fake {
    get responseText() {
      return this._text;
    }
    set responseText(value) {
      const key = /\/sdk\/config$/.test(this._url) ? "flowConfig" : /\/sdk\/sessions$/.test(this._url) ? "config" : null;
      const body = key && value ? JSON.parse(value) : null;
      const form = /\/sdk\/forms\/(\w+)$/.exec(this._url);
      if (form && answers[form[1]]) this.status = answers[form[1]].status || 200;
      this._text = form ? JSON.stringify(answers[form[1]] || { ok: true }) : body ? JSON.stringify({ ...body, [key]: { ...body[key], ...(signupForms ? { signupForms } : {}) } }) : value;
    }
  };
  if (before) before(win);
  Yaplet.initialize("TESTSDKKEY");
  await wait(win, 700);
  const host = (kind) => win.document.querySelector(`[data-yaplet-signup=${kind}]`);
  return {
    win,
    Yaplet,
    asked,
    popup: () => host("popup") && host("popup").shadowRoot,
    inline: () => host("inline") && host("inline").shadowRoot,
    sent: (name) => records.xhr.filter((call) => call.url.endsWith(`/sdk/forms/${name}`)).map((call) => call.body),
    submit: async (root, email) => {
      root.querySelector("#email").value = email;
      root.querySelector("form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
      await wait(win, 50);
    },
    close: () => dom.window.close(),
  };
}

const checks = {
  "no form switched on: nothing more is loaded": async () => {
    const page = await boot(null);
    assert.deepEqual(page.asked, []);
    page.close();
  },

  "a popup: drawn once, labelled, texts as text, Esc closes it, one view, not again": async () => {
    const page = await boot(forms([popup]));
    const root = page.popup();
    assert.equal(page.asked.length, 1);
    assert.equal(root.querySelector("h2").textContent, "Hello <b>");
    assert.equal(root.querySelector("[role=dialog]").getAttribute("aria-labelledby"), "t");
    root.querySelectorAll("input:not([tabindex])").forEach((input) => assert.ok(root.querySelector(`label[for=${input.id}]`)));
    assert.equal(root.querySelector(".close").getAttribute("aria-label"), "Close");
    assert.equal(root.querySelector("a").href, "https://shop.example/privacy");
    assert.deepEqual(page.sent("view"), [{ form_id: "f-popup" }]);
    page.win.document.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(page.popup(), null);
    await wait(page.win, 1200);
    assert.equal(page.popup(), null);
    page.close();
  },

  "signing up: a wrong address stays here, a good one is sent with the sentence, then thanks and code": async () => {
    const page = await boot(forms([popup]), { answers: { signup: { ok: true, thanks: "Thanks!", code: "WELCOME10", note: "Look at your inbox" } } });
    const root = page.popup();
    await page.submit(root, "nobody");
    assert.equal(root.querySelector("#error").textContent, "Bad address");
    assert.equal(page.sent("signup").length, 0);
    root.querySelector("#name").value = " Ann ";
    await page.submit(root, " ann@example.com ");
    const [sent] = page.sent("signup");
    assert.deepEqual({ ...sent, page_url: "" }, { form_id: "f-popup", email: "ann@example.com", name: "Ann", consent: "I agree", page_url: "", website: "" });
    assert.equal(root.querySelector("h2").textContent, "Thanks!");
    assert.equal(root.querySelector(".code strong").textContent, "WELCOME10");
    assert.match(root.querySelector(".body").textContent, /Look at your inbox/);
    assert.equal(root.querySelector("form"), null);
    assert.equal(JSON.parse(page.win.localStorage.getItem("yaplet-widget-forms-TESTSDKKEY")).done, true);
    page.close();
  },

  "the sentence changed since: the new one is shown and asked again; an error says try later": async () => {
    const answers = { signup: { ok: false, consent: "New sentence" } };
    const page = await boot(forms([popup]), { answers });
    const root = page.popup();
    await page.submit(root, "ann@example.com");
    assert.match(root.querySelector(".small").textContent, /^New sentence/);
    answers.signup = { status: 500 };
    await page.submit(root, "ann@example.com");
    assert.equal(page.sent("signup")[1].consent, "New sentence");
    assert.equal(root.querySelector("#error").textContent, "Try later");
    assert.equal(root.querySelector(".send").disabled, false);
    page.close();
  },

  "no popup: signed up before, seen lately, on another page, while typing, or over an open chat": async () => {
    const none = async (list, options) => {
      const page = await boot(list, options);
      assert.equal(page.popup(), null);
      page.close();
    };
    await none(forms([popup], { done: true }));
    const remember = (value) => ({ before: (win) => win.localStorage.setItem("yaplet-widget-forms-TESTSDKKEY", JSON.stringify(value)) });
    await none(forms([popup]), remember({ done: true, seen: {} }));
    await none(forms([popup]), remember({ seen: { "f-popup": Date.now() - 86400000 } }));
    await none(forms([{ ...popup, display: { ...display, pages: ["/sale/*"] } }]));
    await none(forms([{ ...popup, display: { ...display, delay: 60 } }]));
    await none(forms([popup]), {
      before: (win) => {
        win.document.body.appendChild(win.document.createElement("textarea")).focus();
      },
    });
    const page = await boot(forms([{ ...popup, display: { ...display, delay: 1 } }]));
    page.Yaplet.open();
    await wait(page.win, 1200);
    assert.equal(page.popup(), null);
    page.close();
  },

  "an open popup goes away when the chat opens; a seen one comes back after its days": async () => {
    const page = await boot(forms([popup]), { before: (win) => win.localStorage.setItem("yaplet-widget-forms-TESTSDKKEY", JSON.stringify({ seen: { "f-popup": Date.now() - 15 * 86400000 } })) });
    assert.ok(page.popup());
    page.Yaplet.open();
    await wait(page.win, 700);
    assert.equal(page.popup(), null);
    page.close();
  },

  "a phone: a card that leaves the page usable, and none when phones are off": async () => {
    const phone = (win) => Object.defineProperty(win, "innerWidth", { value: 390, configurable: true });
    const page = await boot(forms([popup]), { before: phone });
    assert.equal(page.popup().querySelector("[role=dialog]").hasAttribute("aria-modal"), false);
    assert.match(page.popup().querySelector(".wrap").className, /phone/);
    page.close();
    const off = await boot(forms([{ ...popup, display: { ...display, phones: false } }]), { before: phone });
    assert.equal(off.popup(), null);
    off.close();
  },

  "a form in the page: drawn in its place, also one added later, never twice, gone with destroy": async () => {
    const place = (win) => {
      const div = win.document.createElement("div");
      div.setAttribute("data-yaplet-form", "f-inline");
      win.document.body.appendChild(div);
      return div;
    };
    const page = await boot(forms([inline]), { before: place });
    assert.equal(page.win.document.querySelectorAll("[data-yaplet-signup]").length, 1);
    assert.equal(page.inline().querySelector(".close"), null);
    place(page.win);
    await wait(page.win, 600);
    assert.equal(page.win.document.querySelectorAll("[data-yaplet-signup=inline]").length, 2);
    page.Yaplet.destroy();
    await wait(page.win, 50);
    assert.equal(page.inline(), null);
    page.close();
  },
};

async function run() {
  let ok = true;
  for (const [name, check] of Object.entries(checks)) {
    try {
      await check();
      console.log(`  ok    ${name}`);
    } catch (error) {
      ok = false;
      console.log(`  FAIL  ${name}\n${error.stack}`);
    }
  }
  return ok;
}

module.exports = { run };
if (require.main === module) run().then((ok) => process.exit(ok ? 0 : 1));
