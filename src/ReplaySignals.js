import Session from "./Session";

/**
 * Counts what went wrong on the page while a session-replay part is being recorded:
 * uncaught script errors and unhandled promise rejections (`scriptErrors`), and
 * requests answered with status 400+ or not answered at all (`failedRequests`).
 * Counts only — nothing about the error or the request is kept.
 *
 * This runs inside customers' pages, so it must never change how a page behaves:
 * - fetch: outside recording, and for the script's own calls, the page gets fetch's original
 *   promise back, untouched; while recording it gets a chain on that promise that resolves to
 *   the same response or rejects with the same error object (so the page's own handling, and
 *   the browser's "Uncaught (in promise)" for a failure nobody catches, stay as without us);
 * - XHR: the previous `open` is always called with the same `this` and arguments
 *   (it may be NetworkIntercepter's wrapper — chaining is fine);
 * - no hook body can throw into the page.
 *
 * The script's own calls to Yaplet (`apiUrl + "/sdk/…"`) are never counted, and aborted
 * requests are never counted. Installed once, by ReplayManager.start() / resume().
 */
export default class ReplaySignals {
	scriptErrors = 0;
	failedRequests = 0;
	counting = false;
	installed = false;
	ownPrefixFor = null;
	ownPrefix = null;

	// ReplaySignals singleton
	static instance;
	static getInstance() {
		if (!this.instance) {
			this.instance = new ReplaySignals();
		}
		return this.instance;
	}

	setCounting(on) {
		this.counting = !!on;
	}

	/**
	 * Returns the counts since the last take() and starts again from zero.
	 */
	take() {
		const result = {
			scriptErrors: this.scriptErrors,
			failedRequests: this.failedRequests,
		};
		this.scriptErrors = 0;
		this.failedRequests = 0;
		return result;
	}

	countScriptError() {
		if (this.counting) {
			this.scriptErrors++;
		}
	}

	countFailedRequest() {
		if (this.counting) {
			this.failedRequests++;
		}
	}

	/**
	 * True when the address is one of the script's own calls to Yaplet.
	 * An address that cannot be read is not the script's own.
	 */
	isOwnUrl(url) {
		try {
			if (url === undefined || url === null || url === "") {
				return false;
			}
			const apiUrl = Session.getInstance().apiUrl;
			if (!apiUrl) {
				return false;
			}
			if (this.ownPrefixFor !== apiUrl) {
				this.ownPrefix = new URL(apiUrl + "/sdk/", window.location.href).href;
				this.ownPrefixFor = apiUrl;
			}
			return new URL(String(url), window.location.href).href.indexOf(this.ownPrefix) === 0;
		} catch (error) {
			return false;
		}
	}

	install() {
		if (this.installed || typeof window === "undefined") {
			return;
		}
		this.installed = true;

		this.installErrorListeners();
		this.installFetchHook();
		this.installXhrHook();
	}

	installErrorListeners() {
		const self = this;
		try {
			window.addEventListener("error", function (event) {
				try {
					// A failed image / script / stylesheet load is not a script error.
					const target = event && event.target;
					if (target && target !== window && target.nodeType === 1) {
						return;
					}
					self.countScriptError();
				} catch (error) {}
			});
			window.addEventListener("unhandledrejection", function () {
				try {
					self.countScriptError();
				} catch (error) {}
			});
		} catch (error) {}
	}

	installFetchHook() {
		const self = this;
		try {
			if (typeof window.fetch !== "function") {
				return;
			}
			const originalFetch = window.fetch;
			window.fetch = function (input) {
				const promise = originalFetch.apply(this, arguments);
				return self.watchFetch(input, promise);
			};
		} catch (error) {}
	}

	/**
	 * Returns the promise the page gets from fetch. While counting: a chain on fetch's promise
	 * that counts a failed request and hands on the same response, or re-throws the same error.
	 * Watching the original promise on the side instead would mark its rejection as handled, and
	 * a failed fetch nobody catches would no longer raise "Uncaught (in promise)" for the page's
	 * own error tracker. Outside recording, for the script's own calls, or if anything here goes
	 * wrong, fetch's original promise is returned untouched.
	 */
	watchFetch(input, promise) {
		try {
			if (!this.counting || !promise || typeof promise.then !== "function") {
				return promise;
			}
			const url = input && typeof input === "object" && typeof input.url === "string" ? input.url : input;
			if (this.isOwnUrl(url)) {
				return promise;
			}
			const self = this;
			const watched = promise.then(
				function (response) {
					try {
						if (response && response.status >= 400) {
							self.countFailedRequest();
						}
					} catch (error) {}
					return response;
				},
				function (error) {
					try {
						if (!error || error.name !== "AbortError") {
							self.countFailedRequest();
						}
					} catch (e) {}
					throw error;
				},
			);
			return watched && typeof watched.then === "function" ? watched : promise;
		} catch (error) {
			return promise;
		}
	}

	installXhrHook() {
		const self = this;
		try {
			if (typeof XMLHttpRequest === "undefined" || !XMLHttpRequest.prototype || typeof WeakMap !== "function") {
				return;
			}
			const previousOpen = XMLHttpRequest.prototype.open;
			if (typeof previousOpen !== "function") {
				return;
			}
			// Per request: is its current address the script's own? (A request can be opened again.)
			const ownByRequest = new WeakMap();
			XMLHttpRequest.prototype.open = function (method, url) {
				try {
					self.watchXhr(this, url, ownByRequest);
				} catch (error) {}
				return previousOpen.apply(this, arguments);
			};
		} catch (error) {}
	}

	watchXhr(xhr, url, ownByRequest) {
		const firstOpen = !ownByRequest.has(xhr);
		ownByRequest.set(xhr, this.isOwnUrl(url));
		if (!firstOpen) {
			return;
		}

		const self = this;
		const countUnlessOwn = function () {
			try {
				if (!ownByRequest.get(xhr)) {
					self.countFailedRequest();
				}
			} catch (error) {}
		};

		// "abort" is never counted.
		xhr.addEventListener("load", function () {
			try {
				if (xhr.status >= 400) {
					countUnlessOwn();
				}
			} catch (error) {}
		});
		xhr.addEventListener("error", countUnlessOwn);
		xhr.addEventListener("timeout", countUnlessOwn);
	}
}
