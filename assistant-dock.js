/* assistant-dock.js */
(function () {
  "use strict";

  const instances = new WeakMap();
  let sequence = 0;

  /**
   * 将已有助手 DOM 移入右侧可收起浮窗。
   *
   * @param {HTMLElement} host 已有助手元素，不会克隆其内容。
   * @returns {{open: Function, close: Function, toggle: Function,
   *            destroy: Function, isOpen: boolean}}
   */
  window.mountQuoteDock = function mountQuoteDock(host) {
    const doc = host && host.ownerDocument;
    const win = doc && doc.defaultView;

    if (!win || !(host instanceof win.HTMLElement)) {
      throw new TypeError("mountQuoteDock(host) 需要一个 HTMLElement。");
    }

    if (!doc.body) {
      throw new Error("请在 DOM 加载完成后调用 mountQuoteDock(host)。");
    }

    if (
      host === doc.body ||
      host === doc.documentElement ||
      host.contains(doc.body)
    ) {
      throw new Error("host 必须是助手容器，不能是页面根元素。");
    }

    const existing = instances.get(host);
    if (existing) return existing;

    const originalParent = host.parentNode;
    const originalSlot = host.getAttribute("slot");
    const placeholder = doc.createComment("quote-dock: original host position");

    if (originalParent) {
      originalParent.insertBefore(placeholder, host);
    }

    const root = doc.createElement("div");
    root.setAttribute("data-quote-dock", "");

    // 浮窗 UI 使用 Shadow DOM，避免样式污染页面。
    // 助手本身通过 slot 展示，仍处于 Light DOM，
    // 保留原有页面样式、事件监听器和 DOM 状态。
    const shadow = root.attachShadow({ mode: "open" });
    const id = `quote-dock-${Date.now().toString(36)}-${++sequence}`;

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          position: fixed;
          inset: 0;
          z-index: 2147483000;
          display: block;
          pointer-events: none;
          font-family: system-ui, -apple-system, BlinkMacSystemFont,
            "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
          font-size: 14px;
          line-height: 1.5;
          color: #172033;
          color-scheme: light;
          -webkit-text-size-adjust: 100%;
        }

        *, *::before, *::after {
          box-sizing: border-box;
        }

        [hidden] {
          display: none !important;
        }

        .trigger, .close {
          all: unset;
          box-sizing: border-box;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          font: inherit;
          -webkit-tap-highlight-color: transparent;
        }

        .trigger {
          position: fixed;
          right: 16px;
          right: max(16px, env(safe-area-inset-right, 0px));
          bottom: 16px;
          bottom: max(16px, env(safe-area-inset-bottom, 0px));
          gap: 8px;
          min-height: 48px;
          padding: 0 18px;
          border: 1px solid rgba(255, 255, 255, .18);
          border-radius: 999px;
          background: #2563eb;
          color: #fff;
          font-weight: 600;
          box-shadow: 0 6px 24px rgba(15, 23, 42, .24);
          pointer-events: auto;
          user-select: none;
        }

        .trigger:hover {
          background: #1d4ed8;
        }

        .trigger:active {
          transform: translateY(1px);
        }

        .trigger svg {
          width: 20px;
          height: 20px;
          flex: none;
        }

        .panel {
          position: fixed;
          right: 16px;
          right: max(16px, env(safe-area-inset-right, 0px));
          bottom: 80px;
          bottom: calc(80px + env(safe-area-inset-bottom, 0px));
          display: flex;
          flex-direction: column;
          width: 420px;
          max-width: calc(100vw - 32px);
          height: 640px;
          max-height: calc(
            100vh - 96px -
            env(safe-area-inset-top, 0px) -
            env(safe-area-inset-bottom, 0px)
          );
          overflow: hidden;
          border: 1px solid #dbe2ed;
          border-radius: 16px;
          background: #fff;
          box-shadow: 0 16px 48px rgba(15, 23, 42, .22);
          pointer-events: auto;
          animation: dock-enter .16s ease-out;
        }

        @supports (height: 100dvh) {
          .panel {
            max-height: calc(
              100dvh - 96px -
              env(safe-area-inset-top, 0px) -
              env(safe-area-inset-bottom, 0px)
            );
          }
        }

        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex: none;
          min-height: 56px;
          padding: 8px 12px 8px 16px;
          border-bottom: 1px solid #e5eaf2;
          background: #f8fafc;
        }

        .title {
          margin: 0;
          font-size: 15px;
          font-weight: 650;
          line-height: 1.4;
        }

        .close {
          width: 40px;
          height: 40px;
          flex: none;
          border-radius: 10px;
          color: #475569;
          font-size: 24px;
          line-height: 1;
        }

        .close:hover {
          background: #e8edf5;
          color: #172033;
        }

        .trigger:focus-visible,
        .close:focus-visible {
          outline: 3px solid #60a5fa;
          outline-offset: 3px;
        }

        .content {
          flex: 1 1 auto;
          min-width: 0;
          min-height: 0;
          overflow: auto;
          overscroll-behavior: contain;
          -webkit-overflow-scrolling: touch;
          background: #fff;
        }

        slot {
          display: block;
          min-height: 100%;
        }

        ::slotted(*) {
          box-sizing: border-box;
          max-width: 100%;
        }

        @media (max-width: 600px) {
          .panel {
            left: max(8px, env(safe-area-inset-left, 0px));
            right: max(8px, env(safe-area-inset-right, 0px));
            bottom: calc(76px + env(safe-area-inset-bottom, 0px));
            width: auto;
            max-width: none;
            border-radius: 14px;
          }

          .trigger {
            right: max(12px, env(safe-area-inset-right, 0px));
            bottom: max(12px, env(safe-area-inset-bottom, 0px));
            min-height: 48px;
            padding: 0 16px;
          }
        }

        @media (prefers-reduced-motion: reduce) {
          .panel {
            animation: none;
          }

          .trigger:active {
            transform: none;
          }
        }

        @keyframes dock-enter {
          from {
            opacity: 0;
            transform: translateY(8px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
      </style>

      <section
        class="panel"
        id="${id}-panel"
        role="dialog"
        aria-modal="false"
        aria-labelledby="${id}-title"
        hidden
      >
        <header class="header">
          <h2 class="title" id="${id}-title">行情助手</h2>
          <button
            class="close"
            type="button"
            aria-label="收起行情助手"
            title="收起（Esc）"
          >×</button>
        </header>
        <div class="content">
          <slot></slot>
        </div>
      </section>

      <button
        class="trigger"
        type="button"
        aria-haspopup="dialog"
        aria-controls="${id}-panel"
        aria-expanded="false"
        title="打开行情助手"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path d="M4 4v16h16"/>
          <path d="m7 14 4-4 4 3 5-7"/>
        </svg>
        <span>行情助手</span>
      </button>
    `;

    const panel = shadow.querySelector(".panel");
    const trigger = shadow.querySelector(".trigger");
    const closeButton = shadow.querySelector(".close");

    let opened = false;
    let destroyed = false;
    let returnFocus = null;
    let focusFrame = null;

    // 清除原 slot 名，确保已有助手进入默认插槽；销毁时恢复。
    host.removeAttribute("slot");
    root.appendChild(host);
    doc.body.appendChild(root);

    function activeElementDeep() {
      let element = doc.activeElement;

      while (
        element &&
        element.shadowRoot &&
        element.shadowRoot.activeElement
      ) {
        element = element.shadowRoot.activeElement;
      }

      return element;
    }

    function isInsideDock(element) {
      // 跨越 Shadow DOM 边界判断归属。
      while (element) {
        if (element === root) return true;
        element = element.parentNode || element.host || null;
      }

      return false;
    }

    function focusElement(element) {
      if (
        !element ||
        !element.isConnected ||
        typeof element.focus !== "function"
      ) {
        return false;
      }

      try {
        element.focus({ preventScroll: true });
      } catch (_) {
        try {
          element.focus();
        } catch (_) {
          return false;
        }
      }

      return activeElementDeep() === element;
    }

    function cancelFocusFrame() {
      if (focusFrame !== null) {
        win.cancelAnimationFrame(focusFrame);
        focusFrame = null;
      }
    }

    function open() {
      if (destroyed || opened) return;

      returnFocus = activeElementDeep();
      opened = true;
      panel.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      trigger.title = "收起行情助手";

      doc.addEventListener("keydown", onKeyDown, true);

      // 非模态浮窗，不锁定页面滚动、不强制圈住 Tab 焦点。
      focusFrame = win.requestAnimationFrame(function () {
        focusFrame = null;
        if (opened && !destroyed) focusElement(host.querySelector("input") || closeButton);
      });
    }

    function close() {
      if (destroyed || !opened) return;

      cancelFocusFrame();
      opened = false;
      panel.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      trigger.title = "打开行情助手";
      doc.removeEventListener("keydown", onKeyDown, true);

      // 优先回到打开浮窗前的元素；不可用时回到浮动按钮。
      const target = returnFocus;
      returnFocus = null;

      if (
        !target ||
        target === doc.body ||
        target === doc.documentElement ||
        (isInsideDock(target) && target !== trigger) ||
        !focusElement(target)
      ) {
        focusElement(trigger);
      }
    }

    function toggle() {
      if (opened) close();
      else open();
    }

    function onKeyDown(event) {
      if (
        !opened ||
        event.key !== "Escape" ||
        event.isComposing
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      close();
    }

    function destroy() {
      if (destroyed) return;

      const active = activeElementDeep();
      const shouldRestoreFocus = isInsideDock(active);
      const target = returnFocus;

      cancelFocusFrame();
      doc.removeEventListener("keydown", onKeyDown, true);
      trigger.removeEventListener("click", toggle);
      closeButton.removeEventListener("click", close);

      opened = false;
      destroyed = true;
      returnFocus = null;

      if (originalSlot === null) {
        host.removeAttribute("slot");
      } else {
        host.setAttribute("slot", originalSlot);
      }

      // 恢复原位置；原本未挂载的 host 则恢复为未挂载状态。
      if (placeholder.parentNode) {
        placeholder.parentNode.replaceChild(host, placeholder);
      } else if (originalParent) {
        originalParent.appendChild(host);
      } else {
        host.remove();
      }

      root.remove();
      instances.delete(host);

      if (shouldRestoreFocus) {
        // host 内原先获得焦点的控件已恢复，可继续聚焦该控件。
        if (!focusElement(active)) {
          focusElement(target);
        }
      }
    }

    trigger.addEventListener("click", toggle);
    closeButton.addEventListener("click", close);

    const controller = Object.freeze({
      open,
      close,
      toggle,
      destroy,
      get isOpen() {
        return opened;
      }
    });

    instances.set(host, controller);
    return controller;
  };
})();
