/*!
 * Gang Sheet Builder — storefront embed loader
 *
 * Drop this on modfirst.com to open the builder in an iframe and receive the
 * finished line item back:
 *
 *   <div id="gang-sheet"></div>
 *   <script src="https://builder.modfirst.com/embed/gangsheet-embed.js"></script>
 *   <script>
 *     GangSheetBuilder.mount({
 *       target: '#gang-sheet',
 *       // Minted by YOUR server — see docs/INTEGRATION-modfirst.md. Never
 *       // build a handoff token in the browser: it would expose the secret.
 *       createSession: () => fetch('/api/gang-sheet/start', { method: 'POST' })
 *                              .then(r => r.json()),
 *       onAddToCart: async (cartItem) => {
 *         await fetch('/api/cart/items', {
 *           method: 'POST',
 *           headers: { 'Content-Type': 'application/json' },
 *           body: JSON.stringify({ orderId: cartItem.orderId }),
 *         });
 *         window.location.href = '/cart';
 *       },
 *     });
 *   </script>
 *
 * No dependencies, no build step, works as a plain <script> tag.
 */
(function (global) {
  "use strict";

  var PROTOCOL_VERSION = 1;

  /** Origin this script was served from — where the builder lives. */
  function builderOrigin() {
    var current = document.currentScript;
    if (current && current.src) {
      try {
        return new URL(current.src).origin;
      } catch (e) {
        /* fall through */
      }
    }
    // currentScript is null inside a module or an async callback; fall back to
    // the last script tag that looks like this file.
    var scripts = document.getElementsByTagName("script");
    for (var i = scripts.length - 1; i >= 0; i--) {
      if (scripts[i].src && scripts[i].src.indexOf("gangsheet-embed.js") !== -1) {
        try {
          return new URL(scripts[i].src).origin;
        } catch (e) {
          /* keep looking */
        }
      }
    }
    return global.location.origin;
  }

  var ORIGIN = builderOrigin();

  function resolveTarget(target) {
    if (!target) throw new Error("[gangsheet] `target` is required.");
    var el = typeof target === "string" ? document.querySelector(target) : target;
    if (!el) throw new Error("[gangsheet] target not found: " + target);
    return el;
  }

  /**
   * Mount the builder.
   *
   * @param {object} options
   * @param {string|Element} options.target         Container element or selector.
   * @param {function} options.createSession        () => Promise<{ sessionId|session, token }>
   * @param {function} options.onAddToCart          (cartItem) => void | Promise<void>
   * @param {function} [options.onReady]            (sessionId) => void
   * @param {function} [options.onChange]           ({ revision, sheetCount, designCount }) => void
   * @param {function} [options.onError]            (message, code) => void
   * @param {string}   [options.height="80vh"]      CSS height for the iframe.
   * @param {string}   [options.redirectUrl]        Navigate here after a successful add.
   * @returns {{ destroy: function, iframe: HTMLIFrameElement }}
   */
  function mount(options) {
    if (!options || typeof options.createSession !== "function") {
      throw new Error("[gangsheet] `createSession` must be a function.");
    }

    var container = resolveTarget(options.target);
    var height = options.height || "80vh";

    var iframe = document.createElement("iframe");
    iframe.style.width = "100%";
    iframe.style.height = height;
    iframe.style.border = "0";
    iframe.style.display = "block";
    iframe.setAttribute("title", "Gang Sheet Builder");
    // The builder needs to read files the shopper picks and download proofs.
    iframe.setAttribute(
      "allow",
      "clipboard-write; fullscreen"
    );

    var sessionId = null;
    var destroyed = false;

    function fail(message, code) {
      if (typeof options.onError === "function") options.onError(message, code);
      else console.error("[gangsheet] " + message);
    }

    /** Only accept messages from the builder's own origin. */
    function onMessage(event) {
      if (event.origin !== ORIGIN) return;
      if (event.source !== iframe.contentWindow) return;

      var data = event.data;
      if (!data || typeof data !== "object" || typeof data.type !== "string") return;

      switch (data.type) {
        case "gangsheet:ready":
          sessionId = data.sessionId;
          if (data.version !== PROTOCOL_VERSION) {
            console.warn(
              "[gangsheet] builder protocol v" +
                data.version +
                " but this loader expects v" +
                PROTOCOL_VERSION +
                " — update the embed script."
            );
          }
          if (typeof options.onReady === "function") options.onReady(sessionId);
          break;

        case "gangsheet:resize":
          if (typeof data.height === "number" && data.height > 0) {
            iframe.style.height = data.height + "px";
          }
          break;

        case "gangsheet:state-changed":
          if (typeof options.onChange === "function") {
            options.onChange({
              sessionId: data.sessionId,
              revision: data.revision,
              sheetCount: data.sheetCount,
              designCount: data.designCount,
            });
          }
          break;

        case "gangsheet:add-to-cart":
          handleAddToCart(data.cartItem);
          break;

        case "gangsheet:error":
          fail(data.message, data.code);
          break;

        case "gangsheet:cancel":
          if (typeof options.onCancel === "function") options.onCancel();
          break;
      }
    }

    function reply(message) {
      if (!iframe.contentWindow) return;
      iframe.contentWindow.postMessage(message, ORIGIN);
    }

    function handleAddToCart(cartItem) {
      if (!cartItem || !cartItem.orderId) {
        fail("The builder sent an add-to-cart message with no cart item.");
        return;
      }

      var result;
      try {
        result =
          typeof options.onAddToCart === "function"
            ? options.onAddToCart(cartItem)
            : undefined;
      } catch (err) {
        reply({
          type: "gangsheet:cart-rejected",
          orderId: cartItem.orderId,
          message: err && err.message ? err.message : "Could not add to cart.",
        });
        fail(err && err.message ? err.message : String(err));
        return;
      }

      Promise.resolve(result).then(
        function () {
          reply({
            type: "gangsheet:cart-accepted",
            orderId: cartItem.orderId,
            redirectUrl: options.redirectUrl,
          });
          if (options.redirectUrl) global.location.href = options.redirectUrl;
        },
        function (err) {
          reply({
            type: "gangsheet:cart-rejected",
            orderId: cartItem.orderId,
            message: err && err.message ? err.message : "Could not add to cart.",
          });
          fail(err && err.message ? err.message : String(err));
        }
      );
    }

    global.addEventListener("message", onMessage);

    // Open the session on the storefront's server, then load the builder.
    Promise.resolve(options.createSession()).then(
      function (session) {
        if (destroyed) return;
        var id = session.sessionId || (session.session && session.session.id);
        var token = session.token;
        if (!id || !token) {
          fail(
            "createSession() must resolve to { sessionId, token } — got: " +
              JSON.stringify(Object.keys(session || {}))
          );
          return;
        }
        // `origin` tells the builder exactly who to postMessage back to, so it
        // never has to fall back to a wildcard target.
        var src =
          ORIGIN +
          "/builder?session=" +
          encodeURIComponent(id) +
          "&token=" +
          encodeURIComponent(token) +
          "&origin=" +
          encodeURIComponent(global.location.origin);

        // Anything else the host wants on the builder URL. Used to try a
        // feature on one embed without changing it for everyone, e.g.
        // params: { serverRender: "1" }.
        var extra = options.params || {};
        for (var key in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, key)) {
            src +=
              "&" + encodeURIComponent(key) + "=" + encodeURIComponent(extra[key]);
          }
        }

        iframe.src = src;
        container.appendChild(iframe);
      },
      function (err) {
        fail(
          "Could not start a gang sheet session: " +
            (err && err.message ? err.message : String(err))
        );
      }
    );

    return {
      iframe: iframe,
      get sessionId() {
        return sessionId;
      },
      destroy: function () {
        destroyed = true;
        global.removeEventListener("message", onMessage);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      },
    };
  }

  global.GangSheetBuilder = {
    mount: mount,
    origin: ORIGIN,
    protocolVersion: PROTOCOL_VERSION,
  };
})(window);
