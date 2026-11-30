// Light and dark theme of the settings UI. index.html loads this file without defer
// in <head>, so <html> has data-theme before the first paint and the page does not flash.
// The pure helper is also loaded by node in web_test.go. The DOM part only runs in a browser.
"use strict";

(function (root) {
  var THEMES = ["light", "dark"];
  var THEME_KEY = "gmrg.theme";
  var SWAP_MS = 700;

  // pickTheme returns the saved choice when it is a known theme, and dark otherwise.
  // The operating system setting does not count.
  function pickTheme(saved) {
    if (THEMES.indexOf(saved) >= 0) return saved;
    return "dark";
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { pickTheme: pickTheme };
  if (typeof document === "undefined") return;

  // ---- browser part ----

  var html = document.documentElement;
  var chosen = null;
  var swapTimer = null;

  try { chosen = root.localStorage.getItem(THEME_KEY); } catch (e) { /* storage may be blocked */ }
  if (THEMES.indexOf(chosen) < 0) chosen = null;

  function current() { return html.getAttribute("data-theme") === "dark" ? "dark" : "light"; }

  function syncSwitch() {
    var b = document.getElementById("theme-toggle");
    if (b) b.setAttribute("aria-checked", String(current() === "dark"));
  }

  function apply(name) {
    html.setAttribute("data-theme", name);
    syncSwitch();
  }

  // swap is apply with the colors moving. The class is only on while the change is drawn.
  function swap(name) {
    if (name === current()) return;
    html.classList.add("theme-swapping");
    apply(name);
    clearTimeout(swapTimer);
    swapTimer = setTimeout(function () { html.classList.remove("theme-swapping"); }, SWAP_MS);
  }

  apply(pickTheme(chosen));

  function bind() {
    syncSwitch();
    var b = document.getElementById("theme-toggle");
    if (!b) return;
    b.addEventListener("click", function () {
      chosen = current() === "dark" ? "light" : "dark";
      swap(chosen);
      try { root.localStorage.setItem(THEME_KEY, chosen); } catch (e) { /* storage may be blocked */ }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind);
  } else {
    bind();
  }
})(typeof window !== "undefined" ? window : globalThis);
