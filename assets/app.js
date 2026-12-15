/* QR Maker - app logic.
   Flow: read the form -> build the QR text (payload) -> let the
   qr-code-styling library draw the code -> we add the optional frame
   and label ourselves -> show it on the preview canvas.
   Downloads use the exact same drawing code, so what you see is what
   you get. */

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const PREVIEW_SIZE = 600; // drawn at 600px, shown smaller, so it looks sharp on phones

  let currentType = 'url';
  let logoDataUrl = null;
  let renderTimer = null;
  let renderToken = 0; // stops an older, slower render from overwriting a newer one

  /* ---------- 1. Payload builders (what the QR actually contains) ---------- */

  // Read a content field by its data-field name.
  function field(name) {
    const el = document.querySelector('[data-field="' + name + '"]');
    if (!el) return '';
    return el.type === 'checkbox' ? el.checked : el.value.trim();
  }

  // WiFi and vCard formats use \ ; , : " as separators, so those must be escaped.
  function escapeSpecial(value) {
    return String(value).replace(/([\\;,:"])/g, '\\$1');
  }

  // Keep the leading + and digits only. wa.me wants digits only.
  function cleanPhone(value) {
    return value.replace(/[^\d+]/g, '');
  }

  const builders = {
    url() {
      const url = field('url');
      // People often type "example.com". Without a scheme some scanners
      // show it as plain text instead of opening the browser.
      if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url) && url.includes('.')) {
        return 'https://' + url;
      }
      return url;
    },
    text() {
      return field('text');
    },
    wifi() {
      const ssid = field('ssid');
      if (!ssid) return '';
      const enc = field('wifiEnc');
      let out = 'WIFI:T:' + enc + ';S:' + escapeSpecial(ssid) + ';';
      if (enc !== 'nopass') out += 'P:' + escapeSpecial(field('wifiPass')) + ';';
      if (field('wifiHidden')) out += 'H:true;';
      return out + ';';
    },
    vcard() {
      const first = field('vFirst');
      const last = field('vLast');
      if (!first && !last && !field('vOrg')) return '';
      const lines = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'N:' + escapeSpecial(last) + ';' + escapeSpecial(first) + ';;;',
        'FN:' + escapeSpecial([first, last].filter(Boolean).join(' ') || field('vOrg')),
      ];
      if (field('vOrg')) lines.push('ORG:' + escapeSpecial(field('vOrg')));
      if (field('vTitle')) lines.push('TITLE:' + escapeSpecial(field('vTitle')));
      if (field('vPhone')) lines.push('TEL;TYPE=CELL:' + cleanPhone(field('vPhone')));
      if (field('vEmail')) lines.push('EMAIL:' + field('vEmail'));
      if (field('vUrl')) lines.push('URL:' + field('vUrl'));
      if (field('vAddr')) lines.push('ADR:;;' + escapeSpecial(field('vAddr')) + ';;;;');
      lines.push('END:VCARD');
      return lines.join('\n');
    },
    email() {
      const to = field('emTo');
      if (!to) return '';
      const params = [];
      if (field('emSubject')) params.push('subject=' + encodeURIComponent(field('emSubject')));
      if (field('emBody')) params.push('body=' + encodeURIComponent(field('emBody')));
      return 'mailto:' + to + (params.length ? '?' + params.join('&') : '');
    },
    sms() {
      const to = cleanPhone(field('smsTo'));
      if (!to) return '';
      return 'SMSTO:' + to + ':' + field('smsBody');
    },
    whatsapp() {
      const to = cleanPhone(field('waTo')).replace(/\+/g, '');
      if (!to) return '';
      const msg = field('waBody');
      return 'https://wa.me/' + to + (msg ? '?text=' + encodeURIComponent(msg) : '');
    },
    phone() {
      const to = cleanPhone(field('telTo'));
      return to ? 'tel:' + to : '';
    },
    geo() {
      const lat = parseFloat(field('lat'));
      const lng = parseFloat(field('lng'));
      if (isNaN(lat) || isNaN(lng)) return '';
      return 'geo:' + lat + ',' + lng;
    },
  };

  /* ---------- 2. Style options for the library ---------- */

  function readStyle() {
    return {
      dotType: $('dotType').value,
      dotColor: $('dotColor').value,
      useGradient: $('useGradient').checked,
      dotColor2: $('dotColor2').value,
      gradientType: $('gradientType').value,
      cornerType: $('cornerType').value,
      cornerColor: $('cornerColor').value,
      cornerDotType: $('cornerDotType').value,
      cornerDotColor: $('cornerDotColor').value,
      bgColor: $('bgColor').value,
      logoSize: parseInt($('logoSize').value, 10) / 100,
      logoHideDots: $('logoHideDots').checked,
      ecLevel: $('ecLevel').value,
      frameStyle: $('frameStyle').value,
      frameColor: $('frameColor').value,
      frameLabel: $('frameLabel').value.trim(),
      labelColor: $('labelColor').value,
    };
  }

  // Build a qr-code-styling instance. type is 'canvas' (for PNG/JPG) or 'svg'.
  function makeQr(data, s, size, type) {
    const dotsOptions = { type: s.dotType, color: s.dotColor };
    if (s.useGradient) {
      dotsOptions.gradient = {
        type: s.gradientType,
        rotation: Math.PI / 4,
        colorStops: [
          { offset: 0, color: s.dotColor },
          { offset: 1, color: s.dotColor2 },
        ],
      };
    }

    return new QRCodeStyling({
      width: size,
      height: size,
      type: type,
      data: data,
      margin: Math.round(size * 0.04), // quiet zone; scanners need empty space around the code
      image: logoDataUrl || undefined,
      // A logo covers modules, so force the strongest error correction.
      qrOptions: { errorCorrectionLevel: logoDataUrl ? 'H' : s.ecLevel },
      dotsOptions: dotsOptions,
      backgroundOptions: { color: s.bgColor },
      cornersSquareOptions: { type: s.cornerType, color: s.cornerColor },
      cornersDotOptions: { type: s.cornerDotType, color: s.cornerDotColor },
      imageOptions: {
        crossOrigin: 'anonymous',
        margin: Math.round(size * 0.01),
        imageSize: s.logoSize,
        hideBackgroundDots: s.logoHideDots,
      },
    });
  }

  /* ---------- 3. Frame geometry (shared by canvas and SVG output) ---------- */

  // Returns where the QR sits and how big the whole image is.
  function frameLayout(s, size) {
    if (s.frameStyle === 'none') {
      return { width: size, height: size, qrX: 0, qrY: 0, pad: 0, labelH: 0 };
    }
    const pad = Math.round(size * 0.06);
    const labelH = s.frameLabel ? Math.round(size * 0.17) : 0;
    return {
      width: size + pad * 2,
      height: size + pad * 2 + labelH,
      qrX: pad,
      qrY: pad,
      pad: pad,
      labelH: labelH,
    };
  }

  function labelFontSize(L) {
    return Math.round(L.labelH * 0.48);
  }

  /* ---------- 4. Canvas output (preview, PNG, JPG) ---------- */

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not draw the QR code.')); };
      img.src = url;
    });
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  async function drawToCanvas(canvas, data, s, size) {
    const qr = makeQr(data, s, size, 'canvas');
    const blob = await qr.getRawData('png');
    const img = await loadImage(blob);
    const L = frameLayout(s, size);

    canvas.width = L.width;
    canvas.height = L.height;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, L.width, L.height);

    if (s.frameStyle !== 'none') {
      const radius = Math.round(size * 0.05);
      if (s.frameStyle === 'solid') {
        ctx.fillStyle = s.frameColor;
        roundRect(ctx, 0, 0, L.width, L.height, radius);
        ctx.fill();
      } else {
        // Outline: background fill, then a border inside the edge.
        const border = Math.max(2, Math.round(L.pad * 0.35));
        ctx.fillStyle = s.bgColor;
        roundRect(ctx, 0, 0, L.width, L.height, radius);
        ctx.fill();
        ctx.lineWidth = border;
        ctx.strokeStyle = s.frameColor;
        roundRect(ctx, border / 2, border / 2, L.width - border, L.height - border, radius - border / 2);
        ctx.stroke();
      }

      if (s.frameLabel) {
        let fontSize = labelFontSize(L);
        ctx.font = '700 ' + fontSize + 'px system-ui, "Segoe UI", Roboto, sans-serif';
        // Shrink long labels until they fit inside the frame.
        while (ctx.measureText(s.frameLabel).width > L.width * 0.86 && fontSize > 8) {
          fontSize -= 2;
          ctx.font = '700 ' + fontSize + 'px system-ui, "Segoe UI", Roboto, sans-serif';
        }
        ctx.fillStyle = s.frameStyle === 'solid' ? s.labelColor : s.frameColor;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(s.frameLabel, L.width / 2, L.qrY + size + L.pad * 0.4 + L.labelH / 2);
      }
    }

    ctx.drawImage(img, L.qrX, L.qrY, size, size);
  }

  /* ---------- 5. SVG output ---------- */

  function escapeXml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function buildSvg(data, s, size) {
    const qr = makeQr(data, s, size, 'svg');
    const blob = await qr.getRawData('svg');
    let inner = await blob.text();
    inner = inner.replace(/<\?xml[^>]*\?>\s*/, '');

    const L = frameLayout(s, size);
    if (s.frameStyle === 'none') return inner;

    // Nest the library's <svg> inside our own so the frame is real vector too.
    inner = inner.replace('<svg ', '<svg x="' + L.qrX + '" y="' + L.qrY + '" ');
    const radius = Math.round(size * 0.05);
    let frame = '';
    if (s.frameStyle === 'solid') {
      frame = '<rect width="' + L.width + '" height="' + L.height + '" rx="' + radius + '" fill="' + s.frameColor + '"/>';
    } else {
      const border = Math.max(2, Math.round(L.pad * 0.35));
      frame = '<rect width="' + L.width + '" height="' + L.height + '" rx="' + radius + '" fill="' + s.bgColor + '"/>' +
        '<rect x="' + border / 2 + '" y="' + border / 2 + '" width="' + (L.width - border) + '" height="' + (L.height - border) +
        '" rx="' + (radius - border / 2) + '" fill="none" stroke="' + s.frameColor + '" stroke-width="' + border + '"/>';
    }

    let label = '';
    if (s.frameLabel) {
      const color = s.frameStyle === 'solid' ? s.labelColor : s.frameColor;
      // textLength keeps long labels inside the frame, same as the canvas shrink.
      const approxWidth = s.frameLabel.length * labelFontSize(L) * 0.62;
      const fit = approxWidth > L.width * 0.86 ? ' textLength="' + Math.round(L.width * 0.86) + '" lengthAdjust="spacingAndGlyphs"' : '';
      label = '<text x="' + L.width / 2 + '" y="' + (L.qrY + size + L.pad * 0.4 + L.labelH / 2) +
        '" text-anchor="middle" dominant-baseline="central" font-family="system-ui, Segoe UI, Roboto, Arial, sans-serif" font-weight="700" font-size="' +
        labelFontSize(L) + '" fill="' + color + '"' + fit + '>' + escapeXml(s.frameLabel) + '</text>';
    }

    return '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="' + L.width + '" height="' + L.height +
      '" viewBox="0 0 ' + L.width + ' ' + L.height + '">' + frame + label + inner + '</svg>';
  }

  /* ---------- 6. Preview and downloads ---------- */

  function setStatus(message, isError) {
    const el = $('status');
    el.textContent = message;
    el.classList.toggle('error', !!isError);
  }

  function setDownloadsEnabled(enabled) {
    document.querySelectorAll('[data-download]').forEach((b) => { b.disabled = !enabled; });
  }

  // The library throws a plain string (not an Error) like
  // "code length overflow. (28020>13328)" when the text is too long.
  function friendlyError(err) {
    const text = String((err && err.message) || err || '');
    if (/overflow/i.test(text)) {
      return 'Too much content for one QR code. Shorten it or lower the error correction.';
    }
    return text || 'Something went wrong while drawing the code.';
  }

  // Scanners need dark dots on a light background with strong contrast.
  // WCAG contrast ratio is a good, simple measure for this.
  function luminance(hex) {
    const rgb = [1, 3, 5].map((i) => parseInt(hex.substr(i, 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  }

  function contrast(a, b) {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  // Returns a warning string, or '' when the colors look safe.
  function colorWarning(s) {
    const dotColors = [s.dotColor, s.cornerColor, s.cornerDotColor];
    if (s.useGradient) dotColors.push(s.dotColor2);
    if (luminance(s.bgColor) < 0.4) {
      return ' Warning: many phones cannot read light dots on a dark background. Use a light background.';
    }
    const weakest = Math.min.apply(null, dotColors.map((c) => contrast(c, s.bgColor)));
    if (weakest < 3.5) {
      return ' Warning: low contrast between the dots and the background. It may not scan. Use darker dots.';
    }
    return '';
  }

  async function renderPreview() {
    const token = ++renderToken;
    const data = builders[currentType]();
    const canvas = $('previewCanvas');

    if (!data) {
      canvas.width = canvas.height = 0;
      setStatus('Fill in the content above to create your QR code.');
      setDownloadsEnabled(false);
      return;
    }

    try {
      const s = readStyle();
      const tmp = document.createElement('canvas');
      await drawToCanvas(tmp, data, s, PREVIEW_SIZE);
      if (token !== renderToken) return; // a newer render already started
      canvas.width = tmp.width;
      canvas.height = tmp.height;
      canvas.getContext('2d').drawImage(tmp, 0, 0);
      const warning = colorWarning(s);
      setStatus(data.length + ' characters encoded' + (logoDataUrl ? ' with logo (high error correction).' : '.') + warning, !!warning);
      setDownloadsEnabled(true);
    } catch (err) {
      if (token !== renderToken) return;
      setStatus(friendlyError(err), true);
      setDownloadsEnabled(false);
    }
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderPreview, 120);
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function download(format) {
    const data = builders[currentType]();
    if (!data) return;
    const s = readStyle();
    const size = parseInt($('exportSize').value, 10);
    setStatus('Preparing download...');

    try {
      if (format === 'svg') {
        const svg = await buildSvg(data, s, size);
        saveBlob(new Blob([svg], { type: 'image/svg+xml' }), 'qr-code.svg');
      } else {
        const canvas = document.createElement('canvas');
        await drawToCanvas(canvas, data, s, size);
        if (format === 'jpeg') {
          // JPG has no transparency, so paint the frame corners with the background color.
          const flat = document.createElement('canvas');
          flat.width = canvas.width;
          flat.height = canvas.height;
          const ctx = flat.getContext('2d');
          ctx.fillStyle = s.bgColor;
          ctx.fillRect(0, 0, flat.width, flat.height);
          ctx.drawImage(canvas, 0, 0);
          flat.toBlob((b) => saveBlob(b, 'qr-code.jpg'), 'image/jpeg', 0.95);
        } else {
          canvas.toBlob((b) => saveBlob(b, 'qr-code.png'), 'image/png');
        }
      }
      setStatus('Downloaded. Test it with your phone camera before printing.');
    } catch (err) {
      setStatus(friendlyError(err), true);
    }
  }

  /* ---------- 7. Presets ---------- */

  const presets = {
    classic: { dotType: 'square', dotColor: '#111827', useGradient: false, cornerType: 'square', cornerColor: '#111827', cornerDotType: 'square', cornerDotColor: '#111827', bgColor: '#ffffff' },
    rounded: { dotType: 'rounded', dotColor: '#1f2a44', useGradient: false, cornerType: 'extra-rounded', cornerColor: '#1f2a44', cornerDotType: 'dot', cornerDotColor: '#8a6420', bgColor: '#ffffff' },
    dots: { dotType: 'dots', dotColor: '#0f766e', useGradient: false, cornerType: 'dot', cornerColor: '#0f766e', cornerDotType: 'dot', cornerDotColor: '#0f766e', bgColor: '#ffffff' },
    ocean: { dotType: 'classy-rounded', dotColor: '#1d4ed8', useGradient: true, dotColor2: '#0e7490', gradientType: 'linear', cornerType: 'extra-rounded', cornerColor: '#1d4ed8', cornerDotType: 'dot', cornerDotColor: '#0e7490', bgColor: '#ffffff' },
    sunset: { dotType: 'extra-rounded', dotColor: '#be123c', useGradient: true, dotColor2: '#c2410c', gradientType: 'radial', cornerType: 'extra-rounded', cornerColor: '#be123c', cornerDotType: 'dot', cornerDotColor: '#c2410c', bgColor: '#fffaf5' },
  };

  function applyPreset(name) {
    const p = presets[name];
    Object.keys(p).forEach((key) => {
      const el = $(key);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = p[key];
      else el.value = p[key];
    });
    $('gradientRow').hidden = !$('useGradient').checked;
    scheduleRender();
  }

  /* ---------- 8. Wiring ---------- */

  $('typeTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-type]');
    if (!btn) return;
    currentType = btn.dataset.type;
    document.querySelectorAll('#typeTabs button').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === currentType));
    scheduleRender();
  });

  $('presets').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-preset]');
    if (btn) applyPreset(btn.dataset.preset);
  });

  $('useGradient').addEventListener('change', () => {
    $('gradientRow').hidden = !$('useGradient').checked;
  });

  $('logoSize').addEventListener('input', () => {
    $('logoSizeOut').textContent = $('logoSize').value + '%';
  });

  $('logoFile').addEventListener('change', () => {
    const file = $('logoFile').files[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setStatus('Logo is too big. Use an image under 2 MB.', true);
      $('logoFile').value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      logoDataUrl = reader.result;
      $('logoClear').hidden = false;
      scheduleRender();
    };
    reader.readAsDataURL(file);
  });

  $('logoClear').addEventListener('click', () => {
    logoDataUrl = null;
    $('logoFile').value = '';
    $('logoClear').hidden = true;
    scheduleRender();
  });

  // Any change in the settings column redraws the preview.
  document.querySelector('.controls').addEventListener('input', scheduleRender);
  document.querySelector('.controls').addEventListener('change', scheduleRender);
  $('ecLevel').addEventListener('change', scheduleRender);

  document.querySelectorAll('[data-download]').forEach((btn) => {
    btn.addEventListener('click', () => download(btn.dataset.download));
  });

  renderPreview();
})();
