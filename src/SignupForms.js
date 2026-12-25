import ConfigManager from "./ConfigManager";
import EventManager from "./EventManager";
import FrameManager from "./FrameManager";
import { loadFromYapletCache, saveToYapletCache } from "./Helper";
import Session from "./Session";
import { calculateContrast } from "./UI";

const CHECK_MS = 500;
const DAY_MS = 86400000;
/** A pointer that slips over the top edge right after the page opened is not a goodbye. */
const LEAVE_QUIET_START_MS = 5000;
const PHONE_WIDTH = 600;
const SESSION_KEY = "yaplet-form-shown";
const TEST_PARAM = "yaplet_form";
const POPUP_Z_INDEX = 2147483590;
const INLINE_ATTRIBUTE = "data-yaplet-form";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const CSS = `
:host{all:initial;font-family:inherit;display:block}
*{box-sizing:border-box}
.wrap{font-family:inherit;color:#18181b;font-size:15px;line-height:1.5;text-align:left}
.popup{position:fixed;top:0;right:0;bottom:0;left:0;z-index:${POPUP_Z_INDEX};display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(9,9,11,.5)}
.popup.phone{top:auto;padding:0 12px;background:none;pointer-events:none}
.card{position:relative;width:100%;max-width:420px;background:#fff;border-radius:16px;overflow:hidden;overflow-y:auto;-webkit-overflow-scrolling:touch;pointer-events:auto}
.popup .card{max-height:100%;box-shadow:0 20px 50px rgba(0,0,0,.25);animation:in .2s ease-out}
.popup.phone .card{box-shadow:0 8px 32px rgba(0,0,0,.28);border-radius:14px}
.inline .card{border:1px solid #e4e4e7}
@keyframes in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.popup .card{animation:none}}
img{display:block;width:100%;max-height:200px;object-fit:cover}
.phone img{max-height:110px}
@media (max-height:500px){.popup img{display:none}}
.body{padding:24px}
.phone .body{padding:18px}
.popup .head{padding-right:32px}
.head.under{padding-right:0}
h2{margin:0;font-size:22px;line-height:1.25;font-weight:700;overflow-wrap:break-word;word-break:break-word;outline:none}
.phone h2{font-size:19px}
p{margin:8px 0 0;color:#3f3f46;white-space:pre-line;overflow-wrap:break-word;word-break:break-word}
form{margin:16px 0 0}
label{display:block;margin:0 0 4px;font-size:14px;font-weight:600}
.field{margin:0 0 12px}
input{display:block;width:100%;margin:0;padding:10px 12px;border:1px solid #a1a1aa;border-radius:8px;background:#fff;color:#18181b;font:inherit;font-size:16px;line-height:1.4;-webkit-appearance:none;appearance:none}
input[aria-invalid=true]{border-color:#b91c1c}
button{font:inherit;cursor:pointer;border:0;-webkit-appearance:none;appearance:none}
.send{display:block;width:100%;padding:12px 16px;border-radius:8px;font-size:16px;font-weight:600;overflow-wrap:break-word}
.send[disabled]{opacity:.6;cursor:default}
input:focus,button:focus,a:focus{outline:2px solid #18181b;outline-offset:2px}
.close{position:absolute;top:10px;right:10px;width:36px;height:36px;padding:0;border-radius:18px;background:#fff;color:#3f3f46;z-index:1}
.close svg{display:block;margin:0 auto}
.small{margin:10px 0 0;font-size:12.5px;line-height:1.45;color:#52525b}
.small a{color:inherit;text-decoration:underline}
.error{margin:0 0 12px;font-size:14px;color:#b91c1c}
.error:empty{display:none}
.code{margin:16px 0 0;padding:12px;border:1px dashed #a1a1aa;border-radius:8px;text-align:center}
.code span{display:block;font-size:13px;color:#52525b}
.code strong{display:block;font-size:20px;letter-spacing:.04em;overflow-wrap:break-word;word-break:break-word;-webkit-user-select:all;user-select:all}
.trap{position:absolute!important;left:-9999px;width:1px;height:1px;overflow:hidden}
`;

/** Elements are built one by one and texts set as text: nothing an owner typed is ever read as HTML. */
const el = (tag, attributes, children) => {
	const node = document.createElement(tag);
	Object.keys(attributes || {}).forEach((key) => node.setAttribute(key, attributes[key]));
	(children || []).forEach((child) => child && node.appendChild(typeof child === "string" ? document.createTextNode(child) : child));
	return node;
};

const closeIcon = () => {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
	Object.entries({ width: 16, height: 16, viewBox: "0 0 16 16", "aria-hidden": "true" }).forEach(([key, value]) => svg.setAttribute(key, value));
	Object.entries({ d: "M3 3l10 10M13 3L3 13", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round" }).forEach(([key, value]) => path.setAttribute(key, value));
	svg.appendChild(path);
	return svg;
};

const comparable = (path) => {
	try {
		path = decodeURI(path);
	} catch (e) { }
	return path.slice(0, 2048).toLowerCase().replace(/\/+$/, "");
};

/** "/sale", "/blog/*": the same rules as the chat's "Hide on these pages" (shared/utils/widgetVisibility.ts). */
export const pageMatches = (pathname, pattern) => {
	const path = comparable(pathname);
	if (/\/\*$/.test(pattern) && path === comparable(pattern.slice(0, -2))) {
		return true;
	}
	const parts = comparable(pattern).split("*");
	if (parts.length === 1) {
		return path === parts[0];
	}
	const last = parts.pop();
	const first = parts.shift();
	if (path.length < first.length + last.length || path.indexOf(first) !== 0 || path.slice(path.length - last.length) !== last) {
		return false;
	}
	const middle = path.slice(first.length, path.length - last.length);
	let at = 0;
	return parts.every((part) => {
		const found = middle.indexOf(part, at);
		at = found + part.length;
		return found !== -1;
	});
};

const isTyping = () => {
	const active = document.activeElement;
	return !!active && (/^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(active.tagName) || active.isContentEditable === true);
};

/** How far down the page, in percent; a page that does not scroll is never "scrolled". */
const scrolled = () => {
	const room = document.documentElement.scrollHeight - window.innerHeight;
	return room > 0 ? (window.pageYOffset / room) * 100 : 0;
};

/**
 * The brand's sign-up forms on its website: a popup, and forms inside the page wherever the owner put
 * `<div data-yaplet-form="…"></div>`. They live in a shadow root, so the website's styles and ours never meet.
 */
export default class SignupForms {
	forms = null;
	timer = null;
	page = { url: null, since: 0, leaving: false };
	popup = null;
	inline = [];
	counted = {};
	listening = false;

	// SignupForms singleton
	static instance;
	static getInstance() {
		if (!this.instance) {
			this.instance = new SignupForms();
		}
		return this.instance;
	}

	/** The server's word, on every page load; null takes everything away. */
	update(forms) {
		this.forms = forms && forms.list && forms.list.length > 0 ? forms : null;
		if (!this.forms) {
			clearInterval(this.timer);
			this.timer = null;
			this.closePopup();
			this.inline.forEach(({ host }) => host.parentNode && host.parentNode.removeChild(host));
			this.inline = [];
			return;
		}
		this.listen();
		this.timer = this.timer || setInterval(() => this.check(), CHECK_MS);
		this.check();
	}

	listen() {
		if (this.listening) {
			return;
		}
		this.listening = true;
		EventManager.on("open", () => this.closePopup());
		// The tick box in the chat (the widget tells the page through "notify-event").
		EventManager.on("newsletter-signed-up", () => this.rememberSignedUp());
		document.addEventListener("mouseout", (event) => {
			if (!event.relatedTarget && event.clientY <= 0 && Date.now() - this.page.since > LEAVE_QUIET_START_MS && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
				this.page.leaving = true;
				this.check();
			}
		});
		window.addEventListener("resize", () => this.placePopup());
	}

	/* ---------- What this browser remembers ---------- */

	memoryKey() {
		return `forms-${Session.getInstance().sdkKey}`;
	}

	memory() {
		const stored = loadFromYapletCache(this.memoryKey());
		return { done: !!(stored && stored.done), seen: (stored && stored.seen) || {} };
	}

	signedUp() {
		return this.forms.done === true || this.memory().done;
	}

	shownThisVisit() {
		try {
			return !!sessionStorage.getItem(SESSION_KEY);
		} catch (e) {
			return false;
		}
	}

	rememberSignedUp() {
		const memory = this.memory();
		memory.done = true;
		saveToYapletCache(this.memoryKey(), memory);
	}

	rememberShown(form) {
		const memory = this.memory();
		memory.seen[form.id] = Date.now();
		saveToYapletCache(this.memoryKey(), memory);
		try {
			sessionStorage.setItem(SESSION_KEY, "1");
		} catch (e) { }
	}

	/* ---------- When ---------- */

	check() {
		try {
			if (!this.forms) {
				return;
			}
			if (this.page.url !== window.location.href) {
				this.page = { url: window.location.href, since: Date.now(), leaving: false };
			}
			this.drawInline();
			if (this.popup && FrameManager.getInstance().isOpened()) {
				this.closePopup();
			}
			this.placePopup();
			const form = this.popup ? null : this.duePopup();
			if (form) {
				this.openPopup(form.form, form.test);
			}
		} catch (e) { }
	}

	/** The owner's own look: the dashboard opens the website with the form's id in the address. */
	tested() {
		return (window.location.search.match(new RegExp(`[?&]${TEST_PARAM}=([\\w-]+)`)) || [])[1];
	}

	duePopup() {
		const test = this.tested();
		const popups = this.forms.list.filter((form) => form.kind === "popup" && form.display);
		if (document.hidden || FrameManager.getInstance().isOpened()) {
			return null;
		}
		// At once and every time, without waiting for the moment.
		const tested = test && !this.counted[`test-${test}`] && popups.filter((form) => form.id === test)[0];
		if (tested) {
			this.counted[`test-${test}`] = true;
			return { form: tested, test: true };
		}
		if (test || isTyping() || this.signedUp() || this.shownThisVisit() || document.querySelector(".yaplet-tour-popover,.yaplet-notification-item,.yaplet-notification-item-news")) {
			return null;
		}
		const seen = this.memory().seen;
		const waited = Date.now() - this.page.since;
		const due = popups.filter(({ id, display }) => {
			if (seen[id] && Date.now() - seen[id] < display.againDays * DAY_MS) {
				return false;
			}
			if (!display.phones && this.isPhone()) {
				return false;
			}
			if (display.pages.length > 0 && !display.pages.some((page) => pageMatches(window.location.pathname, page))) {
				return false;
			}
			return (display.delay !== null && waited >= display.delay * 1000) || (display.scroll !== null && scrolled() >= display.scroll) || (display.leave && this.page.leaving);
		})[0];
		return due ? { form: due, test: false } : null;
	}

	isPhone() {
		return window.innerWidth <= PHONE_WIDTH;
	}

	/* ---------- The popup ---------- */

	openPopup(form, test) {
		const { host, root, wrap, card } = this.draw(form, "popup");
		const back = document.activeElement;
		card.insertBefore(this.closeButton(), card.firstChild);
		card.setAttribute("role", "dialog");
		card.setAttribute("aria-labelledby", "t");
		card.setAttribute("tabindex", "-1");
		card.style.outline = "none";
		const onKey = (event) => {
			if (event.key === "Escape" || event.key === "Esc") {
				event.stopPropagation();
				this.closePopup();
			}
		};
		document.addEventListener("keydown", onKey, true);
		wrap.addEventListener("keydown", (event) => this.keepFocus(event, root));
		wrap.addEventListener("mousedown", (event) => {
			if (event.target === wrap) {
				this.closePopup();
			}
		});
		this.popup = { host, wrap, card, form, back, onKey, phone: null };
		document.body.appendChild(host);
		this.placePopup();
		if (!this.popup.phone) {
			card.focus({ preventScroll: true });
		}
		if (!test) {
			this.rememberShown(form);
			this.countView(form);
		}
	}

	closeButton() {
		const button = el("button", { type: "button", class: "close", "aria-label": this.forms.labels.close }, [closeIcon()]);
		button.addEventListener("click", () => this.closePopup());
		return button;
	}

	/** On a phone it is a card above the chat button, and the page stays usable; elsewhere a window in the middle. */
	placePopup() {
		if (!this.popup) {
			return;
		}
		const { wrap, card } = this.popup;
		const phone = this.isPhone();
		if (phone !== this.popup.phone) {
			this.popup.phone = phone;
			wrap.className = phone ? "wrap popup phone" : "wrap popup";
			if (phone) {
				card.removeAttribute("aria-modal");
			} else {
				card.setAttribute("aria-modal", "true");
			}
		}
		let bottom = 12;
		if (phone) {
			const chat = document.querySelector(".yy-feedback-button");
			const box = chat && chat.getBoundingClientRect();
			if (box && box.height > 0 && box.top > window.innerHeight / 2 && box.top < window.innerHeight) {
				bottom = window.innerHeight - box.top + 12;
			}
		}
		wrap.style.bottom = phone ? `${bottom}px` : "";
		card.style.maxHeight = phone ? `${Math.max(160, window.innerHeight - bottom - 12)}px` : "";
	}

	/** Tab goes round inside the window in the middle; the page behind it is out of reach until it is closed. */
	keepFocus(event, root) {
		if (event.key !== "Tab" || !this.popup || this.popup.phone) {
			return;
		}
		const stops = [].slice.call(root.querySelectorAll("button:not([disabled]),input:not([tabindex]),a[href]"));
		const active = root.activeElement;
		const first = stops[0];
		const last = stops[stops.length - 1];
		if (event.shiftKey ? active === first || stops.indexOf(active) === -1 : active === last) {
			event.preventDefault();
			(event.shiftKey ? last : first).focus();
		}
	}

	closePopup() {
		if (!this.popup) {
			return;
		}
		const { host, back, onKey, phone } = this.popup;
		const hadFocus = document.activeElement === host;
		this.popup = null;
		document.removeEventListener("keydown", onKey, true);
		if (host.parentNode) {
			host.parentNode.removeChild(host);
		}
		if ((hadFocus || !phone) && back && back.focus && !FrameManager.getInstance().isOpened()) {
			back.focus({ preventScroll: true });
		}
	}

	/* ---------- Inside the page ---------- */

	drawInline() {
		const forms = this.forms.list.filter((form) => form.kind === "inline");
		this.inline = this.inline.filter(({ host }) => document.documentElement.contains(host));
		if (forms.length === 0) {
			return;
		}
		const places = document.querySelectorAll(`[${INLINE_ATTRIBUTE}]`);
		for (let i = 0; i < places.length; i++) {
			const place = places[i];
			const form = forms.filter(({ id }) => id === place.getAttribute(INLINE_ATTRIBUTE))[0];
			const drawn = this.inline.some(({ host }) => host.parentNode === place);
			if (form && !drawn && (!this.signedUp() || form.id === this.tested())) {
				const { host, wrap } = this.draw(form, "inline");
				wrap.className = "wrap inline";
				place.appendChild(host);
				this.inline.push({ host, form });
			}
		}
		this.inline.forEach(({ host, form }) => {
			const box = host.getBoundingClientRect();
			if (!this.counted[form.id] && !document.hidden && box.height > 0 && box.top < window.innerHeight && box.bottom > 0) {
				this.countView(form);
			}
		});
	}

	/* ---------- The form itself ---------- */

	draw(form, kind) {
		const { labels, privacyUrl } = this.forms;
		const host = el("div", { "data-yaplet-signup": kind });
		const root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
		const color = form.color || ConfigManager.getInstance().getFlowConfig().primaryColor || "#485BFF";

		const input = (id, type, label, autocomplete) => {
			const node = el("input", { id, type, name: id, autocomplete, maxlength: type === "email" ? "254" : "80" });
			return { node, field: el("div", { class: "field" }, [el("label", { for: id }, [label]), node]) };
		};
		const name = form.askName ? input("name", "text", labels.name, "name") : null;
		const email = input("email", "email", labels.email, "email");
		email.node.setAttribute("inputmode", "email");
		email.node.setAttribute("aria-describedby", "error");
		// Nobody sees this one: a program that fills in everything gives itself away.
		const trap = el("input", { type: "text", name: "website", tabindex: "-1", autocomplete: "off" });
		const error = el("p", { class: "error", id: "error", role: "alert" });
		const send = el("button", { type: "submit", class: "send" }, [form.button]);
		send.style.backgroundColor = color;
		send.style.color = calculateContrast(color);
		const sentence = document.createTextNode(form.consent);
		const consent = el("p", { class: "small" }, [sentence]);
		if (privacyUrl) {
			consent.appendChild(document.createTextNode(" "));
			consent.appendChild(el("a", { href: privacyUrl, target: "_blank", rel: "noopener" }, [labels.privacy]));
		}
		const node = el("form", { novalidate: "" }, [name && name.field, email.field, el("div", { class: "trap", "aria-hidden": "true" }, [trap]), error, send, consent]);
		const heading = el("h2", { id: "t", tabindex: "-1" }, [form.heading]);
		const body = el("div", { class: "body" }, [el("div", { class: form.image ? "head under" : "head" }, [heading]), form.text && el("p", {}, [form.text]), node]);
		const image = form.image && el("img", { src: form.image, alt: "" });
		if (image) {
			image.addEventListener("error", () => image.parentNode && image.parentNode.removeChild(image));
		}
		const card = el("div", { class: "card", dir: "auto" }, [image, body]);
		const wrap = el("div", { class: "wrap" }, [card]);
		root.appendChild(el("style", {}, [CSS]));
		root.appendChild(wrap);
		// Many websites have shortcuts on single keys; what is typed here is not meant for them.
		["keydown", "keyup", "keypress"].forEach((type) => host.addEventListener(type, (event) => event.stopPropagation()));

		const say = (message, invalid) => {
			error.textContent = message;
			email.node.setAttribute("aria-invalid", invalid ? "true" : "false");
			if (invalid) {
				email.node.focus();
			}
		};
		node.addEventListener("submit", (event) => {
			event.preventDefault();
			if (send.disabled) {
				return;
			}
			const address = email.node.value.trim();
			if (!EMAIL.test(address)) {
				say(labels.invalid, true);
				return;
			}
			say("", false);
			send.disabled = true;
			const data = { form_id: form.id, email: address, name: name ? name.node.value.trim() : "", consent: form.consent, page_url: window.location.href, website: trap.value };
			this.post("signup", data, (status, answer) => {
				send.disabled = false;
				if (status === 200 && answer && answer.ok) {
					this.finish(form, heading, body, answer);
				} else if (status === 200 && answer && answer.consent) {
					// The owner changed the sentence since this page opened: show the new one, and ask again.
					form.consent = answer.consent;
					sentence.nodeValue = answer.consent;
					consent.style.color = "#b91c1c";
					consent.setAttribute("role", "alert");
				} else {
					say(status === 422 ? labels.invalid : labels.failed, status === 422);
				}
			});
		});
		return { host, root, wrap, card };
	}

	finish(form, heading, body, answer) {
		this.rememberSignedUp();
		heading.textContent = answer.thanks || form.heading;
		while (body.lastChild && body.childNodes.length > 1) {
			body.removeChild(body.lastChild);
		}
		if (answer.note) {
			body.appendChild(el("p", {}, [answer.note]));
		}
		if (answer.code) {
			body.appendChild(el("div", { class: "code" }, [el("span", {}, [this.forms.labels.code]), el("strong", {}, [answer.code])]));
		}
		heading.focus({ preventScroll: true });
	}

	/* ---------- The server ---------- */

	countView(form) {
		if (this.counted[form.id]) {
			return;
		}
		this.counted[form.id] = true;
		this.post("view", { form_id: form.id }, () => { });
	}

	post(path, data, done) {
		const session = Session.getInstance();
		const http = new XMLHttpRequest();
		let answered = false;
		const answer = (status, body) => {
			if (!answered) {
				answered = true;
				done(status, body);
			}
		};
		http.open("POST", `${session.apiUrl}/sdk/forms/${path}`);
		http.setRequestHeader("Content-Type", "application/json;charset=UTF-8");
		session.injectSession(http);
		http.timeout = 15000;
		http.onerror = http.ontimeout = () => answer(0, null);
		http.onreadystatechange = () => {
			if (http.readyState !== 4) {
				return;
			}
			let body = null;
			try {
				body = JSON.parse(http.responseText);
			} catch (e) { }
			answer(http.status, body);
		};
		http.send(JSON.stringify(data));
	}
}
