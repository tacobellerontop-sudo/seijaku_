/* pageAction: an extension's per-page button. Firefox puts it in the
   address bar; Seijaku has no address bar to put it in, so it sits in
   the strip beside the browserAction buttons (#ext-buttons) and shows
   only while the extension shows it for the current tab. The per-tab
   state (shown, icon, title, popup) is the engine's own PageActionBase;
   the popup is the same SeijakuPopup a browserAction uses. Modelled on
   Firefox's ext-pageAction.js (Mozilla Public License 2.0). Extensions
   such as the WebHID add-on show it on pages that use a device. */

"use strict";

var { ExtensionError } = ExtensionUtils;
var { PageActionBase } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionActions.sys.mjs"
);

const seijakuPageActions = new WeakMap();

class SeijakuPageAction extends PageActionBase {
  constructor(extension, api) {
    let tabContext = new TabContext(() => this.getContextData(null));
    super(tabContext, extension);
    this.extensionApi = api;
    this.widgetId = `ext-page-${makeWidgetId(extension.id)}`;
    this.onWindowOpen = window => this.addButton(window);
  }

  build() {
    for (let window of windowTracker.browserWindows()) {
      this.addButton(window);
    }
    windowTracker.addOpenListener(this.onWindowOpen);
  }

  addButton(window) {
    let container = window.document.getElementById("ext-buttons");
    if (!container || window.document.getElementById(this.widgetId)) {
      return;
    }
    if (!this.extension.canAccessWindow(window)) {
      return;
    }
    let button = window.document.createElement("button");
    button.id = this.widgetId;
    button.className = "ext-button ext-page-action";
    button.setAttribute("tabindex", "-1");
    button.hidden = true;
    let img = window.document.createElement("img");
    img.alt = "";
    button.append(img);
    button.addEventListener("click", event => this.onButtonClick(window, event));
    container.append(button);
    this.updateWindow(window);
  }

  // A sleeping tab has no page to match show_matches against.
  isShownForTab(tab) {
    if (!tab.linkedBrowser && this.getContextData(tab).enabled === undefined) {
      return false;
    }
    return super.isShownForTab(tab);
  }

  updateWindow(window) {
    let button = window.document.getElementById(this.widgetId);
    let selected = shellOf(window)?.selected;
    if (!button) {
      return;
    }
    let shown = !!selected && this.isShownForTab(selected);
    button.hidden = !shown;
    if (!shown) {
      return;
    }
    let values = this.getContextData(selected);
    button.title = values.title || this.extension.name;
    let { icon } = ExtensionParent.IconDetails.getPreferredIcon(
      values.icon || {},
      this.extension,
      16 * window.devicePixelRatio
    );
    let img = button.firstChild;
    if (icon && img.getAttribute("src") != icon) {
      img.setAttribute("src", icon);
    }
  }

  updateOnChange(target) {
    if (target?.el) {
      let window = target.el.ownerDocument.defaultView;
      if (shellOf(window)?.selected === target) {
        this.updateWindow(window);
      }
      return;
    }
    for (let window of windowTracker.browserWindows()) {
      this.updateWindow(window);
    }
  }

  onButtonClick(window, event) {
    let tab = shellOf(window)?.selected;
    if (!tab) {
      return;
    }
    let current = SeijakuPopup.open.get(window);
    if (current) {
      current.close();
      return;
    }
    this.handleClick(window, tab, {
      button: event.button,
      modifiers: clickModifiersFromEvent(event),
    });
  }

  handleClick(window, tab, clickInfo) {
    let popupURL = this.triggerClickOrPopup(tab, clickInfo);
    let button = window.document.getElementById(this.widgetId);
    if (popupURL && button) {
      let popup = new SeijakuPopup(this, window, button, popupURL);
      SeijakuPopup.open.set(window, popup);
      popup.open();
    }
  }

  getTab(tabId) {
    if (tabId == null) {
      return null;
    }
    let tab = tabTracker.getTab(tabId);
    if (!this.extension.tabManager.canAccessTab(tab)) {
      throw new ExtensionError(`Invalid tab ID: ${tabId}`);
    }
    return tab;
  }

  dispatchClick(tab, clickInfo) {
    this.extensionApi.emit("click", tab, clickInfo);
  }

  isPanelShownBlockingOpenPopup(window) {
    return !!SeijakuPopup.open.get(window);
  }

  onShutdown() {
    windowTracker.removeOpenListener(this.onWindowOpen);
    for (let window of windowTracker.browserWindows()) {
      let popup = SeijakuPopup.open.get(window);
      if (popup?.action === this) {
        popup.close();
      }
      window.document.getElementById(this.widgetId)?.remove();
    }
    super.onShutdown();
  }
}

global.clickModifiersFromEvent ??= event => {
  const map = { shiftKey: "Shift", altKey: "Alt", metaKey: "Command", ctrlKey: "Ctrl" };
  return Object.keys(map).filter(key => event[key]).map(key => map[key]);
};

this.pageAction = class extends ExtensionAPIPersistent {
  static for(extension) {
    return seijakuPageActions.get(extension);
  }

  async onManifestEntry() {
    let { extension } = this;
    this.action = new SeijakuPageAction(extension, this);
    await this.action.loadIconData();
    seijakuPageActions.set(extension, this.action);
    this.action.build();
  }

  onShutdown() {
    this.action?.onShutdown();
    seijakuPageActions.delete(this.extension);
  }

  PERSISTENT_EVENTS = {
    onClicked({ context, fire }) {
      let { tabManager } = this.extension;
      async function listener(_event, tab, clickInfo) {
        if (fire.wakeup) {
          await fire.wakeup();
        }
        let call = () => fire.sync(tabManager.convert(tab), clickInfo);
        if (context && tab.browser) {
          context.withPendingBrowser(tab.browser, call);
        } else {
          call();
        }
      }
      this.on("click", listener);
      return {
        unregister: () => this.off("click", listener),
        convert(newFire, extContext) {
          fire = newFire;
          context = extContext;
        },
      };
    },
  };

  getAPI(context) {
    let { action } = this;
    return {
      pageAction: {
        ...action.api(context),

        onClicked: new EventManager({
          context,
          module: "pageAction",
          event: "onClicked",
          inputHandling: true,
          extensionApi: this,
        }).api(),

        openPopup: () => {
          let window = windowTracker.topWindow;
          let tab = window && shellOf(window)?.selected;
          if (tab) {
            action.throwIfOpenPopupIsBlockedByAnyAction(window);
            action.handleClick(window, tab, { button: 0, modifiers: [] });
          }
        },
      },
    };
  }
};

global.pageActionFor = this.pageAction.for;
