// Password screen shared by the wngjs3.github.io robot-data sites. Unlocking one unlocks all (same origin).
// Only a salted PBKDF2 hash is stored here. This keeps casual visitors out; it is not real access control.
(function () {
  var SALT = 'dd8bf26ed701697b7ca30c54e274a704';
  var HASH = 'e93916c9948aacfd646942d7b6c3c8b76970faa77ab753f22aac0d9f28273fcc';
  var KEY = 'site_unlock';
  try { if (localStorage.getItem(KEY) === HASH) return; } catch (e) { /* private mode: ask */ }

  var root = document.documentElement;
  root.classList.add('site-locked');
  var css = document.createElement('style');
  css.textContent =
    'html.site-locked body{visibility:hidden}' +
    '#site-gate{visibility:visible;position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;' +
    'background:#111214;color:#e8e8ea;font:15px/1.4 system-ui,-apple-system,sans-serif}' +
    '#site-gate form{display:grid;gap:12px;width:min(320px,86vw)}' +
    '#site-gate h1{font-size:20px;margin:0 0 4px}' +
    '#site-gate input{font:inherit;padding:10px 12px;border-radius:10px;border:1px solid #3a3b40;background:#1c1d21;color:inherit}' +
    '#site-gate button{font:inherit;font-weight:600;padding:10px;border:0;border-radius:10px;background:#5b7cfa;color:#fff;cursor:pointer}' +
    '#site-gate p{margin:0;min-height:1.4em;color:#ff8a8a;font-size:13px}';
  document.head.appendChild(css);

  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, '0'); }).join(''); }
  function derive(pw) {
    var enc = new TextEncoder();
    var salt = new Uint8Array(SALT.match(/../g).map(function (h) { return parseInt(h, 16); }));
    return crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits'])
      .then(function (k) { return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: 300000 }, k, 256); })
      .then(hex);
  }

  function show() {
    var box = document.createElement('div');
    box.id = 'site-gate';
    box.innerHTML = '<form><h1>Password</h1><input type="password" autocomplete="current-password" autofocus aria-label="Password"><button>Enter</button><p></p></form>';
    root.appendChild(box);
    var form = box.querySelector('form'), input = box.querySelector('input'), err = box.querySelector('p');
    input.focus();
    form.onsubmit = function (e) {
      e.preventDefault();
      err.textContent = '';
      derive(input.value).then(function (h) {
        if (h !== HASH) { err.textContent = 'Wrong password'; input.select(); return; }
        try { localStorage.setItem(KEY, HASH); } catch (x) { /* unlock for this visit only */ }
        box.remove();
        root.classList.remove('site-locked');
      });
    };
  }
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', show) : show();
})();
