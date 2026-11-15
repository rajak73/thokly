// Progressive enhancement only — every page works without JavaScript.
(function () {
  'use strict';
  document.documentElement.classList.add('js');

  // Cart quantities save themselves (debounced) so totals and minimums never go stale.
  document.querySelectorAll('form[data-autosave]').forEach(function (form) {
    var t = null;
    form.addEventListener('change', function () {
      clearTimeout(t);
      t = setTimeout(function () {
        form.requestSubmit ? form.requestSubmit() : form.submit();
      }, 600);
    });
  });

  // Show/hide password.
  document.querySelectorAll('input[type="password"][data-toggle]').forEach(function (input) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-ghost btn-sm pw-toggle';
    btn.textContent = 'Show password';
    btn.setAttribute('aria-controls', input.id);
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide password' : 'Show password';
    });
    input.insertAdjacentElement('afterend', btn);
  });

  // Confirm destructive actions (<form data-confirm="...">) and block accidental double submits.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form.dataset.submitted === '1') {
      e.preventDefault();
      return;
    }
    var msg = form.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) {
      e.preventDefault();
      return;
    }
    if ((form.getAttribute('method') || 'get').toLowerCase() !== 'post') return;
    form.dataset.submitted = '1';
    form.querySelectorAll('button[type="submit"], button:not([type])').forEach(function (b) {
      b.setAttribute('aria-disabled', 'true');
    });
  });
  // Back/forward cache: re-enable forms when the page is shown again.
  window.addEventListener('pageshow', function () {
    document.querySelectorAll('form[data-submitted="1"]').forEach(function (f) {
      f.dataset.submitted = '';
      f.querySelectorAll('[aria-disabled="true"]').forEach(function (b) {
        b.removeAttribute('aria-disabled');
      });
    });
  });

  // Quantity steppers that respect case packs: <div class="qty" data-step="6" data-max="120">
  document.querySelectorAll('.qty').forEach(function (box) {
    var input = box.querySelector('input');
    var step = parseInt(box.getAttribute('data-step') || '1', 10);
    var min = parseInt(input.getAttribute('min') || String(step), 10);
    var max = parseInt(box.getAttribute('data-max') || '999999', 10);
    // Typed values snap to the nearest case-pack multiple.
    input.addEventListener('blur', function () {
      var v = parseInt(input.value || '0', 10) || 0;
      if (v > 0 && v % step) input.value = String(Math.max(min, Math.round(v / step) * step));
    });
    box.querySelectorAll('button[data-delta]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var v = parseInt(input.value || '0', 10) || 0;
        var next = Math.round(v / step) * step + parseInt(btn.getAttribute('data-delta'), 10) * step;
        if (next < min) next = min;
        if (next > max) next = Math.floor(max / step) * step;
        input.value = String(next);
        live('Quantity ' + next);
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
  });

  // Auto-submit selects marked data-autosubmit (sort, filters).
  // Phone photos are often 5–10 MB: shrink big ones to a 1600px JPEG before upload (problem reports, product photos).
  document.querySelectorAll('input[data-shrink-photos]').forEach(function (input) {
    if (!window.DataTransfer || !window.createImageBitmap) return;
    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []).slice(0, 3);
      Promise.all(files.map(function (f) {
        if (!/^image\//.test(f.type) || f.size < 1500000) return Promise.resolve(f);
        return createImageBitmap(f).then(function (img) {
          var scale = Math.min(1, 1600 / Math.max(img.width, img.height));
          var c = document.createElement('canvas');
          c.width = Math.round(img.width * scale);
          c.height = Math.round(img.height * scale);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          return new Promise(function (done) {
            c.toBlob(function (b) { done(b ? new File([b], f.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : f); }, 'image/jpeg', 0.82);
          });
        }).catch(function () { return f; });
      })).then(function (out) {
        var dt = new DataTransfer();
        out.forEach(function (f) { dt.items.add(f); });
        input.files = dt.files;
      });
    });
  });

  // A link to #section opens that section when it is a collapsed <details> (e.g. "Report a problem").
  if (location.hash) {
    var target = document.getElementById(location.hash.slice(1));
    if (target && target.tagName === 'DETAILS') target.open = true;
  }

  // Phone tables (.stack-sm) show each cell as "Heading: value"; label cells that the page did not label itself.
  document.querySelectorAll('table.stack-sm').forEach(function (t) {
    var heads = [];
    t.querySelectorAll('thead th').forEach(function (th) {
      for (var k = 0; k < (th.colSpan || 1); k++) heads.push(th.textContent.trim());
    });
    t.querySelectorAll('tbody tr').forEach(function (tr) {
      var col = 0;
      Array.prototype.forEach.call(tr.children, function (td) {
        if (col > 0 && !td.hasAttribute('data-label') && heads[col] && !td.querySelector('form')) td.setAttribute('data-label', heads[col]);
        col += td.colSpan || 1;
      });
    });
  });

  document.querySelectorAll('[data-autosubmit]').forEach(function (el) {
    el.addEventListener('change', function () {
      if (el.form) el.form.submit();
    });
  });

  // Filters: collapsed on phones (unless active), always open on wider screens, including after rotation.
  var panel = document.querySelector('.filters-panel');
  if (panel) {
    var mq = window.matchMedia('(max-width: 760px)');
    var sync = function () {
      if (!mq.matches) panel.setAttribute('open', '');
    };
    if (mq.matches && panel.getAttribute('data-active') !== '1') panel.removeAttribute('open');
    (mq.addEventListener ? mq.addEventListener('change', sync) : mq.addListener(sync));
  }

  // Menus (details/summary) close on Escape, outside click, or when focus leaves them.
  document.querySelectorAll('details.menu').forEach(function (menu) {
    menu.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && menu.open) {
        menu.open = false;
        menu.querySelector('summary').focus();
      }
    });
    menu.addEventListener('focusout', function (e) {
      if (menu.open && !menu.contains(e.relatedTarget)) menu.open = false;
    });
  });
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.menu[open]').forEach(function (menu) {
      if (!menu.contains(e.target)) menu.open = false;
    });
  });

  // Tie every field hint to its input (aria-describedby).
  document.querySelectorAll('.field').forEach(function (field, i) {
    var hint = field.querySelector('.hint');
    var control = field.querySelector('input, select, textarea');
    if (!hint || !control) return;
    if (!hint.id) hint.id = 'hint-' + i;
    var cur = control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby', cur ? cur + ' ' + hint.id : hint.id);
  });

  // Horizontally scrollable tables can be scrolled with the keyboard.
  document.querySelectorAll('.table-wrap').forEach(function (w) {
    if (w.scrollWidth > w.clientWidth + 2) {
      w.setAttribute('tabindex', '0');
      w.setAttribute('role', 'region');
      if (!w.getAttribute('aria-label')) w.setAttribute('aria-label', 'Scrollable table');
    }
  });

  // Errors: move focus to the first error message so it is announced.
  var err = document.querySelector('.flash-error');
  if (err) {
    err.setAttribute('tabindex', '-1');
    err.setAttribute('role', 'alert');
    err.focus();
  }

  // One polite live region for small status updates.
  var region = document.createElement('div');
  region.className = 'sr-only';
  region.setAttribute('aria-live', 'polite');
  document.body.appendChild(region);
  function live(text) {
    region.textContent = '';
    setTimeout(function () {
      region.textContent = text;
    }, 50);
  }

  // Copy-to-clipboard buttons: <button data-copy="#id">
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = document.querySelector(btn.getAttribute('data-copy'));
      if (!target) return;
      var text = target.value || target.textContent;
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function () {
          var old = btn.textContent;
          btn.textContent = 'Copied ✓';
          live('Link copied');
          setTimeout(function () {
            btn.textContent = old;
          }, 1600);
        });
      } else if (target.select) {
        target.select();
      }
    });
  });

  // Print buttons.
  document.querySelectorAll('[data-print]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      window.print();
    });
  });

  // Live margin preview on the brand product form.
  var pf = document.querySelector('form[data-margin-preview]');
  if (pf) {
    var out = pf.querySelector('[data-margin-out]');
    var calc = function () {
      var ws = parseFloat((pf.wholesale.value || '').replace(/,/g, ''));
      var mrp = parseFloat((pf.mrp.value || '').replace(/,/g, ''));
      var gst = parseFloat(pf.gst_rate.value || '0');
      if (!(ws > 0) || !(mrp > 0)) {
        out.textContent = 'Enter wholesale price and MRP to see the retailer margin.';
        out.className = 'hint';
        return;
      }
      var landed = ws * (1 + gst / 100);
      var m = ((mrp - landed) / mrp) * 100;
      out.textContent =
        'Retailer pays ₹' + landed.toFixed(2) + ' incl. GST and earns ' + m.toFixed(1) + '% margin at MRP.' + (m < 25 ? ' Shops usually look for 35%+ margin.' : '');
      out.className = m <= 0 ? 'hint notice bad' : m < 25 ? 'hint notice' : 'hint notice info';
    };
    ['input', 'change'].forEach(function (ev) {
      pf.addEventListener(ev, calc);
    });
    calc();
  }
})();
