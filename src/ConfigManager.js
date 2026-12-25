import { loadFromYapletCache, saveToYapletCache } from "./Helper";
import FrameManager from "./FrameManager";
import FeedbackButtonManager from "./FeedbackButtonManager";
import TranslationManager from "./TranslationManager";
import NetworkIntercepter from "./NetworkIntercepter";
import Session from "./Session";
import NotificationManager from "./NotificationManager";
import ModuleRegistry from "./ModuleRegistry";
import SalesSignals from "./SalesSignals";
import { getYaplet } from "./YapletRuntime";

const parseIntWithDefault = (val, def) => {
  const parsed = parseInt(val);
  if (isNaN(parsed)) {
    return def;
  }
  return parsed;
};

// The brand's sign-up forms are drawn by their own small file, asked for only when a form is switched on.
let signupForms = null;
export const updateSignupForms = (forms) => {
  if (!signupForms && !(forms && forms.list && forms.list.length > 0)) {
    return;
  }
  signupForms = signupForms || import(/* webpackChunkName: "signup-forms" */ "./SignupForms");
  signupForms
    .then((chunk) => chunk.default.getInstance().update(forms))
    .catch(() => {
      signupForms = null;
    });
};

export default class ConfigManager {
  flowConfig = null;
  flowConfigOverride = {};
  projectActions = null;
  onConfigLoadedListener = [];
  aiTools = [];

  onConfigLoaded = (onConfigLoaded) => {
    if (this.flowConfig !== null) {
      onConfigLoaded();
    } else {
      this.onConfigLoadedListener.push(onConfigLoaded);
    }
  };

  // ConfigManager singleton
  static instance;
  static getInstance() {
    if (!this.instance) {
      this.instance = new ConfigManager();
    }
    return this.instance;
  }

  /**
   * Returns the loaded flow config.
   * @returns
   */
  getFlowConfig() {
    return this.flowConfig;
  }

  setFlowConfig(flowConfig) {
    this.flowConfigOverride = { ...flowConfig };
    this.applyStylesFromConfig();
    FeedbackButtonManager.getInstance().refresh();
    NotificationManager.getInstance().updateContainerStyle();
  }

  setAiTools = (aiTools) => {
    this.aiTools = aiTools;
  };

  getAiTools = () => {
    return this.aiTools;
  };

  /**
   * Load config.
   * @returns {string}
   */
  start = () => {
    if (this.flowConfig) {
      return Promise.resolve();
    }
    const session = Session.getInstance();
    const cachedConfig = loadFromYapletCache(
      `config-${session.sdkKey
      }-${TranslationManager.getInstance().getActiveLanguage()}`
    );
    if (cachedConfig) {
      const configToApply = cachedConfig.flowConfig
        ? cachedConfig
        : { flowConfig: cachedConfig };
      this.applyConfig(configToApply, true);
      // Stale-while-revalidate: cached config painted instantly above; now fetch
      // fresh in the background so dashboard changes (colors, position, etc.)
      // propagate on the next page load instead of being pinned forever in
      // localStorage. Errors are swallowed — the stale UI keeps working.
      this.loadConfigFromServer().catch(() => { });
      return Promise.resolve();
    }

    return this.loadConfigFromServer();
  };

  loadConfigFromServer = () => {
    const self = this;
    return new Promise(function (resolve, reject) {
      const session = Session.getInstance();
      const http = new XMLHttpRequest();
      const lang = TranslationManager.getInstance().getActiveLanguage();
      http.open("GET", session.apiUrl + "/sdk/config");
      http.setRequestHeader("Content-Type", "application/json;charset=UTF-8");
      session.injectSession(http);
      // 10s ceiling — without this, a hung config request leaves the SDK stuck forever.
      http.timeout = 10000;
      http.ontimeout = function () {
        reject(new Error("config-timeout"));
      };
      http.onerror = function () {
        reject(new Error("config-network-error"));
      };
      http.onreadystatechange = function (e) {
        if (http.readyState === 4) {
          if (http.status === 200 || http.status === 201) {
            try {
              const config = JSON.parse(http.responseText);
              try {
                saveToYapletCache(`config-${session.sdkKey}-${lang}`, config);
              } catch (exp) { }
              self.applyConfig(config);
              return resolve();
            } catch (e) { }
          }
          reject(new Error("config-bad-response"));
        }
      };
      http.send();
    });
  };

  applyStylesFromConfig() {
    const flowConfig = { ...this.flowConfig, ...this.flowConfigOverride };
    const yaplet = getYaplet();
    if (!yaplet) {
      return;
    }

    yaplet.setStyles(
      flowConfig.primaryColor ? flowConfig.primaryColor : "#485BFF",
      flowConfig.headerColor ? flowConfig.headerColor : "#485BFF",
      flowConfig.primaryColor ? flowConfig.primaryColor : "#485BFF",
      flowConfig.backgroundColor ? flowConfig.backgroundColor : "#FFFFFF",
      parseIntWithDefault(flowConfig.borderRadius, 20),
      parseIntWithDefault(flowConfig.buttonX, 20),
      parseIntWithDefault(flowConfig.buttonY, 20),
      flowConfig.feedbackButtonPosition,
      Math.max(flowConfig.zIndexBase || 0, 2147483600),
      flowConfig.feedbackButtonGradient || null,
      flowConfig.feedbackButtonIconColor || null,
      // The widget's Home background and its ink, computed by the server from the widget's
      // theme: what the loading skin is painted with while the widget boots.
      flowConfig.heroBackground || null,
      flowConfig.heroTextColor || null,
      // The launcher bubble's corner, computed by the server from the widget's corner preset.
      // Absent (no stored preset, an older config) = null = the circle, so a config cached
      // before the key existed shows today's launcher — the same promise `heroBackground` makes.
      parseIntWithDefault(flowConfig.launcherRadius, null),
      // The highlight ring's color, computed by the server from the launcher's own settings.
      // Absent (the widget has no ring, or a config cached before the key existed) = null = no
      // ring at all, so the bubble looks exactly as it does today.
      flowConfig.launcherRing || null
    );

    FeedbackButtonManager.getInstance().updateFeedbackButtonState();
    NotificationManager.getInstance().updateContainerStyle();
  }

  notifyConfigLoaded() {
    if (this.onConfigLoadedListener.length > 0) {
      for (var i = 0; i < this.onConfigLoadedListener.length; i++) {
        this.onConfigLoadedListener[i]();
      }
    }
    this.onConfigLoadedListener = [];
  }

  /**
   * Applies the Yaplet config.
   * @param {*} config
   * @param {boolean} fromCache kept from an earlier page: what is in it may have been switched off since
   */
  applyConfig(config, fromCache = false) {
    try {
      const flowConfig = { ...config.flowConfig, ...this.flowConfigOverride };
      this.flowConfig = flowConfig;

      // Update styles.
      this.applyStylesFromConfig();

      // Send config update.
      FrameManager.getInstance().sendConfigUpdate();
      FeedbackButtonManager.getInstance().updateFeedbackButtonState();
      NotificationManager.getInstance().updateContainerStyle();

      const ReplayManager = ModuleRegistry.get("ReplayManager");
      if (ReplayManager) {
        ReplayManager.getInstance().updateFromConfig(flowConfig);
      }

      // Only the server's word counts here, not setFlowConfig: off unless the brand's sales settings switched it on
      // (the fresh config may switch it off again).
      SalesSignals.getInstance().updateFromConfig(config.flowConfig);
      if (!fromCache && config.flowConfig) {
        updateSignupForms(config.flowConfig.signupForms);
      }

      if (flowConfig.enableNetworkLogs) {
        NetworkIntercepter.getInstance().start();
      }

      NetworkIntercepter.getInstance().setLoadAllResources(
        flowConfig.sendNetworkResources ? true : false
      );

      if (flowConfig.networkLogPropsToIgnore) {
        NetworkIntercepter.getInstance().setFilters(
          flowConfig.networkLogPropsToIgnore
        );
      }

      if (flowConfig.networkLogBlacklist) {
        NetworkIntercepter.getInstance().setBlacklist(
          flowConfig.networkLogBlacklist
        );
      }

      TranslationManager.getInstance().updateRTLSupport();

      const yaplet = getYaplet();
      if (yaplet) {
        yaplet.enableShortcuts(flowConfig.enableShortcuts ? true : false);
      }

      this.notifyConfigLoaded();
    } catch (e) { }
  }
}
