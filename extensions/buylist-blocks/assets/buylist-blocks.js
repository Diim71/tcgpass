// Fills the hot list and featured sets blocks from the buylist (app proxy).
(function () {
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function money(v) {
    return v == null ? "" : Number(v).toFixed(2) + " $";
  }
  function load(el) {
    var base = (el.getAttribute("data-base") || "/apps/buylist").replace(/\/$/, "");
    var kind = el.getAttribute("data-kind");
    var limit = Number(el.getAttribute("data-limit") || 12);
    fetch(base + "/api/" + kind, { headers: { Accept: "application/json" } })
      .then(function (r) {
        return r.ok ? r.json() : { items: [] };
      })
      .then(function (data) {
        var items = (data.items || []).slice(0, limit);
        if (!items.length) {
          el.closest(".tcgpb").style.display = "none";
          return;
        }
        if (kind === "hotlist") {
          el.innerHTML = items
            .map(function (c) {
              return (
                '<a class="tcgpb-card" href="' + esc(c.url) + '">' +
                (c.image ? '<img loading="lazy" src="' + esc(c.image) + '" alt="' + esc(c.name) + '">' : "") +
                '<span class="tcgpb-hot">HOT</span><strong>' + esc(c.name) + "</strong>" +
                '<span class="tcgpb-muted">' + esc(c.set) + (c.number ? " · " + esc(c.number) : "") + "</span>" +
                "<span>" + money(c.cash) + " " + esc(el.getAttribute("data-cash")) + " · " + money(c.credit) + " " + esc(el.getAttribute("data-credit")) + "</span></a>"
              );
            })
            .join("");
        } else {
          el.innerHTML = items
            .map(function (s) {
              return '<a class="tcgpb-set" href="' + esc(s.url) + '"><strong>' + esc(s.name) + '</strong><div class="tcgpb-muted">' + esc(s.game) + (s.code ? " · " + esc(s.code) : "") + "</div></a>";
            })
            .join("");
        }
      })
      .catch(function () {
        el.closest(".tcgpb").style.display = "none";
      });
  }
  function init() {
    document.querySelectorAll("[data-tcgpb]").forEach(function (el) {
      if (!el.dataset.loaded) {
        el.dataset.loaded = "1";
        load(el);
      }
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
  document.addEventListener("shopify:section:load", init);
})();
