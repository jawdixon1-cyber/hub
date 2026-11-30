/* Hey Jude's website quote form (replaces Jobber's slow embedded form).
 * On heyjudeslawncare.com/quote:  <div id="hj-qf"></div><script src="https://hub.heyjudeslawncare.com/quote-form.js" defer></script>
 * Submits to the Hub → Jobber client + request (photos attached), Quo contact, push to Jude's phone.
 * Optional URL params on the page: ?service=Leaf%20cleanup  ?plan=Complete
 */
(function () {
  var mount = document.getElementById('hj-qf');
  if (!mount) return;
  var me = document.currentScript || document.querySelector('script[src*="quote-form.js"]');
  var API = (me && me.src ? new URL(me.src).origin : 'https://hub.heyjudeslawncare.com') + '/api/app-state?key=quote-form';
  // [choice, follow-up question shown after picking it]
  var HEARD = [['Google search', 'What did you search? (optional)'], ['Google Maps', ''], ['Facebook or Instagram ad', 'Which ad or offer? (optional)'], ['Facebook or Instagram post', 'Whose post or which group? (optional)'],
    ['Nextdoor', ''], ['AI (ChatGPT, Gemini, etc.)', 'Which one? (optional)'], ['Friend or neighbor', 'Who referred you? (optional)'], ['Saw our crew or truck', 'Where? (optional)'],
    ['Yard sign or door hanger', ''], ['Already a client', ''], ['Other', 'Where did you hear about us?']];
  var SERVICES = ['Lawn mowing', 'Leaf cleanup', 'Bush trimming', 'Christmas lights', 'Landscaping', 'Other'];
  var q = new URLSearchParams(location.search);
  var preService = q.get('service') || (q.get('plan') ? 'Lawn mowing' : '');
  var plan = q.get('plan') || '';

  var F = '-apple-system,BlinkMacSystemFont,Inter,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
  // Sized to match Jobber's request form (their look), but our own fast form. !important beats the site theme.
  var css = '#hj-qf .hjqf,#hj-qf .hjqf *,#hj-qf .hjqf input::placeholder{font-family:' + F + '!important;letter-spacing:0!important;box-sizing:border-box}' +
    '.hjqf{color:#1f2a37;font-size:15px;line-height:1.45;padding:28px clamp(18px,5vw,56px) 24px}' +
    '.hjqf .step h2{font-size:17px!important;line-height:1.3!important;font-weight:700!important;margin:0 0 10px!important;color:#1f2a37!important;text-align:left!important}' +
    '.hjqf p,.hjqf label{text-align:left!important}.hjqf .sub{color:#4a5361;margin:-4px 0 14px;font-size:14px}' +
    '.hjqf .bar{display:flex;gap:8px;margin:0 auto 30px;max-width:340px}.hjqf .bar i{flex:1;height:6px;border-radius:9px;background:#dcdcd7}.hjqf .bar i.on{background:#B4F23C}' +
    '.hjqf .row{display:grid;grid-template-columns:1fr 1fr;gap:10px}.hjqf .row3{display:grid;grid-template-columns:2fr 1fr;gap:10px}' +
    '.hjqf .step>input,.hjqf .step>.row,.hjqf .step>.row3,.hjqf .step>.ac{margin-top:12px}.hjqf .step>.row:first-of-type{margin-top:0}' +
    '.hjqf input,.hjqf select{width:100%;height:52px;border:1px solid #dcdfe4!important;border-radius:8px!important;padding:0 16px!important;font-size:15px!important;color:#1f2a37;background:#fff!important;outline:none;box-shadow:none!important}' +
    '.hjqf textarea{width:100%;border:1px solid #dcdfe4!important;border-radius:8px!important;padding:14px 16px!important;font-size:15px!important;color:#1f2a37;background:#fff!important;outline:none;resize:vertical;min-height:110px}.hjqf textarea:focus{border-color:#1f2a37!important}' +
    '.hjqf input::placeholder,.hjqf textarea::placeholder{color:#5b6573;opacity:1}.hjqf input:focus,.hjqf select:focus{border-color:#1f2a37!important}' +
    '.hjqf .lbl{margin:20px 0 8px!important;font-size:15px!important;font-weight:400!important;color:#4a5361!important}.hjqf .req{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:6px;background:#eef0f2;color:#3c4652;font-size:11px;font-weight:500}' +
    '.hjqf .consent{color:#3c4652!important;font-size:10px!important;line-height:1.3!important;margin:6px 0 8px!important}.hjqf .consent a{color:#8fd400!important;text-decoration:none}' +
    '.hjqf label.check{display:flex!important;background:transparent!important;border:0!important;padding:0!important;width:100%!important;max-width:none!important;height:auto!important;gap:8px;align-items:flex-start;font-weight:400!important;font-size:10.5px!important;line-height:1.3!important;color:#3c4652;margin:8px 0!important;cursor:pointer}' +
    '.hjqf label.check input{-webkit-appearance:none!important;appearance:none!important;width:16px!important;min-width:16px;height:16px!important;padding:0!important;flex:0 0 16px;margin:0!important;border:1.5px solid #c9ced6!important;border-radius:5px!important;background:#fff!important;cursor:pointer;position:relative}' +
    '.hjqf label.check input:checked{background:#B4F23C!important;border-color:#B4F23C!important}.hjqf label.check input:checked:after{content:"";position:absolute;left:4.5px;top:1px;width:4px;height:8px;border:solid #12301a;border-width:0 2px 2px 0;transform:rotate(45deg)}' +
    '.hjqf label.check span{flex:1;min-width:0}' +
    '.hjqf .chips{display:flex;flex-wrap:wrap;gap:8px}.hjqf .chip{border:1px solid #dcdfe4;border-radius:8px;padding:12px 14px;font-size:15px;cursor:pointer;background:#fff;color:#1f2a37;user-select:none}.hjqf .chip.on{background:#B4F23C;border-color:#B4F23C;font-weight:600}' +
    '.hjqf .drop{border:1px dashed #c9ced6;border-radius:8px;padding:16px;text-align:center;cursor:pointer;color:#4a5361;font-size:14px;background:#fff}.hjqf .drop.over{border-color:#8fd400;background:#f6fde8}' +
    '.hjqf .thumbs{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.hjqf .thumbs div{position:relative}.hjqf .thumbs img{width:72px;height:72px;object-fit:cover;border-radius:8px;display:block}' +
    '.hjqf .thumbs b{position:absolute;top:-6px;right:-6px;width:22px;height:22px;border-radius:50%;background:#1f2a37;color:#fff;font-size:13px;line-height:22px;text-align:center;cursor:pointer}' +
    '.hjqf .ac{position:relative}.hjqf .sug{position:absolute;left:0;right:0;top:100%;z-index:20;margin-top:4px;background:#fff;border:1px solid #dcdfe4;border-radius:8px;box-shadow:0 12px 30px rgba(15,34,54,.15);overflow:hidden}' +
    '.hjqf .sug div{padding:11px 14px;cursor:pointer;font-size:15px;border-top:1px solid #eef1f5}.hjqf .sug div:first-child{border-top:0}.hjqf .sug div:hover{background:#f6fde8}.hjqf .sug small{display:block;color:#6b7480;font-size:12.5px}' +
    '.hjqf .nav{display:flex;gap:10px;justify-content:flex-end;margin-top:26px}' +
    '.hjqf .go,.hjqf .back{height:44px;border-radius:8px;font-size:15px!important;font-weight:600!important;padding:0 18px;cursor:pointer}' +
    '.hjqf .go{border:0;background:#C8F25A;color:#1b2a10}.hjqf .go:disabled{opacity:.6;cursor:wait}.hjqf .back{border:1px solid #dcdfe4;background:#fff;color:#1f2a37}' +
    '.hjqf .err{color:#c0262d;font-weight:600;font-size:14px;margin:12px 0 0}.hjqf .hp{position:absolute;left:-9999px}' +
    '.hjqf .done{text-align:center;padding:40px 10px}.hjqf .done .big{font-size:56px}';
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  var picked = {}; if (preService && SERVICES.indexOf(preService) >= 0) picked[preService] = 1;
  var photos = [];
  mount.innerHTML = '<form class="hjqf" novalidate>' +
    '<div class="bar"><i></i><i></i><i></i><i></i></div>' +
    // Step 1: contact (laid out like Jobber's)
    '<div class="step" data-n="0"><h2>Contact information</h2>' +
    '<div class="row"><input name="first" autocomplete="given-name" placeholder="First name" required><input name="last" autocomplete="family-name" placeholder="Last name" required></div>' +
    '<input name="company" autocomplete="organization" placeholder="Company name">' +
    '<p class="lbl">Phone <span class="req">Required</span></p><input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(___) ___-____" required>' +
    '<p class="consent">By providing your phone number, you agree to receive Visit Reminders and other transactional text messages (SMS) from Hey Jude’s Lawn Care. You can unsubscribe at anytime by replying STOP. Message and data rates may apply. Message frequency varies. Reply HELP for help or STOP to cancel. View our <a href="https://heyjudeslawncare.com/privacy-policy" target="_blank">privacy policy</a> and <a href="https://heyjudeslawncare.com/terms-of-service" target="_blank">terms of service</a> for more information.</p>' +
    '<label class="check"><input type="checkbox" name="smsMkt"><span>I also agree to receive marketing SMS from Hey Jude’s Lawn Care. Reply STOP MKT to opt out of marketing SMS.</span></label>' +
    '<p class="lbl">Email <span class="req">Required</span></p><input name="email" type="email" autocomplete="email" placeholder="Email" required>' +
    '<label class="check"><input type="checkbox" name="emailMkt" checked><span>I’d like to receive marketing emails from Hey Jude’s Lawn Care. Unsubscribe at any time.</span></label></div>' +
    // Step 2: what they need (typed, so they can ask for anything: retaining walls, sod, etc.)
    '<div class="step" data-n="1" hidden><h2>What do you need done?</h2>' +
    '<textarea name="need" rows="4"></textarea></div>' +
    // Step 3: address
    '<div class="step" data-n="2" hidden><h2>Property address</h2><p class="sub">Where should we come out?</p>' +
    '<div class="ac"><input name="street" autocomplete="off" placeholder="Street address (start typing)" required><div class="sug" hidden></div></div>' +
    '<input name="unit" placeholder="Unit, apt, suite (optional)">' +
    '<div class="row3"><input name="city" autocomplete="address-level2" placeholder="City" value="Rock Hill" required><input name="zip" inputmode="numeric" autocomplete="postal-code" placeholder="ZIP"></div></div>' +
    // Step 4: photos + how they heard
    '<div class="step" data-n="3" hidden><h2>Service details</h2><p class="sub">Photos are optional, but they help us quote faster.</p>' +
    '<div class="drop" tabindex="0">📷 Tap to add photos, or drag them here<input type="file" accept="image/*" multiple hidden></div><div class="thumbs"></div>' +
    '<label>How did you hear about us? <small>(optional)</small></label><select name="heard"><option value="">Choose an option</option>' +
    HEARD.map(function (o) { return '<option>' + o[0] + '</option>'; }).join('') + '</select>' +
    '<input name="heardMore" hidden style="margin-top:8px"></div>' +
    '<input class="hp" name="hp" tabindex="-1" autocomplete="off">' +
    '<p class="err" hidden></p>' +
    '<div class="nav"><button class="back" type="button" hidden>Back</button><button class="go" type="submit">Next</button></div>' +
    '</form>';

  if (preService || plan) mount.querySelector('textarea[name=need]').value = [preService, plan ? plan + ' plan' : ''].filter(Boolean).join(', ');
  var f = mount.querySelector('form'), errEl = f.querySelector('.err'), drop = f.querySelector('.drop'), fileIn = drop.querySelector('input'), thumbs = f.querySelector('.thumbs');

  function shrink(file) { // phone photos → ~1600px JPEG so they upload fast
    return new Promise(function (ok, no) {
      var r = new FileReader(); r.onerror = no;
      r.onload = function () {
        var img = new Image(); img.onerror = no;
        img.onload = function () {
          var k = Math.min(1, 1600 / Math.max(img.width, img.height)), c = document.createElement('canvas');
          c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); ok(c.toDataURL('image/jpeg', 0.82));
        };
        img.src = r.result;
      };
      r.readAsDataURL(file);
    });
  }
  function draw() {
    thumbs.innerHTML = '';
    photos.forEach(function (p, i) { var d = document.createElement('div'); d.innerHTML = '<img src="' + p + '" alt=""><b>×</b>'; d.querySelector('b').onclick = function () { photos.splice(i, 1); draw(); }; thumbs.appendChild(d); });
  }
  function add(files) {
    [].slice.call(files || []).filter(function (x) { return /^image\//.test(x.type); }).slice(0, 4 - photos.length)
      .forEach(function (x) { shrink(x).then(function (src) { if (photos.length < 4) { photos.push(src); draw(); } }).catch(function () {}); });
  }
  drop.onclick = function () { fileIn.click(); };
  fileIn.onchange = function () { add(fileIn.files); fileIn.value = ''; };
  drop.ondragover = function (e) { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = function () { drop.classList.remove('over'); };
  drop.ondrop = function (e) { e.preventDefault(); drop.classList.remove('over'); add(e.dataTransfer.files); };

  // Address suggestions as they type (free OpenStreetMap search, biased to Rock Hill). Keeps their house number.
  (function () {
    var inp = f.elements.street, box = f.querySelector('.sug'), t = null, list = [], seq = 0;
    var ST = { 'South Carolina': 'SC', 'North Carolina': 'NC' };
    function close() { box.hidden = true; box.innerHTML = ''; list = []; }
    function pick(x) {
      inp.value = x.street; if (x.city) f.elements.city.value = x.city; if (x.zip) f.elements.zip.value = x.zip; close();
    }
    inp.addEventListener('input', function () {
      clearTimeout(t); var qv = inp.value.trim();
      if (qv.length < 4) { close(); return; }
      t = setTimeout(function () {
        var my = ++seq, num = (qv.match(/^\d+[a-z]?\b/i) || [''])[0];
        fetch('https://photon.komoot.io/api/?limit=6&lang=en&lat=34.92&lon=-81.03&q=' + encodeURIComponent(qv + ' SC'))
          .then(function (r) { return r.json(); }).then(function (j) {
            if (my !== seq) return;
            var seen = {};
            list = (j.features || []).map(function (ft) { var p = ft.properties || {}; var st = p.street || (p.osm_key === 'highway' ? p.name : ''); if (!st || !/^(South|North) Carolina$/.test(p.state || '')) return null;
              var n = p.housenumber || num; return { street: (n ? n + ' ' : '') + st, city: p.city || p.district || p.county || '', zip: p.postcode || '', st: ST[p.state] || '' }; })
              .filter(function (x) { if (!x) return false; var k = x.street + x.city; if (seen[k]) return false; seen[k] = 1; return true; }).slice(0, 5);
            if (!list.length) { close(); return; }
            box.innerHTML = list.map(function (x, i) { return '<div data-i="' + i + '">' + x.street.replace(/[<>&]/g, '') + '<small>' + [x.city, x.st, x.zip].filter(Boolean).join(', ').replace(/[<>&]/g, '') + '</small></div>'; }).join('');
            box.hidden = false;
            box.querySelectorAll('div').forEach(function (d) { d.onmousedown = function (e) { e.preventDefault(); pick(list[+d.dataset.i]); }; });
          }).catch(close);
      }, 250);
    });
    inp.addEventListener('blur', function () { setTimeout(close, 150); });
  })();
  // "How did you hear" → show a follow-up box when that choice has one.
  f.elements.heard.onchange = function () {
    var h = HEARD.filter(function (o) { return o[0] === f.elements.heard.value; })[0], more = f.elements.heardMore;
    more.hidden = !(h && h[1]); more.placeholder = h ? h[1] : ''; more.value = '';
  };
  f.elements.phone.addEventListener('input', function () {
    var d = this.value.replace(/\D/g, '').replace(/^1(?=\d{10})/, '').slice(0, 10);
    this.value = d.length > 6 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : d.length > 3 ? '(' + d.slice(0, 3) + ') ' + d.slice(3) : d.length ? '(' + d : '';
  });
  var step = 0, steps = f.querySelectorAll('.step'), bars = f.querySelectorAll('.bar i'), backBtn = f.querySelector('.back'), goBtn = f.querySelector('.go');
  function show(n) {
    step = n; errEl.hidden = true;
    steps.forEach(function (x, i) { x.hidden = i !== n; });
    bars.forEach(function (x, i) { x.classList.toggle('on', i <= n); });
    backBtn.hidden = n === 0; goBtn.textContent = n === steps.length - 1 ? 'Submit' : 'Next';
    var top = mount.getBoundingClientRect().top; if (top < 0) window.scrollBy({ top: top - 120, behavior: 'smooth' });
    var first = steps[n].querySelector('input:not([type=checkbox]):not([hidden])'); if (first && n > 0 && window.innerWidth > 700) first.focus();
  }
  backBtn.onclick = function () { show(Math.max(0, step - 1)); };
  show(0);
  f.onsubmit = function (e) {
    e.preventDefault(); errEl.hidden = true;
    var v = function (n) { return (f.elements[n].value || '').trim(); };
    var checks = [
      !v('first') || !v('last') ? 'Add your first and last name.' : v('phone').replace(/\D/g, '').length < 10 ? 'Add a 10-digit phone number.' : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v('email')) ? 'Add your email.' : '',
      v('need').length < 3 ? 'Tell us what you need done.' : '',
      !v('street') || !v('city') ? 'Add your address.' : '',
      '',
    ];
    if (checks[step]) { errEl.textContent = checks[step]; errEl.hidden = false; return; }
    if (step < steps.length - 1) { show(step + 1); return; }
    var btn = goBtn; btn.disabled = true; btn.textContent = 'Sending…';
    fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      first: v('first'), last: v('last'), company: v('company'), phone: v('phone'), email: v('email'), street: v('street'), unit: v('unit'), city: v('city'), zip: v('zip'),
      smsMarketing: f.elements.smsMkt.checked, emailMarketing: f.elements.emailMkt.checked,
      need: v('need'), plan: plan, heard: v('heard') + (v('heardMore') ? ' (' + v('heardMore') + ')' : ''), hp: v('hp'), photos: photos,
    }) }).then(function (r) { return r.json().then(function (d) { if (!r.ok || d.error) throw new Error(d.error || 'Could not send'); return d; }); })
      .then(function () {
        try { if (window.fbq) window.fbq('track', 'Lead'); if (window.gtag) window.gtag('event', 'generate_lead'); } catch (x) { /* analytics optional */ }
        mount.innerHTML = '<div class="hjqf"><div class="done"><div class="big">🌱</div><h2>Got it, ' + v('first').replace(/[<>&"]/g, '') + '!</h2><p class="sub">Your request is in. We’ll text you at the number you gave us to set up next steps.</p><p class="sub">Need us sooner? Call or text <a href="tel:+18039027447" style="color:#0F2236;font-weight:800">(803) 902-7447</a>.</p></div></div>';
      })
      .catch(function (x) { errEl.textContent = (x && x.message) || 'Could not send. Please call or text (803) 902-7447.'; errEl.hidden = false; btn.disabled = false; btn.textContent = 'Submit'; });
  };
})();
