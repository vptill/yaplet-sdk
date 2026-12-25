import Session from "./Session";
import StreamedEvent from "./StreamedEvent";

// Names the server knows (frontend/server/utils/sales/constants.ts, SDK_EVENTS). Keep the two in step.
export const CART_EVENT = "yapletCart";
export const ORDER_EVENT = "yapletOrder";
export const PRODUCT_VIEW_EVENT = "yapletProductView";
export const EXIT_INTENT_EVENT = "yapletExitIntent";
export const MESSAGE_CLOSED_EVENT = "yapletMessageClosed";
/** Our own signals, which are not events of the website: replays do not count them. */
export const SALES_EVENTS = [CART_EVENT, ORDER_EVENT, PRODUCT_VIEW_EVENT, EXIT_INTENT_EVENT, MESSAGE_CLOSED_EVENT];

const MAX_ITEMS = 30;
const MAX_TEXT = 200;
/** A pointer that slips over the top edge right after the page opened is not a goodbye. */
const EXIT_QUIET_START_MS = 5000;
const EXIT_MIN_GAP_MS = 30000;
const SHOPIFY_MIN_GAP_MS = 10000;
const DATA_LAYER_CHECK_MS = 5000;
/** The website often sends the same shop event twice, once for gtag and once for Tag Manager. */
const SAME_EVENT_MS = 1500;
/** `view_item` later than this after the page opened is a quick view on a list, not a product page. */
const PRODUCT_PAGE_MS = 5000;
const EMPTY_CART_KEY = "yaplet-cart-empty";

const isObject = (value) => typeof value === "object" && value !== null;
const text = (value) =>
	typeof value === "string" || typeof value === "number"
		? String(value).slice(0, MAX_TEXT)
		: undefined;
/** Prices and counts go out as they are written; the server decides what is a number. */
const amount = (value) =>
	typeof value === "number" || typeof value === "string"
		? typeof value === "string"
			? value.slice(0, 20)
			: value
		: undefined;
const pageAddress = () => window.location.href;

/**
 * What the visitor is buying: the cart and the orders a website reports (`Yaplet.setCart`, `Yaplet.trackOrder`), a
 * Shopify cart, the shop events a page already sends to Google Analytics, and a pointer that leaves the page. The last
 * three run only when the brand's settings say so. Nothing in here may ever throw into the website.
 */
export default class SalesSignals {
	signalsOn = false;
	shopEventsOn = false;
	/** The website reports the cart itself, so nothing we read on our own may overwrite it. */
	cartFromWebsite = false;
	lastCart = null;
	orders = new Map();
	page = { url: null, since: 0 };
	exitListener = null;
	lastExitAt = 0;
	lastExitUrl = null;
	shopifyStarted = false;
	shopifyReadAt = 0;
	shopifyTimer = null;
	layers = new WeakSet();
	layerTimer = null;
	recentShopEvents = new Map();

	// SalesSignals singleton
	static instance;
	static getInstance() {
		if (!this.instance) {
			this.instance = new SalesSignals();
		}
		return this.instance;
	}

	/** Called with the cached config first and the fresh one after it; the fresh one may switch things off again. */
	updateFromConfig(flowConfig) {
		try {
			this.signalsOn = flowConfig?.salesSignals === true;
			this.shopEventsOn = flowConfig?.readShopEvents === true;
			if (this.signalsOn) {
				this.watchPointer();
				this.watchShopify();
			}
			if (this.shopEventsOn) {
				this.watchDataLayer();
			}
		} catch (e) { }
	}

	stop() {
		this.signalsOn = false;
		this.shopEventsOn = false;
		clearTimeout(this.shopifyTimer);
		clearInterval(this.layerTimer);
		this.shopifyTimer = null;
		this.layerTimer = null;
	}

	/* ---------- Reported by the website ---------- */

	setCart(cart) {
		try {
			this.cartFromWebsite = true;
			const items = Array.isArray(cart) ? cart : cart?.items;
			this.sendCart({
				items: this.readItems(items),
				value: amount(cart?.value),
				currency: text(cart?.currency),
			});
		} catch (e) { }
	}

	trackOrder(order) {
		try {
			const orderId = text(order?.orderId);
			if (!orderId || !orderId.trim()) {
				console.warn("Yaplet: trackOrder() needs an orderId.");
				return;
			}
			this.sendOrder(orderId, order.value, order.currency);
		} catch (e) { }
	}

	/* ---------- Sending ---------- */

	send(name, data, now = false) {
		const stream = StreamedEvent.getInstance();
		stream.logEvent(name, data);
		if (now) {
			stream.streamEvents();
		}
	}

	/** The whole cart, only when it changed: many websites call this on every render. */
	sendCart(cart) {
		const signature = JSON.stringify(cart);
		if (signature === this.lastCart) {
			return;
		}
		this.lastCart = signature;
		this.send(CART_EVENT, cart);
	}

	sendOrder(orderId, value, currency) {
		const known = this.orders.get(orderId);
		const hasValue = amount(value) !== undefined;
		// Reported twice on this page (by the website and by its Google Analytics event)? Only a new amount is news.
		if (known !== undefined && (known || !hasValue)) {
			return;
		}
		this.orders.set(orderId, hasValue);
		this.lastCart = null;
		this.send(ORDER_EVENT, { orderId, value: amount(value), currency: text(currency) }, true);
	}

	/** Google's `item_name` and our `title` name the same thing. Nothing else of an item is read. */
	readItems(items) {
		if (!Array.isArray(items)) {
			return [];
		}
		return items
			.slice(0, MAX_ITEMS)
			.filter(isObject)
			.map((item) => ({
				title: text(item.title) ?? text(item.item_name) ?? text(item.name),
				quantity: amount(item.quantity) ?? 1,
				price: amount(item.price),
				url: this.absolute(item.url),
			}));
	}

	absolute(address) {
		if (typeof address !== "string" || !address || address.length > 500) {
			return undefined;
		}
		try {
			return new URL(address, pageAddress()).href;
		} catch (e) {
			return undefined;
		}
	}

	/** Since when the visitor is on this address (as far as we noticed). */
	currentPage() {
		const url = pageAddress();
		if (this.page.url !== url) {
			this.page = { url, since: Date.now() };
		}
		return this.page;
	}

	/* ---------- The pointer leaves through the top ---------- */

	watchPointer() {
		if (this.exitListener) {
			return;
		}
		// Touch screens have no pointer to leave with, and no signal there is reliable: "back" and "switched to another
		// app" look the same to a page. So phones have no exit signal at all.
		if (!window.matchMedia || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
			return;
		}
		const startedAt = Date.now();
		this.exitListener = (event) => {
			// `relatedTarget` is empty only when the pointer left the page itself, not when it entered an iframe.
			if (!this.signalsOn || event.relatedTarget || event.clientY > 0) {
				return;
			}
			const now = Date.now();
			const url = pageAddress();
			if (now - startedAt < EXIT_QUIET_START_MS || now - this.lastExitAt < EXIT_MIN_GAP_MS || url === this.lastExitUrl) {
				return;
			}
			this.lastExitAt = now;
			this.lastExitUrl = url;
			try {
				this.send(EXIT_INTENT_EVENT, { url }, true);
			} catch (e) { }
		};
		document.addEventListener("mouseout", this.exitListener, { passive: true });
	}

	/* ---------- Shopify ---------- */

	watchShopify() {
		if (this.shopifyStarted || !isObject(window.Shopify)) {
			return;
		}
		this.shopifyStarted = true;
		this.readShopifyCart();
		try {
			// A theme changes the cart with requests of its own; seeing one is our cue to read the cart again.
			const observer = new PerformanceObserver((list) => {
				if (list.getEntries().some((entry) => /\/cart\/(?:add|change|update|clear)(?:\.js)?(?:\?|$)/.test(entry.name))) {
					this.scheduleShopifyRead();
				}
			});
			observer.observe({ type: "resource" });
		} catch (e) { }
	}

	scheduleShopifyRead() {
		if (this.shopifyTimer || !this.signalsOn || this.cartFromWebsite) {
			return;
		}
		const wait = Math.max(500, this.shopifyReadAt + SHOPIFY_MIN_GAP_MS - Date.now());
		this.shopifyTimer = setTimeout(() => {
			this.shopifyTimer = null;
			this.readShopifyCart();
		}, wait);
	}

	async readShopifyCart() {
		if (!this.signalsOn || this.cartFromWebsite) {
			return;
		}
		this.shopifyReadAt = Date.now();
		try {
			const root = window.Shopify?.routes?.root;
			// Only ever this shop's own address: "/" or "/en/", never "//elsewhere".
			const base = typeof root === "string" && /^\/(?:[\w-]+\/)*$/.test(root) ? root : "/";
			const response = await fetch(`${base}cart.js`, {
				credentials: "same-origin",
				headers: { Accept: "application/json" },
			});
			if (!response.ok) {
				return;
			}
			const cart = await response.json();
			if (!Array.isArray(cart?.items) || !this.signalsOn || this.cartFromWebsite) {
				return;
			}
			if (cart.items.length === 0 && this.emptyAlreadySaid()) {
				return;
			}
			this.rememberEmpty(cart.items.length === 0);
			// Shopify counts in hundredths, in every currency.
			const price = (hundredths) => (typeof hundredths === "number" ? hundredths / 100 : undefined);
			this.sendCart({
				items: cart.items.slice(0, MAX_ITEMS).map((item) => ({
					title: text(item?.product_title) ?? text(item?.title),
					quantity: amount(item?.quantity),
					price: price(item?.final_price ?? item?.price),
					url: this.absolute(item?.url),
				})),
				value: price(cart.total_price),
				currency: text(cart.currency),
			});
		} catch (e) { }
	}

	/** Most visitors have an empty cart on every page: said once per visit is enough. */
	emptyAlreadySaid() {
		try {
			return sessionStorage.getItem(EMPTY_CART_KEY) === String(Session.getInstance().sdkKey);
		} catch (e) {
			return false;
		}
	}

	rememberEmpty(empty) {
		try {
			if (empty) {
				sessionStorage.setItem(EMPTY_CART_KEY, String(Session.getInstance().sdkKey));
			} else {
				sessionStorage.removeItem(EMPTY_CART_KEY);
			}
		} catch (e) { }
	}

	/* ---------- The page's own Google Analytics shop events ---------- */

	watchDataLayer() {
		this.currentPage();
		this.attachDataLayer();
		if (!this.layerTimer) {
			// Tag Manager may load after us, and some websites replace the list on every navigation.
			this.layerTimer = setInterval(() => {
				if (this.shopEventsOn) {
					this.attachDataLayer();
				}
			}, DATA_LAYER_CHECK_MS);
		}
	}

	attachDataLayer() {
		try {
			const layer = window.dataLayer;
			if (!Array.isArray(layer) || this.layers.has(layer)) {
				return;
			}
			this.layers.add(layer);
			const self = this;
			const original = layer.push;
			Object.defineProperty(layer, "push", {
				configurable: true,
				writable: true,
				enumerable: false,
				value: function () {
					// The website's own call first and untouched, its answer (or its error) included.
					const result = original.apply(this, arguments);
					if (self.shopEventsOn) {
						for (let i = 0; i < arguments.length; i++) {
							self.readShopEvent(arguments[i], false);
						}
					}
					return result;
				},
			});
			for (const entry of layer.slice(-300)) {
				this.readShopEvent(entry, true);
			}
		} catch (e) { }
	}

	/**
	 * One entry: `gtag("event", name, params)` puts an arguments object in the list, Tag Manager websites an object
	 * `{ event, ecommerce }`. Out of either we read the amount, the currency, the order number and the items' name, price
	 * and count, and never anything about the person.
	 */
	readShopEvent(entry, fromPageLoad) {
		try {
			if (!isObject(entry)) {
				return;
			}
			const isGtag = entry[0] === "event";
			const name = isGtag ? entry[1] : entry.event;
			if (!["view_item", "add_to_cart", "remove_from_cart", "view_cart", "begin_checkout", "purchase"].includes(name)) {
				return;
			}
			const params = isGtag ? entry[2] : entry.ecommerce;
			if (!isObject(params)) {
				return;
			}

			if (name === "purchase") {
				const orderId = text(params.transaction_id);
				if (orderId && orderId.trim()) {
					this.sendOrder(orderId, params.value, params.currency);
				}
				return;
			}

			const page = this.currentPage();
			const items = this.readItems(params.items).map(({ title, quantity, price }) => ({ title, quantity, price }));
			const signature = `${name}|${page.url}|${JSON.stringify(items)}`;
			const now = Date.now();
			const seenAt = this.recentShopEvents.get(signature);
			// The clock of a repeat starts at the first one, so a visitor who adds the same thing again is heard.
			if (seenAt !== undefined && now - seenAt < SAME_EVENT_MS) {
				return;
			}
			if (this.recentShopEvents.size > 50) {
				this.recentShopEvents.clear();
			}
			this.recentShopEvents.set(signature, now);

			if (name === "view_item") {
				if (items.length === 1 && (fromPageLoad || now - page.since < PRODUCT_PAGE_MS)) {
					this.send(PRODUCT_VIEW_EVENT, { url: page.url });
				}
				return;
			}
			// A better source already tells us what is in the cart.
			if (items.length === 0 || this.cartFromWebsite || (this.signalsOn && this.shopifyStarted)) {
				return;
			}
			const currency = text(params.currency);
			if (name === "add_to_cart" || name === "remove_from_cart") {
				this.lastCart = null;
				this.send(CART_EVENT, { op: name === "add_to_cart" ? "add" : "remove", items, currency });
				return;
			}
			const cart = { items, value: amount(params.value), currency };
			if (name === "begin_checkout") {
				this.lastCart = null;
				this.send(CART_EVENT, { ...cart, checkout: true });
			} else {
				this.sendCart(cart);
			}
		} catch (e) { }
	}
}
