/**
 * What the SDK tells the server about shopping: the cart and orders a website
 * reports, a Shopify cart, the page's own Google Analytics shop events and the
 * pointer leaving the page. Boots the built bundle in jsdom and reads the events
 * it streams to /sdk/ping.
 *
 * The part that matters most: with nothing switched on by the server the page's
 * dataLayer is not touched, and when it is, the website's own call still works
 * and nothing about the person leaves the page.
 */
const assert = require("node:assert/strict");
const path = require("path");
const { loadYaplet } = require("./lib/harness");

const wait = (win, ms) => new Promise((resolve) => win.setTimeout(resolve, ms));

/** The config in the server's answers (the session one and GET /sdk/config), with these keys added. */
function serverSays(win, extra) {
  const Fake = win.XMLHttpRequest;
  win.XMLHttpRequest = class extends Fake {
    get responseText() {
      return this._text;
    }
    set responseText(value) {
      const key = /\/sdk\/config$/.test(this._url) ? "flowConfig" : /\/sdk\/sessions$/.test(this._url) ? "config" : null;
      const body = key && value ? JSON.parse(value) : null;
      this._text = body ? JSON.stringify({ ...body, [key]: { ...body[key], ...extra } }) : value;
    }
  };
}

async function boot(flowConfig, before) {
  const bundle = path.resolve(__dirname, "..", "build", "cjs", "core.js");
  const { dom, win, Yaplet, records } = loadYaplet(bundle);
  serverSays(win, flowConfig);
  if (before) before(win);
  Yaplet.initialize("TESTSDKKEY");
  await wait(win, 30);
  return {
    win,
    Yaplet,
    events: async () => {
      await wait(win, 2700);
      return records.xhr
        .filter((call) => /\/sdk\/ping$/.test(call.url))
        .flatMap((call) => call.body.events)
        .filter((event) => event.name.startsWith("yaplet"))
        .map((event) => ({ name: event.name, data: event.data }));
    },
    close: () => dom.window.close(),
  };
}

function gtagInto(win) {
  win.eval("window.dataLayer = window.dataLayer || []; function gtag(){ dataLayer.push(arguments); } window.gtag = gtag;");
}

const person = { email: "a@b.c", phone: "123", address: "Secret street" };
const mug = { item_name: "Mug", price: "9.5", quantity: 2, item_id: "sku-1" };

const checks = {
  "nothing switched on: the page's list is left alone, setCart and trackOrder still work": async () => {
    const page = await boot({}, gtagInto);
    assert.equal(Object.prototype.hasOwnProperty.call(page.win.dataLayer, "push"), false);
    page.win.gtag("event", "purchase", { transaction_id: "T0", value: 5 });
    const cart = { items: [{ title: "Mug", quantity: 1, price: 9.5, url: "/mug", secret: "x" }], value: 9.5, currency: "EUR" };
    page.Yaplet.setCart(cart);
    page.Yaplet.setCart(cart);
    page.Yaplet.trackOrder({ orderId: 12, value: 9.5, currency: "EUR" });
    page.Yaplet.trackOrder({ orderId: 12, value: 9.5, currency: "EUR" });
    page.Yaplet.trackOrder({ value: 9.5 });
    page.Yaplet.setCart(null);
    page.Yaplet.trackOrder();
    const events = await page.events();
    assert.deepEqual(events, [
      { name: "yapletCart", data: { items: [{ title: "Mug", quantity: 1, price: 9.5, url: "https://embed.yaplet.com/mug" }], value: 9.5, currency: "EUR" } },
      { name: "yapletOrder", data: { orderId: "12", value: 9.5, currency: "EUR" } },
      { name: "yapletCart", data: { items: [] } },
    ]);
    page.close();
  },

  "shop events of Google Analytics, both forms, earlier and later ones, and nothing about the person": async () => {
    const page = await boot({ readShopEvents: true }, (win) => {
      gtagInto(win);
      win.gtag("event", "view_item", { items: [mug], user_data: person });
    });
    const { win } = page;
    win.gtag("event", "add_to_cart", { currency: "EUR", value: 19, items: [mug], user_data: person });
    assert.equal(win.dataLayer.push({ event: "add_to_cart", ecommerce: { currency: "EUR", items: [mug] }, user_data: person }), 3);
    win.dataLayer.push({ event: "begin_checkout", ecommerce: { currency: "EUR", value: 19, items: [{ ...mug, ...person }] } });
    win.dataLayer.push({ event: "purchase", ecommerce: { value: 19, currency: "EUR", items: [mug] } });
    win.dataLayer.push({ event: "purchase", ecommerce: { transaction_id: "T1", value: 19, currency: "EUR", items: [mug] }, user_data: person });
    page.Yaplet.trackOrder({ orderId: "T1", value: 19, currency: "EUR" });
    win.dataLayer.push(null, 5, "x", { event: "purchase", get ecommerce() { throw new Error("no"); } });
    const events = await page.events();
    assert.deepEqual(events.map((event) => event.name), ["yapletProductView", "yapletCart", "yapletCart", "yapletOrder"]);
    const item = { title: "Mug", quantity: 2, price: "9.5" };
    assert.deepEqual(events[1].data, { op: "add", items: [item], currency: "EUR" });
    assert.deepEqual(events[2].data, { items: [item], value: 19, currency: "EUR", checkout: true });
    assert.deepEqual(events[3].data, { orderId: "T1", value: 19, currency: "EUR" });
    assert.doesNotMatch(JSON.stringify(events), /a@b\.c|Secret|123|sku/);
    page.close();
  },

  "only the server can switch it on": async () => {
    const page = await boot({}, gtagInto);
    page.Yaplet.setFlowConfig({ readShopEvents: true, salesSignals: true });
    page.win.gtag("event", "purchase", { transaction_id: "T2", value: 5 });
    assert.equal(page.win.dataLayer.length, 1);
    assert.deepEqual(await page.events(), []);
    page.close();
  },

  "a Shopify cart is read from the shop itself, and empty is said once": async () => {
    const asked = [];
    const page = await boot({ salesSignals: true }, (win) => {
      win.Shopify = { routes: { root: "//evil.example/" } };
      win.fetch = async (address) => {
        asked.push(address);
        return { ok: true, json: async () => ({ currency: "HUF", total_price: 500000, items: [{ product_title: "Mug", quantity: 1, final_price: 500000, url: "/products/mug" }] }) };
      };
    });
    const events = await page.events();
    assert.deepEqual(asked, ["/cart.js"]);
    assert.deepEqual(events, [{ name: "yapletCart", data: { items: [{ title: "Mug", quantity: 1, price: 5000, url: "https://embed.yaplet.com/products/mug" }], value: 5000, currency: "HUF" } }]);
    page.close();
  },

  "the pointer leaving through the top, once per page, not on touch screens": async () => {
    const leave = (win) => win.document.dispatchEvent(new win.MouseEvent("mouseout", { clientY: -1, bubbles: true }));
    const desktop = await boot({ salesSignals: true }, (win) => (win.matchMedia = () => ({ matches: true, addEventListener() {}, addListener() {} })));
    leave(desktop.win);
    await wait(desktop.win, 5100);
    leave(desktop.win);
    leave(desktop.win);
    assert.deepEqual((await desktop.events()).map((event) => event.name), ["yapletExitIntent"]);
    desktop.close();
    const phone = await boot({ salesSignals: true });
    await wait(phone.win, 5100);
    leave(phone.win);
    assert.deepEqual(await phone.events(), []);
    phone.close();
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
      console.log(`  FAIL  ${name}\n${error && error.message}`);
    }
  }
  return ok;
}

module.exports = { run };

if (require.main === module) run().then((ok) => process.exit(ok ? 0 : 1));
